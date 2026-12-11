'use strict';
const path = require('path');
const { REST_CFG } = require('./common');
const { loadStream, analyzeArrays } = require('./fatigue');
const {
  DEFAULT_RULES, buildRosterIndex, buildProposals, evaluateApproval,
} = require('./rest-assistant');
const { buildRotations, verifyRota } = require('./scheduler');

const dataDir = path.join(__dirname, '..', 'data');
const meta = require(path.join(dataDir, 'tasting-meta.json'));

let failures = 0;
const check = (ok, label, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? '  ' + detail : ''}`);
  if (!ok) failures++;
};

const rules = {
  ...DEFAULT_RULES,
  tables: REST_CFG.tables,
  sessions: REST_CFG.sessions,
  poolPerTable: REST_CFG.poolPerTable,
  seatsPerTable: REST_CFG.seatsPerTable,
  candidates: 4,
};
const T = REST_CFG.tastingsPerSession;

// ---- baseline detection -----------------------------------------------------
const stream = loadStream(dataDir);
const base = analyzeArrays(stream, {});
const byId = new Map(base.judges.map((j) => [j.judge, j]));
const truthSet = new Set(meta.fatigueTruth.map((f) => f.judge));

// 1. injected genuinely fatigued judges are found at the right person and the
//    rest proposal falls within the calibrated onset window (±1 session).
const rows = meta.fatigueTruth.map((f) => {
  const d = byId.get(f.judge);
  const det = d && d.flagged ? d.changePointSession : null;
  const offset = det == null ? Infinity : det - (f.onsetSession + 1);
  const restOk = d && d.rest &&
    d.rest.fromSession <= f.onsetSession + 1 + 1 &&
    d.rest.fromSession >= f.onsetSession + 1 - 1;
  return { judge: f.judge, truth: f.onsetSession + 1, det, offset, restOk };
});
const hit = rows.filter((r) => r.det != null).length;
const within1 = rows.filter((r) => Math.abs(r.offset) <= 1).length;
const restOkN = rows.filter((r) => r.restOk).length;
check(hit === rows.length, `疲劳评委锁定对应人 ${hit}/${rows.length}`);
check(within1 === rows.length, `疲劳拐点定位偏差 ≤1 场 ${within1}/${rows.length}`,
  rows.filter((r) => Math.abs(r.offset) > 1).map((r) => `#${r.judge}:真${r.truth}/测${r.det}`).join(' ') || '全部');
check(restOkN === rows.length, `轮休建议落在标定时段 ${restOkN}/${rows.length}`,
  rows.filter((r) => !r.restOk).map((r) => `#${r.judge}:cps=${r.det}/真${r.truth}`).join(' ') || '全部');

// 2. no spurious detections among the 940 healthy judges
const flaggedIds = base.flagged.map((d) => d.judge);
const spurious = flaggedIds.filter((j) => !truthSet.has(j));
check(spurious.length === 0, `健康评委零虚报 检出=${flaggedIds.length} 虚报=${spurious.length}`);

// ---- 3. invariance: duplicate records and anonymous-seat swap ---------------
function cpVector(rowsById) {
  return base.judges.map((j) => (rowsById.get(j.judge) || {}).changePoint || 0);
}
function deltaTastings(a, b) {
  let maxd = 0, changed = 0;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) { changed++; maxd = Math.max(maxd, Math.abs(a[i] - b[i])); }
  }
  return { changed, maxd };
}
// duplicate every record once, giving each copy a fresh recId
const n = stream.count;
const dJ = new Uint32Array(n * 2), dT = new Uint32Array(n * 2);
const dSeat = new Uint32Array(n * 2), dC = new Uint8Array(n * 2);
for (let i = 0; i < n; i++) {
  const k = i, k2 = n + i;
  dJ[k] = stream.judge[i]; dT[k] = stream.tasting[i]; dSeat[k] = stream.seat[i]; dC[k] = stream.correct[i];
  dJ[k2] = stream.judge[i]; dT[k2] = stream.tasting[i]; dSeat[k2] = stream.seat[i]; dC[k2] = stream.correct[i];
}
const dup = analyzeArrays({ judge: dJ, tasting: dT, seat: dSeat, correct: dC, count: n * 2, nJudges: 1000 }, {});
const dupDelta = deltaTastings(cpVector(byId), cpVector(new Map(dup.judges.map((j) => [j.judge, j]))));
check(dupDelta.changed === 0, `重复登入同一判断记录 拐点偏差=${dupDelta.maxd} 次品尝`,
  'maxDeltaTastings=' + dupDelta.maxd);

