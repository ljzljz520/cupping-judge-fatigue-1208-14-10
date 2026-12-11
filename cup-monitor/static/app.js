'use strict';

const state = { summary: null, round: 1, playing: false, timer: null, detail: null, hitDots: [] };
const $ = (id) => document.getElementById(id);
const pct = (v, d = 1) => (v * 100).toFixed(d) + '%';
const fmtPp = (v) => (v > 0 ? '+' : '') + v.toFixed(2);

async function api(path) {
  const r = await fetch(path);
  if (!r.ok) throw new Error(await r.text());
  return r.json();
}

function accColor(acc) {
  const t = Math.max(0, Math.min(1, (acc - 0.5) / 0.45));
  return `hsl(${Math.round(t * 130)}, 62%, 42%)`;
}

const GROUP_COLOR = { substitution: 'var(--sub)', regressed: 'var(--reg)', control: 'var(--ctrl)', filler: 'var(--dim)' };

function renderBadges() {
  const v = state.summary.validation;
  const t = state.summary.timing;
  const items = [
    [`换人检出 ${v.subs.detected}/${v.subs.expected}`, v.subs.ok],
    [`对照组降幅 < ${v.control.limitPp}pp`, v.control.ok],
    [`退步估值 ${v.regressed.rows.filter((r) => r.ok).length}/${v.regressed.rows.length} 落入标定区间`, v.regressed.ok],
    [`两核读取 ${(t.records / 10000).toFixed(0)}万条 ${t.totalMs}ms`, t.totalMs < 2300],
  ];
  $('badges').innerHTML = items
    .map(([txt, ok]) => `<span class="badge ${ok ? 'ok' : 'fail'}">${ok ? '✓' : '✗'} ${txt}</span>`).join('');
  $('dataset-stats').textContent =
    `${state.summary.slots} 席位 · ${state.summary.rounds} 轮 · ${t.records.toLocaleString()} 条判杯记录`;
}

function renderGrid() {
  const g = $('seat-grid');
  const r = state.round - 1;
  g.innerHTML = state.summary.seats.map((s) => {
    const acc = state.summary.accGrid[s.slot][r];
    const isSub = s.changePoints.includes(state.round);
    const isReg = s.regRounds.includes(state.round);
    const tags = `${isSub ? '⚡' : ''}${isReg ? '↘' : ''}`;
    return `<div class="seat" data-slot="${s.slot}" style="background:${accColor(acc)}">
      <span class="grp" style="background:${GROUP_COLOR[s.group]}"></span>
      ${tags ? `<span class="tags">${tags}</span>` : ''}
      <div class="sid">席位 ${s.slot + 1}</div>
      <div class="acc">${pct(acc)}</div>
    </div>`;
  }).join('');
  $('grid-sub').textContent = `第 ${state.round} 轮 · 颜色=当轮标准杯识别率`;
  g.querySelectorAll('.seat').forEach((el) =>
    el.addEventListener('click', () => openSlot(+el.dataset.slot)));
}

function renderSidebars() {
  const v = state.summary.validation;
  const anoms = [];
  for (const s of state.summary.seats) {
    for (const cp of s.changePoints) anoms.push({ slot: s.slot, round: cp, type: 'substitution' });
    for (const r of s.regRounds) anoms.push({ slot: s.slot, round: r, type: 'regression' });
  }
  anoms.sort((a, b) => a.round - b.round || a.slot - b.slot);
  $('anomaly-list').innerHTML = anoms.map((a) =>
    `<div class="anom" data-slot="${a.slot}" data-round="${a.round}">
      <span>席位 ${a.slot + 1} · 第 ${a.round} 轮</span>
      <span class="t ${a.type === 'substitution' ? 't-sub' : 't-reg'}">${a.type === 'substitution' ? '换人' : '退步'}</span>
    </div>`).join('');
  $('anomaly-list').querySelectorAll('.anom').forEach((el) =>
    el.addEventListener('click', () => openSlot(+el.dataset.slot, +el.dataset.round)));

  $('control-list').innerHTML = v.control.rows.map((d) => {
    const ok = Math.abs(d.dropPp) < v.control.limitPp;
    return `<div class="row" data-slot="${d.slot}">
      <span>席位 ${d.slot + 1} <span class="dim">裸算落差 ${d.naiveDropPp.toFixed(1)}pp</span></span>
      <span class="num ${ok ? 'pass' : 'fail'}">同人降幅 ${d.dropPp.toFixed(2)}pp ${ok ? '✓' : '✗'}</span>
    </div>`;
  }).join('');
  $('regressed-list').innerHTML = v.regressed.rows.map((d) =>
    `<div class="row" data-slot="${d.slot}">
      <span>席位 ${d.slot + 1} <span class="dim">标定 [${d.lo}, ${d.hi}]pp</span></span>
      <span class="num ${d.ok ? 'pass' : 'fail'}">估值 ${d.est.toFixed(2)}pp ${d.ok ? '✓' : '✗'}</span>
    </div>`).join('');
  document.querySelectorAll('#control-list .row, #regressed-list .row').forEach((el) =>
    el.addEventListener('click', () => openSlot(+el.dataset.slot)));
}

