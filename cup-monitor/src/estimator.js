'use strict';
const fs = require('fs');
const path = require('path');
const { CFG, OFF } = require('./common');

// Loads the columnar binary and computes per-seat/round stats, identity-trait
// change-points (substitutions), and same-person recognition-rate drops.
// Detection uses only judging behaviour (score residuals, spread, timing),
// never the personnel registry; the registry is only joined afterwards for
// trace-back display and ground-truth validation.
function loadAndAnalyze(dataDir) {
  const t0 = process.hrtime.bigint();
  const buf = fs.readFileSync(path.join(dataDir, 'judgings.bin'));
  const n = buf.readUInt32LE(4);
  const nRounds = buf.readUInt32LE(8);
  const nSlots = buf.readUInt32LE(12);
  const nCups = buf.readUInt32LE(20);
  const scores = new Float32Array(buf.buffer, buf.byteOffset + OFF.scores, n);
  const cups = new Uint16Array(buf.buffer, buf.byteOffset + OFF.cups, n);
  const decms = new Uint16Array(buf.buffer, buf.byteOffset + OFF.decms, n);
  const rounds = new Uint8Array(buf.buffer, buf.byteOffset + OFF.rounds, n);
  const slots = new Uint8Array(buf.buffer, buf.byteOffset + OFF.slots, n);
  const flags = new Uint8Array(buf.buffer, buf.byteOffset + OFF.flags, n);
  const t1 = process.hrtime.bigint();

  const K = nSlots * 16;
  const cnt = new Uint32Array(K);
  const stdCnt = new Uint32Array(K);
  const stdHit = new Uint32Array(K);
  const sumT = new Float64Array(K);
  const cupSum = new Float64Array(nCups);
  const cupCnt = new Uint32Array(nCups);

  for (let i = 0; i < n; i++) {
    const k = slots[i] * 16 + rounds[i];
    cnt[k]++;
    sumT[k] += decms[i];
    const c = cups[i];
    cupSum[c] += scores[i];
    cupCnt[c]++;
    const f = flags[i];
    if (f & 1) { stdCnt[k]++; if (f & 2) stdHit[k]++; }
  }
  const cupMean = new Float64Array(nCups);
  for (let c = 0; c < nCups; c++) cupMean[c] = cupCnt[c] ? cupSum[c] / cupCnt[c] : 0;

  const sumR = new Float64Array(K);
  const sumR2 = new Float64Array(K);
  for (let i = 0; i < n; i++) {
    const r = scores[i] - cupMean[cups[i]];
    const k = slots[i] * 16 + rounds[i];
    sumR[k] += r;
    sumR2[k] += r * r;
  }
  const t2 = process.hrtime.bigint();

  const ms = (a, b) => Number(b - a) / 1e6;
  const timing = {
    records: n,
    loadMs: +ms(t0, t1).toFixed(1),
    aggregateMs: +ms(t1, t2).toFixed(1),
    totalMs: +ms(t0, t2).toFixed(1),
  };

  const seats = [];
  for (let s = 0; s < nSlots; s++) {
    const base = s * 16;
    const acc = [], bias = [], sd = [], tm = [], ns = [];
    for (let r = 0; r < nRounds; r++) {
      const k = base + r;
      acc.push(stdCnt[k] ? stdHit[k] / stdCnt[k] : 0);
      const m = cnt[k] ? sumR[k] / cnt[k] : 0;
      bias.push(m);
      sd.push(cnt[k] ? Math.sqrt(Math.max(sumR2[k] / cnt[k] - m * m, 1e-9)) : 0);
      tm.push(cnt[k] ? sumT[k] / cnt[k] : 0);
      ns.push(stdCnt[k]);
    }

    // identity-trait change-points between consecutive rounds
    const cps = [];
    for (let r = 0; r < nRounds - 1; r++) {
      const c0 = cnt[base + r], c1 = cnt[base + r + 1];
      const zB = Math.abs(bias[r + 1] - bias[r]) /
        Math.sqrt((sd[r] * sd[r]) / c0 + (sd[r + 1] * sd[r + 1]) / c1);
      const zS = Math.abs(Math.log(sd[r + 1] / sd[r])) /
        Math.sqrt(1 / (2 * c0) + 1 / (2 * c1));
      const tPool = (tm[r] + tm[r + 1]) / 2;
      const zT = Math.abs(tm[r + 1] - tm[r]) /
        (CFG.timeLogSigma * tPool * Math.sqrt(1 / c0 + 1 / c1));
      if (Math.max(zB, zS, zT) > CFG.detectZ) cps.push(r + 1); // first round of the new person
    }

    // same-person drop: opening person's segment only
    const segEnd = cps.length ? cps[0] : nRounds; // exclusive
    const bLen = Math.min(4, segEnd);
    let bSum = 0, bN = 0;
    for (let r = 0; r < bLen; r++) { bSum += acc[r]; bN += ns[r]; }
    const baseline = bSum / bLen;
    const eStart = Math.max(segEnd - 3, bLen);
    let eSum = 0, eN = 0;
    for (let r = eStart; r < segEnd; r++) { eSum += acc[r]; eN += ns[r]; }
    const endAcc = eSum / (segEnd - eStart);
    const dropPp = (baseline - endAcc) * 100;
    const naiveDropPp = ((acc[0] + acc[1]) / 2 - acc[nRounds - 1]) * 100;

    // accuracy anomalies within the opening person's tenure
    const pB = bSum / bN;
    const regRounds = [];
    for (let r = bLen; r < segEnd; r++) {
      const se = Math.sqrt((pB * (1 - pB)) / bN + (acc[r] * (1 - acc[r])) / ns[r]);
      if ((baseline - acc[r]) / se > CFG.regFlagZ) regRounds.push(r);
    }

    seats.push({
      slot: s,
      acc: acc.map((v) => +v.toFixed(5)),
      bias: bias.map((v) => +v.toFixed(4)),
      sd: sd.map((v) => +v.toFixed(4)),
      tm: tm.map((v) => +v.toFixed(1)),
      changePoints: cps,
      segEnd,
      baseline: +baseline.toFixed(5),
      endAcc: +endAcc.toFixed(5),
      dropPp: +dropPp.toFixed(3),
      naiveDropPp: +naiveDropPp.toFixed(3),
      regRounds,
    });
  }

  return { timing, seats, rounds: nRounds, slots: nSlots };
}

// Join detected anomalies with the personnel registry for trace-back.
function traceRound(meta, slot, round1) {
  const segs = meta.registry[slot];
  const seg = segs.find((e) => round1 >= e.from && round1 <= e.to);
  const original = segs[0];
  const person = meta.persons[seg.person];
  const origPerson = meta.persons[original.person];
  return {
    slot,
    round: round1,
    person: { id: person.id, name: person.name, kind: person.kind },
    isOriginal: seg.person === original.person,
    originalPerson: { id: origPerson.id, name: origPerson.name },
  };
}

module.exports = { loadAndAnalyze, traceRound };
