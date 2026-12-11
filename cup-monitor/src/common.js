'use strict';

const CFG = {
  seed: 20261211,
  rounds: 12,
  slots: 48,
  perSlotRound: 6250, // 48 * 12 * 6250 = 3,600,000 records
  cups: 30000,
  standardCups: 15000, // cupId < 15000 => standard cup
  subSlots: 20,   // seats 0..19:  mid-event substitution
  regSlots: 8,    // seats 20..27: genuine final-round regression
  ctrlSlots: 8,   // seats 28..35: zero-change control (newbie fills last round)
  fillSlots: 12,  // seats 36..47: stable fillers
  regDropStart: 9,     // 0-indexed: regression begins at round 10
  detectZ: 5.0,        // change-point threshold on identity traits
  regFlagZ: 4.5,       // per-round accuracy anomaly threshold
  ctrlMaxDropPp: 2.0,  // hard requirement: control-group same-person drop < 2pp
  timeLogSigma: 0.22,  // decision-time lognormal sigma (model constant)
  falsePositiveRate: 0.06,
};
CFG.recordCount = CFG.slots * CFG.rounds * CFG.perSlotRound;

// --- rest assistant / rotation scheduling scenario -------------------------
// Continuous-tasting records: each judge tastes `tastingsPerSession` cups per
// session over `sessions` sessions. Fatigue shows up as a sustained drop in
// standard-cup identification; the assistant turns it into a rest proposal.
const REST_CFG = {
  seed: 20261212,
  judges: 1000,
  sessions: 40,
  tastingsPerSession: 12,
  tables: 200,
  poolPerTable: 5,        // 200 * 5 = 1000 judges
  seatsPerTable: 2,       // the two on-duty chairs of a table
  fatiguedJudges: 60,     // injected real, sustained mis-identification
  stableP: [0.80, 0.88],  // healthy recognition rate range
  fatigueP: [0.36, 0.50], // post-onset recognition rate range
  onsetSessionRange: [10, 30],
  misIdRun: [8, 12],      // forced consecutive wrong identifications at onset
  restSessions: 3,
};
REST_CFG.tastings = REST_CFG.sessions * REST_CFG.tastingsPerSession;

const HEADER = 64;
const OFF = (() => {
  const n = CFG.recordCount;
  const scores = HEADER;
  const cups = scores + 4 * n;
  const decms = cups + 2 * n;
  const rounds = decms + 2 * n;
  const slots = rounds + n;
  const flags = slots + n;
  return { scores, cups, decms, rounds, slots, flags, total: flags + n };
})();

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeNormal(rand) {
  let spare = null;
  return function () {
    if (spare !== null) { const v = spare; spare = null; return v; }
    let u = 0, v = 0, s = 0;
    do { u = rand() * 2 - 1; v = rand() * 2 - 1; s = u * u + v * v; } while (s >= 1 || s === 0);
    const m = Math.sqrt(-2 * Math.log(s) / s);
    spare = v * m;
    return u * m;
  };
}

const SURNAMES = '陈林黄张李王吴刘蔡杨许郑谢郭洪邱曾廖赖周叶苏庄江吕何罗高萧潘朱简钟彭游詹胡施沈余卢梁颜柯翁魏孙戴范方宋邓杜傅侯曹薛丁'.split('');
const GIVEN = '茗澜砚澈衡岚笙栩湛璨澄珂琮琰昀晗熙然诺一凡宁远岑蔚棠溪霖骁嵘峥'.split('');

function makeName(rand, used) {
  for (;;) {
    const n = SURNAMES[(rand() * SURNAMES.length) | 0] +
      GIVEN[(rand() * GIVEN.length) | 0] +
      (rand() < 0.6 ? GIVEN[(rand() * GIVEN.length) | 0] : '');
    if (!used.has(n)) { used.add(n); return n; }
  }
}

module.exports = { CFG, REST_CFG, OFF, HEADER, mulberry32, makeNormal, makeName };