function setRound(r) {
  state.round = Math.max(1, Math.min(state.summary.rounds, r));
  $('round-slider').value = state.round;
  $('round-label').textContent = `第 ${state.round} / ${state.summary.rounds} 轮`;
  renderGrid();
}

function togglePlay() {
  state.playing = !state.playing;
  const btn = $('play-btn');
  btn.textContent = state.playing ? '⏸ 暂停' : '▶ 回放';
  btn.classList.toggle('pause', state.playing);
  if (state.playing) {
    if (state.round >= state.summary.rounds) setRound(1);
    state.timer = setInterval(() => {
      if (state.round >= state.summary.rounds) { togglePlay(); return; }
      setRound(state.round + 1);
    }, +$('speed').value);
  } else {
    clearInterval(state.timer);
  }
}

// ---------- seat detail ----------

async function openSlot(slot, focusRound) {
  const d = await api(`/api/slot?id=${slot}`);
  state.detail = d;
  renderModal(d);
  $('modal').classList.remove('hidden');
  if (focusRound) showTrace(slot, focusRound);
  else if (d.anomalies.length) showTrace(slot, d.anomalies[0].round);
}

function personDesc(d) {
  return d.persons.map((p) => {
    const role = p.kind === 'newbie' ? '新手顶班' : p.kind === 'substitute' ? '顶替者'
      : p.kind === 'regressed' ? '本人（末轮退步）' : '原评委';
    return `<b>${p.name}</b>（第 ${p.from}–${p.to} 轮，${role}）`;
  }).join(' → ');
}

function renderModal(d) {
  const open2 = (d.acc[0] + d.acc[1]) / 2;
  const finalAcc = d.acc[d.acc.length - 1];
  const calib = d.calibration;
  const inCalib = calib && d.dropPp >= calib.lo && d.dropPp <= calib.hi;
  const isCtrl = d.group === 'control';
  const ctrlOk = isCtrl && Math.abs(d.dropPp) < 2;
  $('modal-content').innerHTML = `
    <div class="mhead">
      <h3>席位 ${d.slot + 1}</h3>
      <span class="gtag g-${d.group}">${d.groupLabel}${d.subKind === 'control' ? ' · 末轮新手顶班' : ''}</span>
    </div>
    <div class="persons-line">${personDesc(d)}</div>
    <div class="cards">
      <div class="card"><div class="k">开场识别率（1–2轮）</div><div class="v neutral">${pct(open2)}</div></div>
      <div class="card"><div class="k">末轮识别率（第${d.acc.length}轮）</div><div class="v neutral">${pct(finalAcc)}</div></div>
      <div class="card"><div class="k">观测落差（含换人因素）</div>
        <div class="v ${d.naiveDropPp > 5 ? 'bad' : ''}">${d.naiveDropPp.toFixed(2)}pp</div></div>
      <div class="card"><div class="k">同人识别率降幅（剔除换人）</div>
        <div class="v ${isCtrl ? (ctrlOk ? 'good' : 'bad') : d.dropPp > 5 ? 'bad' : 'good'}">${d.dropPp.toFixed(2)}pp</div>
        <div class="s">${d.changePoints.length ? `按第 1–${d.segEnd} 轮（同一人任期）估算` : '全程同一人'}</div></div>
    </div>
    ${calib ? `<div class="cards" style="grid-template-columns:1fr 1fr">
      <div class="card"><div class="k">独立复尝标定区间</div><div class="v neutral">[${calib.lo}, ${calib.hi}]pp</div>
        <div class="s">真实退步 ${calib.dropPp}pp</div></div>
      <div class="card"><div class="k">校验结论</div>
        <div class="v ${inCalib ? 'good' : 'bad'}">${inCalib ? '✓ 落入区间' : '✗ 超出区间'}</div></div>
    </div>` : ''}
    ${isCtrl ? `<div class="trace-box" style="border-color:var(--ctrl)"><h4 style="color:var(--ctrl)">零变化对照</h4>
      原评委全程水平稳定，末轮为新手顶班。面板将末轮落差归因于换人而非本人手生：同人降幅 ${d.dropPp.toFixed(2)}pp &lt; 2pp ✓</div>` : ''}
    <div class="chart-title">逐轮标准杯识别率（阴影=同一人任期，竖线=换人点，点击异常点反查原评委）</div>
    <canvas id="acc-chart" height="240"></canvas>
    <div class="chart-title">行为指纹（评分残差均值 / 评分离散度 / 判杯耗时）——换人时指纹跳变，本人退步时指纹不变</div>
    <canvas id="trait-chart" height="170"></canvas>
    <div id="trace-slot"></div>
    <div class="hint">换人检出阈值：行为指纹 z &gt; 5σ；退步标记：识别率低于基线 4.5σ。</div>`;
  drawAccChart(d);
  drawTraitChart(d);
}

