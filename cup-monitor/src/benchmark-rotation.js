'use strict';
const { REST_CFG } = require('./common');

// Scheduler benchmark: build 4 candidate rotas for 1000 judges over 40 sessions
// on a 4-core machine; must finish under 800ms. Each run re-derives the rota
// from scratch (no caching) so the timing reflects the real planning work.
const { buildRotations, verifyRota } = require('./scheduler');

const { DEFAULT_RULES } = require('./rest-assistant');
const rules = {
  ...DEFAULT_RULES,
  tables: REST_CFG.tables,
  sessions: REST_CFG.sessions,
  poolPerTable: REST_CFG.poolPerTable,
  seatsPerTable: REST_CFG.seatsPerTable,
  candidates: 4,
};

const LIMIT_MS = 800;
const RUNS = 7;

console.log(`排班基准: ${rules.tables} 桌 × ${rules.sessions} 场 × ${rules.candidates} 候选方案, 1000 位评委, 上限 ${LIMIT_MS}ms`);
console.log('（用 taskset -c 0-3 运行以模拟四核机器）\n');

const times = [];
for (let i = 0; i < RUNS; i++) {
  const t0 = process.hrtime.bigint();
  const rota = buildRotations(rules);
  const t1 = process.hrtime.bigint();
  const ms = Number(t1 - t0) / 1e6;
  times.push(ms);
  const check = verifyRota(rota[rules.candidates - 1], rules);
  console.log(`run ${i + 1}: build=${ms.toFixed(2)}ms hardConstraint=${check.ok ? 'OK' : 'VIOLATION(' + check.count + ')'}`);
}

const sorted = [...times].sort((a, b) => a - b);
const median = sorted[(RUNS / 2) | 0];
const max = sorted[RUNS - 1];
console.log(`\nmin=${sorted[0].toFixed(2)}ms median=${median.toFixed(2)}ms max=${max.toFixed(2)}ms`);
const ok = max < LIMIT_MS;
console.log(ok ? `PASS: 最慢 ${max.toFixed(2)}ms < ${LIMIT_MS}ms` : `FAIL: 超过 ${LIMIT_MS}ms`);
process.exit(ok ? 0 : 1);
