#!/usr/bin/env node
// Read-only integrity checks for the materialized process-context/v1 layer.
// Add --json for a machine-readable report.

import fs from 'node:fs';
import neo4j from 'neo4j-driver';

const readEnv = () => Object.fromEntries(
  fs.readFileSync('graph/.env', 'utf8')
    .split(/\r?\n/)
    .filter((line) => /^\s*[^#][^=]*=/.test(line))
    .map((line) => {
      const index = line.indexOf('=');
      return [
        line.slice(0, index).trim(),
        line.slice(index + 1).trim().replace(/^['"]|['"]$/g, ''),
      ];
    }),
);

const env = readEnv();
const driver = neo4j.driver(
  env.NEO4J_URI,
  neo4j.auth.basic(env.NEO4J_USERNAME, env.NEO4J_PASSWORD),
  { connectionTimeout: 30_000 },
);
const session = driver.session({ database: env.NEO4J_DATABASE });
const plain = (value) => {
  if (neo4j.isInt(value)) return value.toNumber();
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]));
  }
  return value;
};
const one = async (query, params = {}) => {
  const result = await session.run(query, params, { timeout: 120_000 });
  return result.records.length ? plain(result.records[0].toObject()) : null;
};
const all = async (query, params = {}) => {
  const result = await session.run(query, params, { timeout: 120_000 });
  return result.records.map((record) => plain(record.toObject()));
};

const failures = [];
const checks = [];
const check = (name, ok, detail) => {
  checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) failures.push({ name, detail });
};

const OPEN_CHAT_HUB = 'src/global/actions/api/chats.ts:228:29:281:1';

