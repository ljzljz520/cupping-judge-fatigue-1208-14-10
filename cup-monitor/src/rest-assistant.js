'use strict';

// Rest / rotation assistant.
//
// Turns fatigue detections into rest proposals, validates every proposal against
// the roster, and records the foreman's approval. Rest state is tracked per
// judge identity for the whole event, so a chair handed to a replacement never
// carries the previous holder's fatigue record.

const DEFAULT_RULES = {
  minQualified: 2,      // qualified judges required at every table, every session
  sessions: 40,
  tables: 200,
  poolPerTable: 5,
  seatsPerTable: 2,
  slotsPerSession: 4,   // rotation sub-slots a session is divided into
  candidates: 4,
};

function buildRosterIndex(roster) {
  const byJudge = new Map();
  const byTable = new Map();
  for (const t of roster) {
    byTable.set(t.table, t);
    for (const q of t.qualified) {
      if (!byJudge.has(q)) byJudge.set(q, { judge: q, table: t.table });
    }
  }
  return { byJudge, byTable };
}

// Validate a whole set of proposals for one table. `resting` maps session ->
// Set of judge ids that will be off that session. A resting judge is removed
// from the chairs and the table back-fills from its qualified pool; approval
// requires the chairs to stay filled and the qualified on-duty count to stay
// at or above the hard minimum for every affected session.
function checkTableSchedule(table, resting, rules) {
  const minQ = rules.minQualified;
  const seats = rules.seatsPerTable;
  const perSession = [];
  const problems = [];

  for (let s = 1; s <= rules.sessions; s++) {
    const offNow = resting.get(s) || EMPTY_SET;
    const base = table.onDuty[s - 1];
    const on = base.filter((j) => !offNow.has(j));
    const available = table.qualified.filter((j) => !offNow.has(j) && !on.includes(j));
    const need = seats - on.length;
    const fillers = available.slice(0, Math.max(0, need));
    const finalOn = on.concat(fillers);
    const qualifiedOn = finalOn.filter((j) => table.qualified.includes(j)).length;
    const ok = finalOn.length === seats && qualifiedOn >= minQ;
    if (!ok) {
      problems.push({
        session: s,
        onDuty: on,
        filler: fillers,
        qualifiedOn,
        reason: finalOn.length !== seats ? 'chair-unfilled' : 'below-min-qualified',
      });
    }
    perSession.push({ session: s, onDuty: on, filler: fillers, qualifiedOn, ok });
  }
  return { ok: problems.length === 0, problems, perSession };
}

// Assemble rest proposals from fatigue detections. Each flagged judge rests for
// its detected block, at its home table, with a named rested replacement.
function buildProposals(detections, rosterIndex, rules) {
  const proposals = [];
  for (const d of detections) {
    if (!d.flagged || !d.rest) continue;
    const home = rosterIndex.byJudge.get(d.judge);
    if (!home) continue;
    const table = rosterIndex.byTable.get(home.table);
    const replacement = table.qualified.find((j) => j !== d.judge);
    proposals.push({
      judge: d.judge,
      table: home.table,
      fromSession: d.rest.fromSession,
      toSession: d.rest.toSession,
      changePointSession: d.changePointSession,
      replacement,
      suggestion: d.suggestion,
    });
  }
  return proposals;
}

// Foreman gate: evaluate all proposals, group per table, re-check the hard
// constraint across overlapping rests, and refuse approval on any violation.
// Detections are keyed purely on judge identity; a replacement is its own
// person, so its (possibly flagged) record is never the rested judge's record.
function evaluateApproval(proposals, rosterIndex, rules) {
  const byTable = new Map();
  for (const p of proposals) {
    if (!byTable.has(p.table)) byTable.set(p.table, []);
    byTable.get(p.table).push(p);
  }

  const results = [];
  for (const [tableId, ps] of byTable) {
    const table = rosterIndex.byTable.get(tableId);
    const resting = new Map();
    const conflicts = [];
    for (const p of ps) {
      if (p.replacement == null || p.replacement === p.judge) {
        conflicts.push({ judge: p.judge, reason: 'no-distinct-replacement' });
        continue;
      }
      for (let s = p.fromSession; s <= p.toSession; s++) {
        if (!resting.has(s)) resting.set(s, new Set());
        resting.get(s).add(p.judge);
      }
    }
    const sched = checkTableSchedule(table, resting, rules);
    results.push({
      table: tableId,
      proposals: ps,
      conflicts,
      ok: sched.ok && conflicts.length === 0,
      schedule: sched,
    });
  }

  const approved = results.filter((r) => r.ok);
  const rejected = results.filter((r) => !r.ok);
  return {
    ok: rejected.length === 0,
    approved: approved.map((r) => r.table),
    rejected: rejected.map((r) => ({ table: r.table, problems: r.schedule.problems, conflicts: r.conflicts })),
    tables: results,
  };
}

const EMPTY_SET = new Set();

module.exports = {
  DEFAULT_RULES,
  buildRosterIndex,
  checkTableSchedule,
  buildProposals,
  evaluateApproval,
};
