'use strict';
const path = require('path');
const fs = require('fs');
const { REST_CFG } = require('./common');
const { loadStream, analyzeArrays } = require('./fatigue');
const { DEFAULT_RULES, buildRosterIndex, buildProposals, evaluateApproval } = require('./rest-assistant');
const { buildRotations, verifyRota } = require('./scheduler');

// Ties fatigue detection, rest proposals, foreman approval and rotation
// scheduling into the report the panel serves.
function buildRestReport(dataDir) {
  const t0 = process.hrtime.bigint();
  const meta = JSON.parse(fs.readFileSync(path.join(dataDir, 'tasting-meta.json'), 'utf8'));
  const rules = {
    ...DEFAULT_RULES,
    tables: REST_CFG.tables,
    sessions: REST_CFG.sessions,
    poolPerTable: REST_CFG.poolPerTable,
    seatsPerTable: REST_CFG.seatsPerTable,
    candidates: 4,
  };

  const stream = loadStream(dataDir);
  const detection = analyzeArrays(stream, {});
  const byId = new Map(detection.judges.map((j) => [j.judge, j]));
  const rosterIndex = buildRosterIndex(meta.roster);
  const proposals = buildProposals(detection.flagged, rosterIndex, rules);

  // rest map drives both approval and rotations
  const restMap = new Map();
  for (const p of proposals) {
    for (let s = p.fromSession; s <= p.toSession; s++) {
      if (!restMap.has(p.judge)) restMap.set(p.judge, new Set());
      restMap.get(p.judge).add(s);
    }
  }

  const approval = evaluateApproval(proposals, rosterIndex, rules);
  const tBuild = process.hrtime.bigint();
  const rotas = buildRotations(rules, restMap);
  const tEnd = process.hrtime.bigint();

  const rotaChecks = rotas.map((r) => {
    const v = verifyRota(r, rules, restMap);
    return { candidate: r.candidate, ok: v.ok, violations: v.count };
  });

  const flagged = detection.flagged.map((d) => ({
    judge: d.judge,
    name: meta.persons[d.judge] ? meta.persons[d.judge].name : '#' + d.judge,
    table: meta.persons[d.judge] ? meta.persons[d.judge].table : null,
    seat: d.seat,
    accuracy: d.accuracy,
    accuracyBefore: d.accuracyBefore,
    accuracyAfter: d.accuracyAfter,
    dropPp: d.dropPp,
    z: d.z,
    changePointSession: d.changePointSession,
    changePointTasting: d.changePointTasting,
    rest: d.rest,
    suggestion: d.suggestion,
  }));

  const tableChecks = approval.tables.map((t) => {
    const rested = t.proposals.map((p) => ({
      judge: p.judge,
      name: meta.persons[p.judge] ? meta.persons[p.judge].name : '#' + p.judge,
      fromSession: p.fromSession,
      toSession: p.toSession,
      replacement: p.replacement,
      replacementName: meta.persons[p.replacement] ? meta.persons[p.replacement].name : '#' + p.replacement,
      suggestion: p.suggestion,
    }));
    // min qualified on duty across the sessions each rest touches
    let minOn = rules.seatsPerTable;
    const sessionCover = [];
    for (const p of t.proposals) {
      for (let s = p.fromSession; s <= p.toSession; s++) {
        const q = t.schedule.perSession[s - 1];
        if (!q) continue;
        minOn = Math.min(minOn, q.qualifiedOn);
        if (!sessionCover.some((x) => x.session === s)) {
          sessionCover.push({
            session: s, qualifiedOnDuty: q.qualifiedOn, onDuty: q.onDuty,
            filler: q.filler, required: rules.minQualified, ok: q.ok,
          });
        }
      }
    }
    sessionCover.sort((a, b) => a.session - b.session);
    return {
      table: t.table,
      ok: t.ok,
      rested,
      minQualifiedOnDuty: minOn,
      required: rules.minQualified,
      sessionCover,
      problems: t.schedule.problems,
      conflicts: t.conflicts,
    };
  });

  return {
    config: rules,
    detection: {
      records: detection.records,
      judges: detection.judges.length,
      flagged: detection.flagged.length,
      timingMs: detection.timingMs,
    },
    flagged,
    proposals,
    approval: {
      allOk: approval.ok,
      approvedTables: approval.approved,
      rejected: approval.rejected,
    },
    tables: tableChecks,
    rotations: {
      candidates: rotas.length,
      checks: rotaChecks,
      buildMs: +((Number(tEnd - tBuild) / 1e6)).toFixed(2),
    },
    timingMs: +((Number(tEnd - t0) / 1e6)).toFixed(1),
  };
}

module.exports = { buildRestReport };
