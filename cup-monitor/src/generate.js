'use strict';
const fs = require('fs');
const path = require('path');
const { CFG, OFF, HEADER, mulberry32, makeNormal, makeName } = require('./common');

const rand = mulberry32(CFG.seed);
const normal = makeNormal(rand);
const usedNames = new Set();

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

function makePerson(kind, p0) {
  return {
    id: -1,
    name: makeName(rand, usedNames),
    kind,
    p0,
    bias: normal() * 0.6,
    sigma: 0.75 + rand() * 0.5,
    tmean: 350 + rand() * 600,
  };
}

const traitGap = (a, b) => Math.max(
  Math.abs(a.bias - b.bias) / 0.15,
  Math.abs(Math.log(a.sigma / b.sigma)) / 0.18,
  Math.abs(a.tmean - b.tmean) / 150,
);

function makeSubstitute(orig, kind, p0) {
  // A substitute must differ from the seat's original judge in at least one
  // identity trait by a detectable margin; otherwise re-draw.
  for (;;) {
    const p = makePerson(kind, p0);
    if (traitGap(orig, p) >= 1) return p;
  }
}

const persons = [];
const addPerson = (p) => { p.id = persons.length; persons.push(p); return p; };

// slotPlan[s] = [{person, from, to}] rounds 0-indexed inclusive
const slotPlan = [];
const groupOf = new Array(CFG.slots).fill('filler');
const regDrops = [6.5, 8, 9, 11, 12.5, 14, 16, 18];
const regressed = [];
const substitutions = [];
const control = [];

for (let s = 0; s < CFG.slots; s++) {
  if (s < CFG.subSlots) {
    groupOf[s] = 'substitution';
    const orig = addPerson(makePerson('original', 0.78 + rand() * 0.14));
    const subAt = 4 + ((rand() * 7) | 0); // 1-indexed round 4..10
    const sub = addPerson(makeSubstitute(orig, 'substitute', 0.6 + rand() * 0.32));
    slotPlan.push([
      { person: orig, from: 0, to: subAt - 2 },
      { person: sub, from: subAt - 1, to: CFG.rounds - 1 },
    ]);
    substitutions.push({ slot: s, round: subAt, from: orig.id, to: sub.id, kind: 'mid' });
  } else if (s < CFG.subSlots + CFG.regSlots) {
    groupOf[s] = 'regressed';
    const i = s - CFG.subSlots;
    const p0 = 0.8 + rand() * 0.1;
    const dropPp = regDrops[i];
    const person = addPerson(makePerson('regressed', p0));
    person.dropPp = dropPp;
    person.pEnd = p0 - dropPp / 100;
    slotPlan.push([{ person, from: 0, to: CFG.rounds - 1 }]);
    // independent re-tasting calibration interval for the true drop
    const center = dropPp + normal() * 0.3;
    const half = 1.6 + rand() * 0.6;
    regressed.push({
      slot: s, person: person.id, dropPp,
      calibLo: +(center - half).toFixed(2),
      calibHi: +(center + half).toFixed(2),
    });
  } else if (s < CFG.subSlots + CFG.regSlots + CFG.ctrlSlots) {
    groupOf[s] = 'control';
    const p0 = 0.8 + rand() * 0.1;
    const orig = addPerson(makePerson('control-original', p0));
    const gap = 0.15 + rand() * 0.13;
    const newbie = addPerson(makeSubstitute(orig, 'newbie', Math.max(0.4, p0 - gap)));
    slotPlan.push([
      { person: orig, from: 0, to: CFG.rounds - 2 },
      { person: newbie, from: CFG.rounds - 1, to: CFG.rounds - 1 },
    ]);
    substitutions.push({ slot: s, round: CFG.rounds, from: orig.id, to: newbie.id, kind: 'control' });
    control.push({ slot: s, original: orig.id, newbie: newbie.id, round: CFG.rounds });
  } else {
    const person = addPerson(makePerson('stable', 0.75 + rand() * 0.17));
    slotPlan.push([{ person, from: 0, to: CFG.rounds - 1 }]);
  }
}