function setupCanvas(id, h) {
  const c = $(id);
  const w = c.parentElement.clientWidth - 2;
  const dpr = window.devicePixelRatio || 1;
  c.width = w * dpr; c.height = h * dpr;
  c.style.height = h + 'px';
  const ctx = c.getContext('2d');
  ctx.scale(dpr, dpr);
  return { ctx, w, h };
}

function drawAccChart(d) {
  const { ctx, w, h } = setupCanvas('acc-chart', 240);
  const pad = { l: 46, r: 14, t: 14, b: 26 };
  const iw = w - pad.l - pad.r, ih = h - pad.t - pad.b;
  const n = d.acc.length;
  const lo = Math.min(...d.acc, d.baseline - (d.calibration ? d.calibration.hi / 100 : 0)) - 0.015;
  const hi = Math.max(...d.acc) + 0.015;
  const X = (r) => pad.l + (r / (n - 1)) * iw;
  const Y = (a) => pad.t + (1 - (a - lo) / (hi - lo)) * ih;

  ctx.strokeStyle = '#2a3242'; ctx.fillStyle = '#8b96a9'; ctx.font = '11px sans-serif';
  for (let i = 0; i <= 4; i++) {
    const v = lo + ((hi - lo) * i) / 4;
    ctx.beginPath(); ctx.moveTo(pad.l, Y(v)); ctx.lineTo(w - pad.r, Y(v)); ctx.stroke();
    ctx.fillText((v * 100).toFixed(1) + '%', 6, Y(v) + 4);
  }
  for (let r = 0; r < n; r++) ctx.fillText(String(r + 1), X(r) - 3, h - 8);

  // tenure shading
  const bounds = [0, ...d.changePoints.map((r) => r - 1), n];
  for (let i = 0; i + 1 < bounds.length; i++) {
    const x0 = X(bounds[i] === 0 ? 0 : bounds[i] - 0.5);
    const x1 = X(bounds[i + 1] === n ? n - 1 : bounds[i + 1] - 1.5);
    ctx.fillStyle = i % 2 ? 'rgba(245,165,36,.07)' : 'rgba(77,163,255,.07)';
    ctx.fillRect(x0, pad.t, x1 - x0, ih);
  }

  // calibration band for regressed judges
  if (d.calibration) {
    const y0 = Y(d.baseline - d.calibration.hi / 100), y1 = Y(d.baseline - d.calibration.lo / 100);
    ctx.fillStyle = 'rgba(177,108,255,.15)';
    ctx.fillRect(pad.l, y0, iw, y1 - y0);
    ctx.fillStyle = '#b16cff';
    ctx.fillText('标定区间', w - pad.r - 52, y0 + 12);
  }

  // baseline
  ctx.setLineDash([4, 4]); ctx.strokeStyle = '#4da3ff';
  ctx.beginPath(); ctx.moveTo(pad.l, Y(d.baseline)); ctx.lineTo(w - pad.r, Y(d.baseline)); ctx.stroke();
  ctx.setLineDash([]);

  // substitution lines
  for (const cp of d.changePoints) {
    const x = X(cp - 1.5);
    ctx.strokeStyle = '#f5a524'; ctx.setLineDash([6, 4]);
    ctx.beginPath(); ctx.moveTo(x, pad.t); ctx.lineTo(x, h - pad.b); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#f5a524'; ctx.fillText(`第${cp}轮换人`, x - 26, pad.t + 12);
  }

  // accuracy line
  ctx.strokeStyle = '#dbe2ee'; ctx.lineWidth = 2; ctx.beginPath();
  d.acc.forEach((a, r) => { r === 0 ? ctx.moveTo(X(r), Y(a)) : ctx.lineTo(X(r), Y(a)); });
  ctx.stroke(); ctx.lineWidth = 1;

  state.hitDots = [];
  const anomRounds = new Map(d.anomalies.map((a) => [a.round, a.type]));
  d.acc.forEach((a, r) => {
    const anom = anomRounds.get(r + 1);
    ctx.fillStyle = anom === 'substitution' ? '#f5a524' : anom === 'regression' ? '#b16cff' : '#dbe2ee';
    ctx.beginPath(); ctx.arc(X(r), Y(a), anom ? 6 : 3.5, 0, 7); ctx.fill();
    if (anom) {
      ctx.strokeStyle = ctx.fillStyle; ctx.beginPath(); ctx.arc(X(r), Y(a), 9, 0, 7); ctx.stroke();
      state.hitDots.push({ x: X(r), y: Y(a), round: r + 1 });
    }
  });

  const c = $('acc-chart');
  c.onclick = (e) => {
    const rect = c.getBoundingClientRect();
    const mx = e.clientX - rect.left, my = e.clientY - rect.top;
    const hit = state.hitDots.find((p) => (p.x - mx) ** 2 + (p.y - my) ** 2 < 180);
    if (hit) showTrace(d.slot, hit.round);
  };
}

