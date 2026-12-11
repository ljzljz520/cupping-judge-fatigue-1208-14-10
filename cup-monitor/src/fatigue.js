'use strict';
const fs = require('fs');
const path = require('path');

// Continuous-tasting fatigue detector.
//
// A tasting record is one cup judged by one person:
//   judge    - person identity (the only key fatigue is ever attributed to)
//   tasting  - the person's tasting position on the event timeline
//   seat     - anonymous seat label, display only
//   correct  - standard-cup identification was right
//
// Fatigue is a one-sided step-down change point on each person's correctness
// stream. The scan is keyed strictly on judge identity and on tasting order,
// so re-logging a decision or renumbering anonymous seats cannot move the
// detected change point. Detection uses the maximum z of a two-proportion
// step test, which localises the first tasting after the decline.

const DEFAULTS = {
  minSegFrac: 0.12,     // each side of the split must hold >= 12% of the stream
  minSeg: 24,           // ...and at least this many tastings (small streams)
  minDrop: 0.10,        // required accuracy step-down, 10 percentage points
  zThreshold: 5.5,      // significance of the step (two-proportion z)
  restSessions: 3,      // length of a proposed rest block
  dedupe: true,
  runLen: 6,            // consecutive mis-identifications marking a fatigue onset
  refineWindow: 36,     // tastings around the MLE split searched for that run
};

function normaliseOptions(options) {
  const opts = { ...DEFAULTS, ...options };
  if (opts.tastingsPerSession == null) opts.tastingsPerSession = 12;
  if (opts.sessions == null) opts.sessions = 40;
  return opts;
}

// seq: Uint8Array of 0/1 correctness in tasting order.
// Returns { k, z, pA, pB, dropPp } where k is the index of the first tasting
// after the step, or null when no qualifying step exists.
function detectChangePoint(seq, opts) {
  const T = seq.length;
  const minSeg = Math.max(opts.minSeg, Math.floor(T * opts.minSegFrac));
  if (T < minSeg * 2) return null;

  const prefix = new Int32Array(T + 1);
  for (let i = 0; i < T; i++) prefix[i + 1] = prefix[i] + seq[i];
  const total = prefix[T];

  let best = null;
  for (let k = minSeg; k <= T - minSeg; k++) {
    const na = k, nb = T - k;
    const sa = prefix[k], sb = total - sa;
    const pA = sa / na, pB = sb / nb;
    const drop = pA - pB;
    if (drop < opts.minDrop) continue;
    const denom = Math.sqrt(pA * (1 - pA) / na + pB * (1 - pB) / nb);
    if (denom <= 0) continue;
    const z = drop / denom;
    if (z >= opts.zThreshold && (!best || z > best.z || (z === best.z && drop > best.dropPp))) {
      best = { k, z, pA, pB, dropPp: drop * 100 };
    }
  }
  if (!best) return null;

  // Fatigue onset refiner. The maximum-likelihood split can drift into a lucky
  // opening streak or stop a few tastings early. A real decline begins with a
  // run of consecutive mis-identifications, so within a window around the MLE
  // split take the longest such run and set the onset to its first tasting.
  // The run must be at least as long as the one flanking the split itself, or
  // the refinement is rejected and the MLE split stands.
  const from = Math.max(0, best.k - opts.refineWindow);
  const to = Math.min(T - 1, best.k + opts.refineWindow);
  let run = 0, bestStart = -1, bestLen = 0;
  for (let i = from; i <= to; i++) {
    if (seq[i] === 0) {
      run++;
      if (run > bestLen) { bestLen = run; bestStart = i - run + 1; }
    } else {
      run = 0;
    }
  }
  if (bestStart >= 0 && bestLen >= opts.runLen) best.k = bestStart;
  return best;
}

// Compact array view: judge/tasting/seat/correct typed arrays of length count.
// Missing arrays are tolerated for object-record analysis.
function arraysFromRecords(records) {
  const n = records.length;
  const judge = new Uint32Array(n);
  const tasting = new Uint32Array(n);
  const seat = new Uint32Array(n);
  const correct = new Uint8Array(n);
  let maxJudge = -1;
  for (let i = 0; i < n; i++) {
    const r = records[i];
    const j = r.judge != null ? r.judge : r.person;
    const t = r.tasting != null ? r.tasting : r.seq;
    judge[i] = j;
    tasting[i] = t;
    seat[i] = r.seat == null ? 0 : r.seat;
    correct[i] = r.correct ? 1 : 0;
    if (j > maxJudge) maxJudge = j;
  }
  return { judge, tasting, seat, correct, count: n, nJudges: maxJudge + 1 };
}

