'use strict';
const path = require('path');
const { loadAndAnalyze } = require('./estimator');

const dataDir = path.join(__dirname, '..', 'data');
const LIMIT_MS = 2300;
const RUNS = 5;

console.log(`两核性能基准: 读取+聚合 3,600,000 条判杯记录, 上限 ${LIMIT_MS}ms`);
console.log(`CPU 绑定: taskset -c 0,1 (请用该前缀运行以模拟两核机器)\n`);

const totals = [];
for (let i = 0; i < RUNS; i++) {
  const { timing } = loadAndAnalyze(dataDir);
  totals.push(timing.totalMs);
  console.log(`run ${i + 1}: load=${timing.loadMs}ms aggregate=${timing.aggregateMs}ms total=${timing.totalMs}ms`);
}
const sorted = [...totals].sort((a, b) => a - b);
const median = sorted[(RUNS / 2) | 0];
console.log(`\nmin=${sorted[0]}ms median=${median}ms max=${sorted[RUNS - 1]}ms`);
const ok = sorted[RUNS - 1] < LIMIT_MS;
console.log(ok ? `PASS: 最慢 ${sorted[RUNS - 1]}ms < ${LIMIT_MS}ms` : `FAIL: 超过 ${LIMIT_MS}ms`);
process.exit(ok ? 0 : 1);