// recognition probability for a slot at a round (0-indexed)
function pAt(s, r) {
  const g = groupOf[s];
  const seg = slotPlan[s].find((e) => r >= e.from && r <= e.to);
  const p = seg.person;
  if (g === 'regressed' && r >= CFG.regDropStart) return p.pEnd;
  return p.p0;
}

const cupQuality = new Float32Array(CFG.cups);
for (let c = 0; c < CFG.cups; c++) cupQuality[c] = clamp(75 + normal() * 5, 40, 100);

const n = CFG.recordCount;
const buf = Buffer.alloc(OFF.total);
buf.write('CUP1', 0);
buf.writeUInt32LE(n, 4);
buf.writeUInt32LE(CFG.rounds, 8);
buf.writeUInt32LE(CFG.slots, 12);
buf.writeUInt32LE(CFG.perSlotRound, 16);
buf.writeUInt32LE(CFG.cups, 20);

const scores = new Float32Array(buf.buffer, OFF.scores, n);
const cups = new Uint16Array(buf.buffer, OFF.cups, n);
const decms = new Uint16Array(buf.buffer, OFF.decms, n);
const rounds = new Uint8Array(buf.buffer, OFF.rounds, n);
const slotsA = new Uint8Array(buf.buffer, OFF.slots, n);
const flags = new Uint8Array(buf.buffer, OFF.flags, n);

const t0 = Date.now();
let idx = 0;
for (let s = 0; s < CFG.slots; s++) {
  for (let r = 0; r < CFG.rounds; r++) {
    const seg = slotPlan[s].find((e) => r >= e.from && r <= e.to);
    const p = seg.person;
    const pRec = pAt(s, r);
    for (let i = 0; i < CFG.perSlotRound; i++, idx++) {
      const cup = (rand() * CFG.cups) | 0;
      const isStd = cup < CFG.standardCups;
      const rec = rand() < (isStd ? pRec : CFG.falsePositiveRate);
      const score = clamp(cupQuality[cup] + p.bias + normal() * p.sigma, 0, 100);
      const dec = clamp(Math.round(Math.exp(Math.log(p.tmean) + normal() * CFG.timeLogSigma)), 80, 5000);
      scores[idx] = score;
      cups[idx] = cup;
      decms[idx] = dec;
      rounds[idx] = r;
      slotsA[idx] = s;
      flags[idx] = (isStd ? 1 : 0) | (rec ? 2 : 0);
    }
  }
}

const dataDir = path.join(__dirname, '..', 'data');
fs.mkdirSync(dataDir, { recursive: true });
fs.writeFileSync(path.join(dataDir, 'judgings.bin'), buf);

// personnel check-in registry: who actually sat in each seat each round
const registry = [];
for (let s = 0; s < CFG.slots; s++) {
  registry.push(slotPlan[s].map((seg) => ({ person: seg.person.id, from: seg.from + 1, to: seg.to + 1 })));
}

const meta = {
  config: { ...CFG, generatedAt: new Date().toISOString(), genMs: Date.now() - t0 },
  persons: persons.map((p) => ({
    id: p.id, name: p.name, kind: p.kind, p0: +p.p0.toFixed(4),
    bias: +p.bias.toFixed(4), sigma: +p.sigma.toFixed(4), tmean: +p.tmean.toFixed(1),
    ...(p.dropPp ? { dropPp: p.dropPp, pEnd: +p.pEnd.toFixed(4) } : {}),
  })),
  groupOf,
  registry,
  groundTruth: { substitutions, regressed, control },
};
fs.writeFileSync(path.join(dataDir, 'meta.json'), JSON.stringify(meta, null, 1));

console.log(`records=${n} persons=${persons.length} genMs=${Date.now() - t0}`);
console.log(`bin=${(OFF.total / 1048576).toFixed(1)}MiB substitutions=${substitutions.length} regressed=${regressed.length} control=${control.length}`);