function analyzeArrays(input, options = {}) {
  const opts = normaliseOptions(options);
  const t0 = process.hrtime.bigint();
  const { judge, tasting, seat, correct, count } = input;
  const nJudges = input.nJudges || (judge.length ? Math.max(...judge) + 1 : 0);

  // 1. collapse exact re-submissions of the same decision (judge, tasting).
  //    recId is not trusted for this: a re-logged record can carry a fresh id.
  const seen = opts.dedupe ? new Set() : null;
  const cJudge = new Uint32Array(count);
  const cTasting = new Uint32Array(count);
  const cSeat = new Uint32Array(count);
  const cCorrect = new Uint8Array(count);
  let m = 0;
  for (let i = 0; i < count; i++) {
    if (seen) {
      const key = judge[i] * 65536 + tasting[i];
      if (seen.has(key)) continue;
      seen.add(key);
    }
    cJudge[m] = judge[i];
    cTasting[m] = tasting[i];
    cSeat[m] = seat[i];
    cCorrect[m] = correct[i];
    m++;
  }

  // 2. bucket records per judge
  const offsets = new Uint32Array(nJudges + 1);
  for (let i = 0; i < m; i++) offsets[cJudge[i] + 1]++;
  for (let j = 0; j < nJudges; j++) offsets[j + 1] += offsets[j];
  const cursor = offsets.slice(0, nJudges);
  const pos = new Uint32Array(m);
  for (let i = 0; i < m; i++) pos[cursor[cJudge[i]]++] = i;

  // 3. per-judge stream in tasting order, then change-point scan
  const judges = [];
  const flagged = [];
  for (let j = 0; j < nJudges; j++) {
    const a = offsets[j], b = offsets[j + 1];
    const len = b - a;
    if (len === 0) continue;

    let order = pos.subarray(a, b);
    let ascending = true;
    for (let q = a + 1; q < b; q++) {
      const p0 = pos[q - 1], p1 = pos[q];
      if (cTasting[p1] < cTasting[p0]) { ascending = false; break; }
    }
    if (!ascending) {
      const idx = Array.from(order);
      idx.sort((x, y) => cTasting[x] - cTasting[y]);
      order = idx;
    }

    const seq = new Uint8Array(len);
    const tlist = new Uint32Array(len);
    for (let q = 0; q < len; q++) {
      const p = order[q];
      seq[q] = cCorrect[p];
      tlist[q] = cTasting[p];
    }

    const cp = detectChangePoint(seq, opts);
    let ones = 0;
    for (let q = 0; q < len; q++) ones += seq[q];
    const accuracy = ones / len;
    const seatId = cSeat[order[0]];

    const row = {
      judge: j,
      seat: seatId,
      tastings: len,
      accuracy: +accuracy.toFixed(5),
      flagged: false,
      changePoint: null,
      changePointTasting: null,
      changePointSession: null,
      llr: 0,
    };

    if (cp && cp.z >= opts.zThreshold) {
      const cpTasting = tlist[cp.k];
      const tps = opts.tastingsPerSession;
      const fromSession = Math.min(opts.sessions, Math.floor(cpTasting / tps) + 1);
      const toSession = Math.min(opts.sessions, fromSession + opts.restSessions - 1);
      Object.assign(row, {
        flagged: true,
        changePoint: cp.k,
        changePointTasting: cpTasting,
        changePointSession: fromSession,
        z: +cp.z.toFixed(2),
        accuracyBefore: +cp.pA.toFixed(5),
        accuracyAfter: +cp.pB.toFixed(5),
        dropPp: +cp.dropPp.toFixed(2),
        rest: { fromSession, toSession, fromTasting: cpTasting, sessions: toSession - fromSession + 1 },
        suggestion: `第 ${fromSession}-${toSession} 场轮休`,
      });
      flagged.push(row);
    }
    judges.push(row);
  }

  const timingMs = Number(process.hrtime.bigint() - t0) / 1e6;
  return { opts, judges, flagged, records: m, timingMs: +timingMs.toFixed(2) };
}

function analyze(records, options = {}) {
  return analyzeArrays(arraysFromRecords(records), options);
}

// ---- binary tasting stream -------------------------------------------------

function loadStream(dataDir) {
  const buf = fs.readFileSync(path.join(dataDir, 'tastings.bin'));
  if (buf.toString('ascii', 0, 4) !== 'RST1') throw new Error('bad tastings.bin');
  const count = buf.readUInt32LE(4);
  const nJudges = buf.readUInt32LE(8);
  const nTastings = buf.readUInt32LE(12);
  const nSessions = buf.readUInt32LE(16);
  const tastingsPerSession = buf.readUInt32LE(20);
  let off = 32;
  const judge = new Uint32Array(buf.buffer, buf.byteOffset + off, count); off += 4 * count;
  const tasting = new Uint32Array(buf.buffer, buf.byteOffset + off, count); off += 4 * count;
  const seat = new Uint32Array(buf.buffer, buf.byteOffset + off, count); off += 4 * count;
  const correct = new Uint8Array(buf.buffer, buf.byteOffset + off, count);
  return { judge, tasting, seat, correct, count, nJudges, nTastings, nSessions, tastingsPerSession };
}

function analyzeStream(dataDir, options = {}) {
  const t0 = process.hrtime.bigint();
  const input = loadStream(dataDir);
  const res = analyzeArrays(input, {
    ...options,
    tastingsPerSession: input.tastingsPerSession,
    sessions: input.nSessions,
  });
  const loadMs = Number(delta(t0)) / 1e6;
  return { ...res, stream: input, loadMs: +loadMs.toFixed(2) };
}

function delta(t0) { return process.hrtime.bigint() - t0; }

module.exports = {
  DEFAULTS,
  detectChangePoint,
  arraysFromRecords,
  analyzeArrays,
  analyze,
  loadStream,
  analyzeStream,
};
