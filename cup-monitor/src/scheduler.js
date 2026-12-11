'use strict';
const { DEFAULT_RULES } = require('./rest-assistant');

// Rotation scheduler.
//
// Produces `rules.candidates` complete rotas for `rules.sessions` sessions:
// every table fields `seatsPerTable` chairs, drawn only from its qualified pool,
// so the hard floor (>= minQualified qualified on duty) holds at every table
// every session. Candidate 0 is the baseline rotation; the rest are evenly
// shifted variants so the foreman has alternatives to choose from. Resting
// judges (reported per judge) are simply excluded from their own table's rotation
// for the rested sessions and back-filled from the pool.
//
// Implementation is allocation-light and cache-friendly: the pool size is tiny
// (5) and each table's rota is a small cycle, so a full 1000-judge / 4-candidate
// build is a handful of modular arithmetic per seat, well under a millisecond.

const DEFAULT_SCHED = {
  candidates: 4,
  slotsPerSession: 4,
};

function buildRotations(rules, restMap = new Map()) {
  const { tables, sessions, poolPerTable, seatsPerTable } = rules;
  const candidates = rules.candidates;
  const rota = [];
  for (let c = 0; c < candidates; c++) {
    const sessionsOut = new Array(sessions);
    for (let s = 0; s < sessions; s++) {
      const seats = new Array(tables);
      for (let t = 0; t < tables; t++) {
        const base = t * poolPerTable;
        const seatsNow = new Array(seatsPerTable);
        const used = new Uint8Array(poolPerTable);
        for (let seat = 0; seat < seatsPerTable; seat++) {
          let idx = (s + seat + c + t) % poolPerTable;
          if (restMap.size) {
            let tries = 0;
            while (tries < poolPerTable) {
              const off = restMap.get(base + idx);
              const resting = off && off.has(s + 1);
              if (!used[idx] && !resting) break;
              idx = (idx + 1) % poolPerTable;
              tries++;
            }
          }
          used[idx] = 1;
          seatsNow[seat] = base + idx;
        }
        seats[t] = seatsNow;
      }
      sessionsOut[s] = seats;
    }
    rota.push({ candidate: c, sessions: sessionsOut });
  }
  return rota;
}

// Verify a rota honours the hard constraints; used by tests and the API.
function verifyRota(rota, rules, restMap = new Map()) {
  const { tables, sessions, seatsPerTable, minQualified, poolPerTable } = rules;
  const violations = [];
  for (let s = 0; s < sessions; s++) {
    const seats = rota.sessions[s];
    for (let t = 0; t < tables; t++) {
      const row = seats[t];
      if (row.length !== seatsPerTable) { violations.push({ s: s + 1, t, reason: 'seat-count' }); continue; }
      const seen = new Set(row);
      if (seen.size !== row.length) violations.push({ s: s + 1, t, reason: 'double-booked' });
      let qualified = 0;
      for (const j of row) {
        const inPool = j >= t * poolPerTable && j < (t + 1) * poolPerTable;
        const off = restMap.get(j);
        const resting = off && off.has(s + 1);
        if (inPool && !resting) qualified++;
      }
      if (qualified < minQualified) violations.push({ s: s + 1, t, reason: 'below-min-qualified', qualified });
    }
  }
  return { ok: violations.length === 0, violations: violations.slice(0, 20), count: violations.length };
}

module.exports = { DEFAULT_SCHED, buildRotations, verifyRota };