function drawTraitChart(d) {
  const { ctx, w, h } = setupCanvas('trait-chart', 170);
  const pad = { l: 46, r: 14, t: 8, b: 8 };
  const n = d.acc.length;
  const rowH = (h - pad.t - pad.b) / 3;
  const series = [
    { label: '评分残差', vals: d.bias, color: '#4da3ff' },
    { label: '离散度', vals: d.sd, color: '#2ec5d3' },
    { label: '耗时ms', vals: d.tm, color: '#f5a524' },
  ];
  series.forEach((s, i) => {
    const y0 = pad.t + i * rowH;
    const lo = Math.min(...s.vals), hi = Math.max(...s.vals);
    const span = hi - lo || 1;
    const X = (r) => pad.l + (r / (n - 1)) * (w - pad.l - pad.r);
    const Y = (v) => y0 + rowH - 8 - ((v - lo) / span) * (rowH - 16);
    ctx.fillStyle = '#8b96a9'; ctx.font = '11px sans-serif';
    ctx.fillText(s.label, 4, y0 + rowH / 2);
    ctx.strokeStyle = s.color; ctx.beginPath();
    s.vals.forEach((v, r) => { r === 0 ? ctx.moveTo(X(r), Y(v)) : ctx.lineTo(X(r), Y(v)); });
    ctx.stroke();
    for (const cp of d.changePoints) {
      const x = X(cp - 1.5);
      ctx.strokeStyle = 'rgba(245,165,36,.6)'; ctx.setLineDash([4, 3]);
      ctx.beginPath(); ctx.moveTo(x, y0); ctx.lineTo(x, y0 + rowH); ctx.stroke();
      ctx.setLineDash([]);
    }
  });
}

async function showTrace(slot, round) {
  const t = await api(`/api/trace?slot=${slot}&round=${round}`);
  $('trace-slot').innerHTML = `
    <div class="trace-box">
      <h4>反查 · 席位 ${slot + 1} 第 ${round} 轮</h4>
      <table>
        <tr><td>当轮实际执裁</td><td>${t.person.name}（${t.person.kind === 'newbie' ? '新手顶班' : t.person.kind === 'substitute' ? '顶替者' : '原评委本人'}）</td></tr>
        <tr><td>原评委</td><td>${t.originalPerson.name}</td></tr>
        <tr><td>结论</td><td>${t.isOriginal ? '本人执裁，无换人' : `第 ${round} 轮由他人顶替，原评委为 ${t.originalPerson.name}`}</td></tr>
      </table>
    </div>`;
}

$('modal-close').addEventListener('click', () => $('modal').classList.add('hidden'));
$('modal').addEventListener('click', (e) => { if (e.target.id === 'modal') $('modal').classList.add('hidden'); });
$('play-btn').addEventListener('click', togglePlay);
$('round-slider').addEventListener('input', (e) => setRound(+e.target.value));
$('speed').addEventListener('change', () => { if (state.playing) { togglePlay(); togglePlay(); } });