try {
  const state = await one(`
    MATCH (s:Derived:ProcessContextState)
    RETURN s.id AS id, s.ruleSetVersion AS version, s.snapshotId AS snapshotId,
           s.traceCount AS traces, s.stepCount AS steps,
           s.overlapCount AS overlaps, s.dependencyCount AS dependencies,
           s.graphNodeCount AS graphNodes, s.graphRelationshipCount AS graphRelationships
  `);
  check('state node exists', Boolean(state), state);
  if (state) {
    const actual = await one(`
      MATCH (p:Derived:ProcessTrace) WITH count(p) AS traces
      MATCH ()-[s:HAS_PROCESS_STEP]->() WITH traces, count(s) AS steps
      MATCH ()-[o:OVERLAPS_WITH]->() WITH traces, steps, count(o) AS overlaps
      MATCH ()-[d:DEPENDS_ON]->() WITH traces, steps, overlaps, count(d) AS dependencies
      RETURN traces, steps, overlaps, dependencies
    `);
    check('trace count matches state', actual.traces === state.traces, { declared: state.traces, actual: actual.traces });
    check('step count matches state', actual.steps === state.steps, { declared: state.steps, actual: actual.steps });
    check('overlap count matches state', actual.overlaps === state.overlaps, { declared: state.overlaps, actual: actual.overlaps });
    check('dependency count matches state', actual.dependencies === state.dependencies, { declared: state.dependencies, actual: actual.dependencies });

    const base = await one(`
      MATCH (n) WHERE NOT n:Derived RETURN count(n) AS nodes
    `);
    const baseRelationships = await one(`
      MATCH ()-[r]->() WHERE r.derivedLayer IS NULL
      RETURN count(r) AS relationships
    `);
    check('snapshot base node count is before derived layer', state.graphNodes === base.nodes,
      { declared: state.graphNodes, actual: base.nodes });
    check('snapshot base relationship count is before derived layer',
      state.graphRelationships === baseRelationships.relationships,
      { declared: state.graphRelationships, actual: baseRelationships.relationships });
  }

  const orphanHub = await one(`
    MATCH (p:Derived:ProcessTrace)
    WHERE NOT EXISTS {
      MATCH (p)-[:HAS_PROCESS_STEP {role: 'process-hub'}]->(hub:Fn {stableId: p.hubStableId})
    }
    RETURN count(p) AS count
  `);
  check('every trace has a step to its own hub', orphanHub.count === 0, orphanHub);

  const duplicateSteps = await one(`
    MATCH ()-[s:HAS_PROCESS_STEP]->()
    WITH s.stepId AS stepId, count(*) AS copies
    WHERE copies > 1
    RETURN count(*) AS duplicated
  `);
  check('step ids are unique', duplicateSteps.duplicated === 0, duplicateSteps);

  const badRoleCounts = await all(`
    MATCH (p:Derived:ProcessTrace)
    OPTIONAL MATCH (p)-[h:HAS_PROCESS_STEP {role: 'process-hub'}]->()
    OPTIONAL MATCH (p)-[jh:HAS_PROCESS_STEP {role: 'jsx-handler'}]->()
    OPTIONAL MATCH (p)-[jp:HAS_PROCESS_STEP {role: 'jsx-property'}]->()
    OPTIONAL MATCH (p)-[dc:HAS_PROCESS_STEP {role: 'direct-callee'}]->()
    WITH p, count(DISTINCT h) AS hubs, count(DISTINCT jh) AS jsxHandlers,
         count(DISTINCT jp) AS jsxProperties, count(DISTINCT dc) AS callees
    WHERE hubs <> 1 OR jsxHandlers <> p.jsxHandlerCount
       OR jsxProperties <> p.jsxPropertyCount OR callees <> p.directCalleeCount
    RETURN count(p) AS count
  `);
  check('trace summary counts equal materialized step counts', badRoleCounts[0].count === 0, badRoleCounts[0]);

  const duplicateCache = await one(`
    MATCH (p:Derived:ProcessTrace)
    RETURN count(DISTINCT p.snapshotId) AS snapshots
  `);
  check('all traces carry one snapshot id', duplicateCache.snapshots === 1, duplicateCache);

  const openChat = await one(`
    MATCH (p:Derived:ProcessTrace {hubStableId: $hubId})
    OPTIONAL MATCH (p)-[h:HAS_PROCESS_STEP {role: 'process-hub'}]->()
    OPTIONAL MATCH (p)-[jh:HAS_PROCESS_STEP {role: 'jsx-handler'}]->()
    OPTIONAL MATCH (p)-[jp:HAS_PROCESS_STEP {role: 'jsx-property'}]->()
    OPTIONAL MATCH (p)-[dc:HAS_PROCESS_STEP {role: 'direct-callee'}]->()
    RETURN p.name AS name, p.jsxHandlerCount AS jsxHandlers, p.jsxPropertyCount AS jsxProperties,
           p.directCalleeCount AS directCallees, count(DISTINCT h) AS hubSteps,
           count(DISTINCT jh) AS jsxHandlerSteps, count(DISTINCT jp) AS jsxPropertySteps,
           count(DISTINCT dc) AS directCalleeSteps
  `, { hubId: OPEN_CHAT_HUB });
  check('openChat trace exists with its JSX initiators', openChat?.name === 'openChat'
    && openChat.jsxHandlers === 39 && openChat.jsxProperties === 44,
  openChat);
  check('openChat step materialization is complete', openChat
    && openChat.hubSteps === 1
    && openChat.jsxHandlerSteps === openChat.jsxHandlers
    && openChat.jsxPropertySteps === openChat.jsxProperties
    && openChat.directCalleeSteps === openChat.directCallees, openChat);

  const openChatDependencies = await all(`
    MATCH (a:Derived:ProcessTrace {hubStableId: $hubId})-[r:DEPENDS_ON]->(b:Derived:ProcessTrace)
    RETURN b.name AS name, b.hubStableId AS hubStableId, r.kind AS kind,
           r.callCount AS calls, r.candidate AS candidate
    ORDER BY name, hubStableId
  `, { hubId: OPEN_CHAT_HUB });
  check('openChat has six direct handler dependencies', openChatDependencies.length === 6,
    openChatDependencies);
  check('openChat processOpenChatOrThread dependency has all three candidate handlers',
    openChatDependencies.filter((row) => row.name === 'processOpenChatOrThread').length === 3,
    openChatDependencies.filter((row) => row.name === 'processOpenChatOrThread'));

  const openChatOverlaps = await one(`
    MATCH (a:Derived:ProcessTrace {hubStableId: $hubId})-[r:OVERLAPS_WITH]-(b:Derived:ProcessTrace)
    RETURN count(r) AS overlaps, max(r.sharedHandlerCount) AS maxShared
  `, { hubId: OPEN_CHAT_HUB });
  check('openChat has structural overlaps', openChatOverlaps.overlaps > 0, openChatOverlaps);

  const core = await all(`
    MATCH (p:JsxPropertyValue) WHERE p.name STARTS WITH 'on'
    MATCH (p)-[:VALUE_FROM]->(v)
    OPTIONAL MATCH (v)-[:RESOLVES_TO]->(t)
    OPTIONAL MATCH (t)-[:VALUE_FROM]->(df:FunctionImplementation)
    OPTIONAL MATCH (t)-[:VALUE_FROM]->(wc:Call)-[:HAS_ARGUMENT]->(wf:FunctionImplementation)
    WITH p, coalesce(CASE WHEN v:FunctionImplementation THEN v END,
                     CASE WHEN t:FunctionImplementation THEN t END, df, wf) AS fn
    RETURN count(DISTINCT p) AS properties, count(DISTINCT CASE WHEN fn IS NOT NULL THEN p END) AS resolved,
           count(DISTINCT fn) AS handlerFunctions
  `);
  check('core JSX→handler fact counts remain intact',
    core[0].properties === 3744 && core[0].resolved === 2181 && core[0].handlerFunctions === 1935,
    core[0]);

  const fieldChecks = await one(`
    MATCH (u:ObjectConstruction {stableId: 'src/global/reducers/users.ts:155:31:158:3'})
    OPTIONAL MATCH (u)-[:CONSTRUCTS_MEMBER]->(um:MemberDeclaration)
    WITH count(DISTINCT um) AS updatedUserFields
    MATCH (r:ObjectConstruction {stableId: 'src/global/reducers/users.ts:23:9:29:3'})
    OPTIONAL MATCH (r)-[:CONSTRUCTS_MEMBER]->(rm:MemberDeclaration)
    WITH updatedUserFields, count(DISTINCT rm) AS replaceUserFields
    MATCH (i:ObjectConstruction {stableId: 'src/global/reducers/users.ts:25:11:28:5'})
    OPTIONAL MATCH (i)-[:CONSTRUCTS_MEMBER]->(im:MemberDeclaration)
    RETURN updatedUserFields, replaceUserFields, count(DISTINCT im) AS innerUsersFields
  `);
  check('state field facts remain corrected (38 / 83 / 9)',
    fieldChecks.updatedUserFields === 38 && fieldChecks.replaceUserFields === 83
      && fieldChecks.innerUsersFields === 9, fieldChecks);

  const report = { ok: failures.length === 0, checks: checks.length, failures, results: checks };
  if (process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    for (const row of checks) console.log(`${row.ok ? 'OK  ' : 'FAIL'} ${row.name}`);
    console.log(`\n${failures.length ? 'FAILED' : 'PASSED'}: ${checks.length} checks`);
  }
  process.exitCode = failures.length ? 1 : 0;
} finally {
  await session.close();
  await driver.close();
}
