'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const { CFG } = require('./common');
const { loadAndAnalyze, traceRound } = require('./estimator');

const dataDir = path.join(__dirname, '..', 'data');
const staticDir = path.join(__dirname, '..', 'static');
const meta = require(path.join(dataDir, 'meta.json'));
const analysis = loadAndAnalyze(dataDir);

const PORT = process.env.PORT || 8321;

const groupLabels = {
  substitution: '中途换人', regressed: '末轮退步', control: '零变化对照', filler: '稳定执裁',
};

function slotSummary(s) {
  const gtSub = meta.groundTruth.substitutions.find((e) => e.slot === s.slot);
  const gtReg = meta.groundTruth.regressed.find((e) => e.slot === s.slot);
  const group = meta.groupOf[s.slot];
  return {
    slot: s.slot,
    group,
    groupLabel: groupLabels[group],
    changePoints: s.changePoints.map((r) => r + 1),
    regRounds: s.regRounds.map((r) => r + 1),
    dropPp: s.dropPp,
    naiveDropPp: s.naiveDropPp,
    baseline: s.baseline,
    endAcc: s.endAcc,
    segEnd: s.segEnd,
    calibration: gtReg ? { lo: gtReg.calibLo, hi: gtReg.calibHi, dropPp: gtReg.dropPp } : null,
    subKind: gtSub ? gtSub.kind : null,
  };
}

function validationReport() {
  const seats = analysis.seats;
  const gt = meta.groundTruth;
  const det = [];
  for (const s of seats) for (const cp of s.changePoints) det.push(`${s.slot}@${cp + 1}`);
  const gtSet = gt.substitutions.map((e) => `${e.slot}@${e.round}`);
  const subsOk = gtSet.every((k) => det.includes(k)) && det.length === gtSet.length;
  const ctrl = gt.control.map((c) => ({ slot: c.slot, dropPp: seats[c.slot].dropPp, naiveDropPp: seats[c.slot].naiveDropPp }));
  const ctrlOk = ctrl.every((d) => Math.abs(d.dropPp) < CFG.ctrlMaxDropPp);
  const reg = gt.regressed.map((g) => ({
    slot: g.slot, est: seats[g.slot].dropPp, lo: g.calibLo, hi: g.calibHi,
    ok: seats[g.slot].dropPp >= g.calibLo && seats[g.slot].dropPp <= g.calibHi,
  }));
  const regOk = reg.every((r) => r.ok);
  return {
    subs: { ok: subsOk, detected: det.length, expected: gtSet.length },
    control: { ok: ctrlOk, limitPp: CFG.ctrlMaxDropPp, rows: ctrl },
    regressed: { ok: regOk, rows: reg },
    allOk: subsOk && ctrlOk && regOk,
  };
}

const validation = validationReport();

function slotDetail(slotId) {
  const s = analysis.seats[slotId];
  const reg = meta.registry[slotId];
  const persons = reg.map((seg) => ({
    ...seg,
    name: meta.persons[seg.person].name,
    kind: meta.persons[seg.person].kind,
  }));
  const anomalies = [];
  for (const cp of s.changePoints) {
    anomalies.push({ round: cp + 1, type: 'substitution' });
  }
  for (const r of s.regRounds) {
    anomalies.push({ round: r + 1, type: 'regression' });
  }
  return { ...s, ...slotSummary(s), persons, anomalies };
}

const routes = {
  'GET /api/summary': () => ({
    timing: analysis.timing,
    rounds: analysis.rounds,
    slots: analysis.slots,
    records: analysis.timing.records,
    validation,
    seats: analysis.seats.map(slotSummary),
    accGrid: analysis.seats.map((s) => s.acc),
  }),
  'GET /api/slot': (q) => slotDetail(+q.get('id')),
  'GET /api/trace': (q) => traceRound(meta, +q.get('slot'), +q.get('round')),
};

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css' };

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  const route = routes[`GET ${u.pathname}`];
  if (route) {
    try {
      const body = JSON.stringify(route(u.searchParams));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(body);
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: String(e.message || e) }));
    }
    return;
  }
  const rel = u.pathname === '/' ? 'index.html' : u.pathname.replace(/^\/+/, '');
  const file = path.join(staticDir, rel);
  if (!file.startsWith(staticDir) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404); res.end('not found'); return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});

server.listen(PORT, () => {
  console.log(`监控面板: http://localhost:${PORT}`);
  console.log(`启动加载 ${analysis.timing.records} 条记录耗时 ${analysis.timing.totalMs}ms`);
  console.log(`校验: ${validation.allOk ? '全部通过' : '存在失败项'}`);
});
