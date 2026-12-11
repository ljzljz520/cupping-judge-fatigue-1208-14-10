'use strict';
const path = require('path');
const { CFG } = require('./common');
const { loadAndAnalyze, traceRound } = require('./estimator');

const dataDir = path.join(__dirname, '..', 'data');
const meta = require(path.join(dataDir, 'meta.json'));
const { seats, timing } = loadAndAnalyze(dataDir);

let failures = 0;
const check = (ok, label, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? '  ' + detail : ''}`);
  if (!ok) failures++;
};

// 1. every substitution round detected, no spurious ones
const gtSubs = meta.groundTruth.substitutions;
const detected = [];
for (const s of seats) for (const cp of s.changePoints) detected.push({ slot: s.slot, round: cp + 1 });
const key = (e) => `${e.slot}@${e.round}`;
const gtSet = new Set(gtSubs.map(key));
const detSet = new Set(detected.map(key));
const missing = gtSubs.filter((e) => !detSet.has(key(e)));
const spurious = detected.filter((e) => !gtSet.has(key(e)));
check(missing.length === 0 && spurious.length === 0,
  `换人轮次检出 ${detected.length}/${gtSubs.length}`,
  missing.concat(spurious).map(key).join(',') || '全部命中，无误报');

// 2. zero-change control group: same-person drop must stay below 2pp
const ctrlDrops = meta.groundTruth.control.map((c) => ({
  slot: c.slot, dropPp: seats[c.slot].dropPp, naive: seats[c.slot].naiveDropPp,
}));
const ctrlWorst = Math.max(...ctrlDrops.map((d) => Math.abs(d.dropPp)));
check(ctrlDrops.every((d) => Math.abs(d.dropPp) < CFG.ctrlMaxDropPp),
  `零变化对照组同人降幅 |最大|=${ctrlWorst.toFixed(2)}pp < ${CFG.ctrlMaxDropPp}pp`,
  ctrlDrops.map((d) => `#${d.slot}:${d.dropPp.toFixed(2)}(裸算${d.naive.toFixed(1)})`).join(' '));

// 3. genuinely regressed judges: estimate inside independent calibration interval
const regRows = meta.groundTruth.regressed.map((g) => {
  const est = seats[g.slot].dropPp;
  return { slot: g.slot, est, lo: g.calibLo, hi: g.calibHi, ok: est >= g.calibLo && est <= g.calibHi };
});
check(regRows.every((r) => r.ok),
  `退步评委估值落入标定区间 ${regRows.filter((r) => r.ok).length}/${regRows.length}`,
  regRows.map((r) => `#${r.slot}:${r.est.toFixed(2)}∈[${r.lo},${r.hi}]${r.ok ? '' : ' ✗'}`).join(' '));

// 4. regression anomaly rounds flagged exactly on the regressed seats' last 3 rounds
const flagged = [];
for (const s of seats) for (const r of s.regRounds) flagged.push({ slot: s.slot, round: r });
const gtFlags = [];
for (const g of meta.groundTruth.regressed) {
  for (let r = CFG.regDropStart; r < CFG.rounds; r++) gtFlags.push({ slot: g.slot, round: r });
}
const fSet = new Set(flagged.map(key));
const gSet = new Set(gtFlags.map(key));
const flagMiss = gtFlags.filter((e) => !fSet.has(key(e)));
const flagExtra = flagged.filter((e) => !gSet.has(key(e)));
check(flagMiss.length === 0 && flagExtra.length === 0,
  `退步异常轮次标记 ${flagged.length}/${gtFlags.length}`,
  flagMiss.concat(flagExtra).map(key).join(',') || '精确吻合');

// 5. trace-back: every substitution round resolves to the right original judge
const traceBad = [];
for (const g of gtSubs) {
  const t = traceRound(meta, g.slot, g.round);
  if (t.person.id !== g.to || t.originalPerson.id !== g.from || t.isOriginal) traceBad.push(key(g));
}
check(traceBad.length === 0, `异常轮次反查原评委 ${gtSubs.length - traceBad.length}/${gtSubs.length}`,
  traceBad.join(',') || '全部可反查');

console.log(`\n读取 ${timing.records} 条记录: load=${timing.loadMs}ms aggregate=${timing.aggregateMs}ms total=${timing.totalMs}ms`);
process.exit(failures ? 1 : 0);