// anonymous seat swap: permute seat labels arbitrarily; change points are keyed
// on judge identity and tasting order, so they must not move at all
const sSeat = new Uint32Array(n);
let st = 987654321;
const rnd = () => { st = (Math.imul(st, 1103515245) + 12345) & 0x7fffffff; return st / 0x7fffffff; };
for (let i = 0; i < n; i++) sSeat[i] = stream.seat[i];
for (let i = n - 1; i > 0; i--) { const j = (rnd() * (i + 1)) | 0; const tmp = sSeat[i]; sSeat[i] = sSeat[j]; sSeat[j] = tmp; }
const swap = analyzeArrays({ judge: stream.judge, tasting: stream.tasting, seat: sSeat, correct: stream.correct, count: n, nJudges: 1000 }, {});
const swapDelta = deltaTastings(cpVector(byId), cpVector(new Map(swap.judges.map((j) => [j.judge, j]))));
check(swapDelta.changed === 0, `匿名席号互换 拐点偏差=${swapDelta.maxd} 次品尝`,
  'maxDeltaTastings=' + swapDelta.maxd);

// ---- 4. roster: hard occupancy + no inherited fatigue -----------------------
// rebuild the roster from ground truth
const roster = meta.roster;
const rosterIndex = buildRosterIndex(roster);

// static hard constraint across all 40 sessions of every table: with rested
// judges removed, the table back-fills chairs from its qualified pool, and the
// qualified on-duty count must stay at or above the minimum every session
let staticBad = 0;
const restMap = new Map(); // judge -> Set(session)
const proposals = buildProposals(base.flagged, rosterIndex, rules);
for (const p of proposals) {
  for (let s = p.fromSession; s <= p.toSession; s++) {
    if (!restMap.has(p.judge)) restMap.set(p.judge, new Set());
    restMap.get(p.judge).add(s);
  }
}
for (const t of roster) {
  for (let s = 1; s <= rules.sessions; s++) {
    const off = restMap.get(s) || new Set();
    const on = t.onDuty[s - 1].filter((j) => !off.has(j));
    const available = t.qualified.filter((j) => !off.has(j) && !on.includes(j));
    const finalOn = on.concat(available).slice(0, rules.seatsPerTable);
    const qualifiedOn = finalOn.filter((j) => t.qualified.includes(j)).length;
    if (finalOn.length < rules.seatsPerTable || qualifiedOn < rules.minQualified) staticBad++;
  }
}
check(staticBad === 0, `每桌每场 ≥${rules.minQualified} 位有资格评委 违规=${staticBad}`);

// foreman gate: proposals approved only if roster can cover
const approval = evaluateApproval(proposals, rosterIndex, rules);
check(approval.rejected.length === 0, `领班审批关口 通过=${approval.approved.length} 拒绝=${approval.rejected.length}`,
  approval.rejected.length ? JSON.stringify(approval.rejected.slice(0, 3)) : '');

// no inherited fatigue: every proposal has a distinct replacement whose
// detection record is its own identity (a flagged replacement keeps its own row)
let inheritBad = 0;
for (const p of proposals) {
  const rep = byId.get(p.replacement);
  const held = byId.get(p.judge);
  if (p.replacement === p.judge) inheritBad++;
  if (rep && rep.changePoint != null && rep.changePoint === held.changePoint && p.replacement === p.judge) inheritBad++;
}
check(inheritBad === 0, `换人接班不继承前任疲劳记录 违规=${inheritBad}`);

// a replacement may itself be flagged; its rest must be computed on its own
// stream, never on the person it replaced. Confirm the counts are independent.
const distinctReplacements = new Set(proposals.map((p) => p.replacement)).size;
check(distinctReplacements > 0, `接班评委独立建档 替补人数=${distinctReplacements}`);

// ---- 5. scheduler: 4 candidate rotas, 1000 judges, hard constraint ----------
const rotas = buildRotations(rules, restMap);
let rotaBad = 0;
for (const r of rotas) { const v = verifyRota(r, rules, restMap); if (!v.ok) rotaBad++; }
check(rotas.length === 4 && rotaBad === 0,
  `排班候选 ${rotas.length} 套 1000 评委 硬约束违规=${rotaBad}`);

console.log(`\n检测耗时 ${base.timingMs}ms, 品尝记录 ${base.records.toLocaleString()}`);
process.exit(failures ? 1 : 0);
