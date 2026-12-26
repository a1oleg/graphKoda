#!/usr/bin/env node
// Read-only integrity checks for diagram-block/v1.

import fs from 'node:fs';
import neo4j from 'neo4j-driver';

const env = Object.fromEntries(
  fs.readFileSync('graph/.env', 'utf8')
    .split(/\r?\n/)
    .filter((line) => /^\s*[^#][^=]*=/.test(line))
    .map((line) => {
      const index = line.indexOf('=');
      return [line.slice(0, index).trim(), line.slice(index + 1).trim().replace(/^['"]|['"]$/g, '')];
    }),
);
const driver = neo4j.driver(env.NEO4J_URI, neo4j.auth.basic(env.NEO4J_USERNAME, env.NEO4J_PASSWORD), { connectionTimeout: 30_000 });
const session = driver.session({ database: env.NEO4J_DATABASE });
const plain = (value) => {
  if (neo4j.isInt(value)) return value.toNumber();
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]));
  }
  return value;
};
const one = async (query) => {
  const result = await session.run(query, {}, { timeout: 120_000 });
  return result.records.length ? plain(result.records[0].toObject()) : null;
};
const checks = [];
const failures = [];
const check = (name, ok, detail) => {
  checks.push({ name, ok: Boolean(ok), detail });
  if (!ok) failures.push({ name, detail });
};
const HUB = 'src/global/actions/api/chats.ts:228:29:281:1';

try {
  const state = await one(`
    MATCH (s:Derived:DiagramBlockState)
    RETURN s.snapshotId AS snapshotId, s.ruleSetVersion AS ruleSetVersion,
           s.blockCount AS blocks, s.processBlockCount AS processBlocks,
           s.functionBlockCount AS functionBlocks, s.architectureBlockCount AS architectureBlocks,
           s.sharedBlockCount AS sharedBlocks, s.largeFunctionBlockCount AS largeFunctions,
           s.membershipCount AS memberships, s.signature AS signature,
           s.largeFunctionMinLines AS threshold
  `);
  check('block state exists', Boolean(state), state);

  const actual = await one(`
    MATCH (b:Derived:DiagramBlock)
    WITH count(b) AS blocks,
         count(CASE WHEN b.kind='process' THEN 1 END) AS processBlocks,
         count(CASE WHEN b.kind='function' THEN 1 END) AS functionBlocks,
         count(CASE WHEN b.kind='architecture' THEN 1 END) AS architectureBlocks,
         count(CASE WHEN b.shared THEN 1 END) AS sharedBlocks,
         count(CASE WHEN b.kind='function' AND b.isLargeFunction THEN 1 END) AS largeFunctions
    MATCH ()-[m:PARTICIPATES_IN]->()
    RETURN blocks,processBlocks,functionBlocks,architectureBlocks,sharedBlocks,largeFunctions,
           count(m) AS memberships
  `);
  for (const key of ['blocks', 'processBlocks', 'functionBlocks', 'architectureBlocks', 'sharedBlocks', 'largeFunctions', 'memberships']) {
    check(`actual ${key} equals state`, actual[key] === state[key], { state: state[key], actual: actual[key] });
  }

  check('exactly one block snapshots context', state.snapshotId === (await one(`MATCH (s:Derived:ProcessContextState) RETURN s.snapshotId AS id`)).id, { blockSnapshot: state.snapshotId });
  check('block ids are unique', (await one(`MATCH (b:Derived:DiagramBlock) WITH b.id AS id,count(*) AS c WHERE c>1 RETURN count(*) AS duplicated`)).duplicated === 0);
  check('every ProcessTrace has one process block', (await one(`
    MATCH (p:Derived:ProcessTrace)
    WITH p, COUNT { MATCH (p)<-[:REPRESENTS]-(:Derived:DiagramBlock {kind:'process'}) } AS owners
    WHERE owners <> 1 RETURN count(p) AS bad
  `)).bad === 0);
  check('every process block has a hub step membership', (await one(`
    MATCH (b:Derived:DiagramBlock {kind:'process'})
    WHERE NOT EXISTS {
      MATCH (b)-[membership:PARTICIPATES_IN]->(:Derived:ProcessTrace)
      WHERE 'process-hub' IN membership.roles
    }
    RETURN count(b) AS bad
  `)).bad === 0);
  check('shared flags match distinct process participation counts', (await one(`
    MATCH (b:Derived:DiagramBlock)
    OPTIONAL MATCH (b)-[:PARTICIPATES_IN]->(p:Derived:ProcessTrace)
    WITH b, count(DISTINCT p) AS participants
    WHERE b.processCount <> participants OR b.shared <> (participants > 1)
    RETURN count(b) AS bad
  `)).bad === 0);
  check('every function block represents an Fn', (await one(`
    MATCH (b:Derived:DiagramBlock {kind:'function'})
    WHERE NOT EXISTS { MATCH (b)-[:REPRESENTS]->(:Fn) }
    RETURN count(b) AS bad
  `)).bad === 0);
  check('architecture hierarchy has one root and no disconnected block', (await one(`
    MATCH (b:Derived:DiagramBlock {kind:'architecture'})
    OPTIONAL MATCH (b)<-[:HAS_PART]-(parent:DiagramBlock)
    WITH b, count(parent) AS parents
    WHERE parents > 1 RETURN count(b) AS bad
  `)).bad === 0);
  check('architecture tree has one root', (await one(`
    MATCH (b:Derived:DiagramBlock {kind:'architecture'})
    WHERE NOT EXISTS { MATCH (b)<-[:HAS_PART]-(:DiagramBlock) }
    RETURN count(b) AS roots
  `)).roots === 1);
  check('every non-root architecture block has a parent', (await one(`
    MATCH (b:Derived:DiagramBlock {kind:'architecture'})
    WHERE NOT b.id ENDS WITH ':architecture:src'
       AND NOT EXISTS { MATCH (b)<-[:HAS_PART]-(:DiagramBlock) }
    RETURN count(b) AS bad
  `)).bad === 0);
  check('all block relationships carry block snapshot', (await one(`
    MATCH (:Derived:DiagramBlock)-[r]->()
    WHERE r.snapshotId <> $snapshot AND type(r) IN ['PARTICIPATES_IN','HAS_PART','CONTAINS_BLOCK']
    RETURN count(r) AS bad
  `.replace('$snapshot', `'${state.snapshotId}'`))).bad === 0);

  const openChat = await one(`
    MATCH (b:Derived:DiagramBlock {id:'diagram-block/v1:process:${HUB}'})
    OPTIONAL MATCH (b)-[:REPRESENTS]->(p:ProcessTrace)
    OPTIONAL MATCH (b)-[m:PARTICIPATES_IN]->(p) WHERE 'process-hub' IN m.roles
    RETURN b.kind AS kind, b.name AS name, b.label AS label, b.processCount AS processCount,
           b.shared AS shared, b.axisEligible AS axisEligible, p.name AS traceName,
           count(m) AS hubMemberships
  `);
  check('openChat is a materialized process block', openChat?.kind === 'process' && openChat?.name === 'openChat'
    && openChat?.traceName === 'openChat' && openChat?.axisEligible === true
    && openChat?.shared === (openChat?.processCount > 1) && openChat?.hubMemberships === 1, openChat);

  const large = await one(`
    MATCH (b:Derived:DiagramBlock {kind:'function'})
    WHERE b.isLargeFunction
    RETURN count(b) AS count, max(b.lineSpan) AS maxSpan, min(b.lineSpan) AS minSpan
  `);
  check('large functions satisfy the configured line threshold', large.count === actual.largeFunctions
    && large.minSpan >= state.threshold, large);

  const report = { ok: failures.length === 0, checks: checks.length, failures, results: checks };
  if (process.argv.includes('--json')) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else {
    for (const row of checks) console.log(`${row.ok ? 'OK  ' : 'FAIL'} ${row.name}`);
    console.log(`\n${failures.length ? 'FAILED' : 'PASSED'}: ${checks.length} checks`);
  }
  process.exitCode = failures.length ? 1 : 0;
} finally {
  await session.close();
  await driver.close();
}
