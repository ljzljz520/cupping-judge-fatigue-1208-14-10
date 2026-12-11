'use strict';
const fs = require('fs');
const path = require('path');
const { REST_CFG, mulberry32, makeName } = require('./common');

// Generates the continuous-tasting stream and its ground truth.
//
// Layout: `tables` tables, `poolPerTable` judges each, `seatsPerTable` on-duty
// chairs per table (judges rotate onto the chairs; every judge is qualified).
// Each judge tastes `tastingsPerSession` cups per session for `sessions`
// sessions. Some judges are injected with a real, sustained decline: from a
// known onset session onward their recognition probability drops and they
// misidentify a run of consecutive cups. Seat labels are shuffled among a
// table's judges so anonymous seat numbering carries no fatigue signal.

const rand = mulberry32(REST_CFG.seed);
const pick = (a, b) => a + rand() * (b - a);
const usedNames = new Set();

const tables = REST_CFG.tables;
const pool = REST_CFG.poolPerTable;
const totalJudges = tables * pool;
const tps = REST_CFG.tastingsPerSession;
const sessions = REST_CFG.sessions;

const persons = [];
for (let j = 0; j < totalJudges; j++) {
  persons.push({
    id: j,
    name: makeName(rand, usedNames),
    table: Math.floor(j / pool),
    p: +pick(...REST_CFG.stableP).toFixed(4),
    fatigued: false,
  });
}

// Inject real fatigue: pick distinct judges spread over tables. Onset lands
// near the start of a session so the forced wrong-identification run straddles
// the session boundary, as it would in a real continuous tasting.
const fatigued = [];
const shuffled = persons.map((p) => p.id);
for (let i = shuffled.length - 1; i > 0; i--) {
  const j = (rand() * (i + 1)) | 0;
  [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
}
const want = Math.min(REST_CFG.fatiguedJudges, totalJudges);
for (let n = 0; n < want; n++) {
  const p = persons[shuffled[n]];
  const onsetSession = Math.floor(pick(...REST_CFG.onsetSessionRange));
  const onsetTasting = onsetSession * tps; // first tasting of the onset session
  const run = Math.floor(pick(...REST_CFG.misIdRun));
  p.fatigued = true;
  p.onsetSession = onsetSession;
  p.onsetTasting = onsetTasting;
  p.pHealthy = p.p;
  p.pFatigued = +pick(...REST_CFG.fatigueP).toFixed(4);
  p.misIdRun = run;
  fatigued.push(p);
}

const T = sessions * tps;
const N = totalJudges * T;
const buf = Buffer.alloc(32 + N * (4 + 4 + 4 + 1));
buf.write('RST1', 0, 'ascii');
buf.writeUInt32LE(N, 4);
buf.writeUInt32LE(totalJudges, 8);
buf.writeUInt32LE(T, 12);
buf.writeUInt32LE(sessions, 16);
buf.writeUInt32LE(tps, 20);
buf.writeUInt32LE(tables, 24);
buf.writeUInt32LE(REST_CFG.seatsPerTable, 28);

let off = 32;
const judgeA = new Uint32Array(buf.buffer, buf.byteOffset + off, N); off += 4 * N;
const tastingA = new Uint32Array(buf.buffer, buf.byteOffset + off, N); off += 4 * N;
const seatA = new Uint32Array(buf.buffer, buf.byteOffset + off, N); off += 4 * N;
const correctA = new Uint8Array(buf.buffer, buf.byteOffset + off, N);

const t0 = Date.now();
let idx = 0;
const truthMorale = [];

for (let t = 0; t < tables; t++) {
  // Anonymous seat assignment: within the table, judges occupy seats 0..seatsPerTable-1
  // each session in shifting order. Fatigue detection must never key on this.
  const owner = persons.slice(t * pool, t * pool + pool);
  // per-judge seat label (display only; rotates per session so it carries no
  // fatigue signal)
  for (let k = 0; k < pool; k++) owner[k].seatLabel = (k + t) % pool;

  for (let k = 0; k < pool; k++) {
    const p = owner[k];
    for (let g = 0; g < T; g++) {
      const session = Math.floor(g / tps);
      const tasting = g % tps; // 0-based within session
      // forced consecutive wrong identifications right after onset
      let correct;
      if (p.fatigued && g >= p.onsetTasting && g < p.onsetTasting + p.misIdRun) {
        correct = 0;
      } else {
        const prob = p.fatigued && g >= p.onsetTasting ? p.pFatigued : p.pHealthy;
        correct = rand() < prob ? 1 : 0;
      }
      judgeA[idx] = p.id;
      tastingA[idx] = g;
      seatA[idx] = p.seatLabel + session * pool; // seat identity changes per session
      correctA[idx] = correct;
      idx++;
    }
    if (p.fatigued) {
      truthMorale.push({
        judge: p.id,
        table: p.table,
        onsetSession: p.onsetSession,
        onsetTasting: p.onsetTasting,
        misIdRun: p.misIdRun,
        pHealthy: p.pHealthy,
        pFatigued: p.pFatigued,
        seat: p.seatLabel,
      });
    }
  }
}

const dataDir = path.join(__dirname, '..', 'data');
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, 'tastings.bin'), buf);

// Ground truth: per-table qualification and shift roster. Each judge is qualified;
// each table fields `seatsPerTable` on-duty chairs every session, rotating through
// the pool so a rested and re-qualified replacement is always available.
const roster = [];
for (let t = 0; t < tables; t++) {
  const owner = persons.slice(t * pool, t * pool + pool);
  const perSession = [];
  for (let s = 0; s < sessions; s++) {
    const on = [];
    for (let c = 0; c < REST_CFG.seatsPerTable; c++) on.push(owner[(s + c) % pool].id);
    perSession.push(on);
  }
  roster.push({ table: t, qualified: owner.map((p) => p.id), onDuty: perSession });
}

const fatigueTruth = truthMorale.map((f) => ({
  ...f,
  // truth-side rest: from the onset session, rest for restSessions sessions and
  // hand the chair to a rested, qualified table-mate.
  rest: {
    fromSession: f.onsetSession + 1,
    toSession: Math.min(sessions, f.onsetSession + 1 + REST_CFG.restSessions - 1),
  },
}));

const meta = {
  config: { ...REST_CFG, tastingsPerJudge: T, generatedAt: new Date().toISOString(), genMs: Date.now() - t0 },
  judges: totalJudges,
  tables,
  persons: persons.map((p) => ({
    id: p.id, name: p.name, table: p.table, p: p.p, fatigued: p.fatigued,
    ...(p.fatigued ? {
      onsetSession: p.onsetSession, onsetTasting: p.onsetTasting,
      misIdRun: p.misIdRun, pHealthy: p.pHealthy, pFatigued: p.pFatigued,
    } : {}),
  })),
  fatigueTruth,
  roster,
};
fs.writeFileSync(path.join(dataDir, 'tasting-meta.json'), JSON.stringify(meta));

console.log(`tastings=${N} judges=${totalJudges} injectedFatigue=${fatigued.length} genMs=${Date.now() - t0}`);
console.log(`bin=${(buf.length / 1048576).toFixed(1)}MiB → data/tastings.bin`);