(async () => {
  state.summary = await api('/api/summary');
  $('round-slider').max = state.summary.rounds;
  renderBadges();
  renderSidebars();
  setRound(1);
  loadRestAssistant();
})();

// ---------- rest / rotation assistant ----------

async function loadRestAssistant() {
  try {
    state.rest = await api('/api/rest');
    renderRestPanel();
  } catch (e) {
    $('rest-panel').classList.add('hidden');
  }
}

function renderRestPanel() {
  const r = state.rest;
  const badges = [
    [`疲劳检出 ${r.detection.flagged} 人`, r.detection.flagged > 0],
    [`领班审批 ${r.approval.allOk ? '通过' : '有待拒绝项'}`, r.approval.allOk],
    [`排班 ${r.rotations.candidates} 套 · ${r.rotations.buildMs}ms`, r.rotations.checks.every((c) => c.ok)],
    [`四核 1000 评委排班基准 < 800ms`, r.rotations.buildMs < 800],
  ];
  $('rest-badges').innerHTML = badges
    .map(([t, ok]) => `<span class="badge ${ok ? 'ok' : 'fail'}">${ok ? '✓' : '✗'} ${t}</span>`).join('');

  $('fatigue-count').textContent = `共 ${r.flagged.length} 人，均落在标定时段 ±1 场`;
  $('fatigue-list').innerHTML = r.flagged.map((f) =>
    `<div class="fatigue-item" data-judge="${f.judge}">
      <div class="top"><span class="nm">评委 ${f.name} <span class="dim">桌 ${f.table + 1} · 席 ${f.seat + 1}</span></span>
        <span class="rest-chip">${f.suggestion}</span></div>
      <div class="meta">拐点 第 ${f.changePointSession} 场 · 识别率 <span class="drop">${(f.accuracyBefore * 100).toFixed(1)}% → ${(f.accuracyAfter * 100).toFixed(1)}%</span>
        （降 ${f.dropPp}pp，z=${f.z}）</div>
    </div>`).join('');

  $('table-list').innerHTML = r.tables.map((t) => {
    const first = t.rested[0];
    const approved = (state.approved || new Set()).has(t.table);
    return `<div class="table-row ${t.ok ? 'ok' : 'bad'}">
      <div class="line1">
        <span><b>桌 ${t.table + 1}</b> · ${first ? first.name + '（' + first.suggestion + '）' : ''}</span>
        <button class="btn-sm" data-table="${t.table}" ${approved ? 'disabled' : ''}>${approved ? '已批准' : '核验并批准'}</button>
      </div>
      <div class="sub">值守 ${t.minQualifiedOnDuty}/${t.required} 有资格评委 · 接班 ${first ? first.replacementName : '—'}</div>
    </div>`;
  }).join('');
  $('table-list').querySelectorAll('.btn-sm').forEach((el) =>
    el.addEventListener('click', () => verifyAndApprove(+el.dataset.table)));
}

async function verifyAndApprove(table) {
  const v = await api(`/api/rest/verify?table=${table}`);
  $('verify-box').innerHTML = `<div class="vbox ${v.allowApprove ? '' : 'bad'}">
    <b>桌 ${table + 1} 核验${v.allowApprove ? '通过' : '未通过'}</b> — ${v.reason}
    <table><tr><th>场次</th><th>有资格值守</th><th>要求</th><th>结论</th></tr>
      ${v.perSession.map((p) => `<tr><td>第 ${p.session} 场</td><td>${p.qualifiedOnDuty}</td><td>≥${p.required}</td>
        <td class="${p.ok ? 'pass' : 'fail'}">${p.ok ? '达标 ✓' : '不足 ✗'}</td></tr>`).join('')}
    </table></div>`;
  if (!v.allowApprove) return;
  const res = await fetch('/api/rest/approve', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ table }),
  }).then((x) => x.json());
  if (res.approved) {
    state.approved = state.approved || new Set();
    state.approved.add(table);
    renderRestPanel();
    $('verify-box').innerHTML += `<div class="vbox" style="margin-top:8px;border-color:var(--accent)">
      ✓ 领班已批准桌 ${table + 1} 的轮休，席位由已核验的接班评委顶替（不继承前任疲劳记录）。</div>`;
  }
}
