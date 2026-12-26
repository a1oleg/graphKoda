import assert from 'node:assert/strict';
import test from 'node:test';
import neo4j from 'neo4j-driver';
import { config as loadEnv } from 'dotenv';

import {
  __resetPatternExtractionStateForTests,
  getPatternExtractionLibrary,
  getPatternExtractionPlan,
  getPatternExtractionStatus,
  listPatternInstances,
  validatePatternExtractionRequest,
} from './patternExtraction.js';
import { buildApiRouteCatalog, buildOpenApiDocument } from './apiContract.js';

loadEnv({ path: 'graph/.env', quiet: true });
const hasNeo4jCredentials = Boolean(process.env.NEO4J_URI && process.env.NEO4J_PASSWORD);
const driver = hasNeo4jCredentials
  ? neo4j.driver(
    process.env.NEO4J_URI,
    neo4j.auth.basic(process.env.NEO4J_USER || process.env.NEO4J_USERNAME, process.env.NEO4J_PASSWORD),
    { notificationsMinSeverity: 'OFF' },
  )
  : null;
test.after(async () => { await driver?.close(); });

test('pattern extraction request validates and defaults to both syntax graphs', () => {
  assert.deepEqual(validatePatternExtractionRequest({}), { target: 'all' });
  assert.deepEqual(validatePatternExtractionRequest(null), { target: 'all' });
  assert.deepEqual(validatePatternExtractionRequest({ target: 'web-ts' }), { target: 'web-ts' });
  assert.deepEqual(validatePatternExtractionRequest({ target: 'macos-swift' }), { target: 'macos-swift' });
  assert.throws(() => validatePatternExtractionRequest({ target: 'swift' }), /target must be one of/);
  assert.throws(() => validatePatternExtractionRequest({ unknown: true }), /unsupported pattern extraction option/);
});

test('extractor 1.5 plan describes deterministic post-graph recognition and graph persistence', () => {
  const plan = getPatternExtractionPlan();
  assert.equal(plan.ok, true);
  assert.equal(plan.extractor.version, '1.5.0');
  assert.equal(plan.extractor.stage, 'after-syntax-graph');
  assert.equal(plan.extractor.deterministic, true);
  assert.equal(plan.extractor.llmUsed, false);
  assert.match(plan.script, /pattern-extract[\\/]extract\.py$/);
  assert.equal(plan.persistence.kind, 'neo4j-cypher-composite');
  assert.equal(plan.persistence.ruleFormat, 'cypher-template');
  assert.equal(plan.persistence.duckdbUsed, false);
  assert.equal(plan.persistence.atomicPrimitiveInstances, false);
  assert.equal(plan.persistence.sourceOfCandidateFacts, 'neo4j-existing-primitives');
  assert.equal(plan.persistence.resultFiles, false);
  assert.ok(plan.persistence.graphNodeLabels.includes('PatternInstance'));
  assert.ok(plan.persistence.graphNodeLabels.includes('AlgorithmInstance'));
  assert.ok(plan.persistence.graphRelationships.includes('EVIDENCE'));
  assert.equal(plan.library.id, 'graphKoda.pattern-library');
  assert.equal(plan.library.version, '4.0.0');
  assert.equal(plan.library.ruleCount, 7);
  assert.equal(plan.library.categoryCounts.algorithm, 5);
  assert.equal(plan.library.categoryCounts['design-pattern'], 2);
  assert.ok(plan.library.templates.includes('role_cooccurrence'));
  assert.ok(plan.library.templates.includes('receiver_write_cooccurrence'));
  assert.ok(plan.library.templates.includes('nested_object_spread'));
  assert.ok(plan.library.topologies.includes('same_scope'));
  assert.ok(plan.library.topologies.includes('same_receiver_root'));
  assert.ok(plan.library.topologies.includes('same_receiver_exact'));
  assert.deepEqual(Object.keys(plan.targets).sort(), ['macos-swift', 'web-ts']);
  assert.equal(plan.targets['web-ts'].language, 'typescript');
  assert.equal(plan.targets['web-ts'].graphDatabase, 'neo4j');
  assert.equal(plan.targets['macos-swift'].graphDatabase, 'telegram-macos');
  assert.equal(plan.endpoints.instances, '/api/pattern-extraction/instances');
  assert.equal(plan.running, false);
});

test('pattern library contains parameterized composite Cypher templates, not atomic primitives', () => {
  const library = getPatternExtractionLibrary();
  assert.equal(library.ok, true);
  assert.equal(library.schema, 'graphKoda.patternLibrary.v3');
  assert.equal(library.version, '4.0.0');
  assert.equal(library.duckdbUsed, false);
  assert.equal(library.persistence, 'neo4j-cypher-only');
  assert.equal(library.rules.length, 7);
  assert.deepEqual(Object.keys(library.templates).sort(), ['nested_object_spread', 'receiver_write_cooccurrence', 'role_cooccurrence']);
  for (const [name, file] of Object.entries(library.templates)) assert.match(file, new RegExp(`^templates/${name}\\.cypher$`));
  assert.ok(library.primitiveRoles.map && library.primitiveRoles.lookup);
  for (const topology of ['same_scope', 'same_receiver_root', 'same_receiver_exact']) assert.ok(library.topologies[topology]);
  for (const rule of library.rules) {
    assert.ok(rule.id);
    assert.ok(['algorithm', 'design-pattern'].includes(rule.category));
    assert.ok(rule.description.length > 20);
    assert.equal(rule.detector, 'neo4j_cypher_subgraph');
    assert.ok(Object.hasOwn(library.templates, rule.template));
    if (rule.template === 'role_cooccurrence') {
      assert.ok(Array.isArray(rule.roles) && rule.roles.length >= 2);
      assert.ok(library.topologies[rule.topology]);
    }
    assert.ok(Array.isArray(rule.components) && rule.components.length > 0);
    assert.ok(Array.isArray(rule.appliesTo) && rule.appliesTo.length > 0);
    assert.equal(rule.id.startsWith('algorithm.collection.'), false);
    assert.equal(Object.hasOwn(rule, 'instances'), false);
    assert.equal(Object.hasOwn(rule, 'expectedStableIds'), false);
  }
  const ids = new Set(library.rules.map(rule => rule.id));
  for (const id of [
    'algorithm.set.reconcile', 'algorithm.pipeline.filter_map', 'algorithm.pipeline.filter_fold',
    'algorithm.pipeline.map_fold', 'algorithm.pipeline.sort_unique',
    'pattern.unit_of_work.transactional_write', 'pattern.immutable_nested_update',
  ]) assert.ok(ids.has(id), id);
  assert.equal(ids.has('pattern.observer.subscription'), false);
  const setRule = library.rules.find(rule => rule.id === 'algorithm.set.reconcile');
  assert.equal(setRule.template, 'role_cooccurrence');
  assert.equal(setRule.topology, 'same_receiver_root');
  assert.deepEqual(setRule.roles, ['membership', 'addition', 'removal']);
});

test('pattern extraction OpenAPI operations are documented and in the graph area', () => {
  const document = buildOpenApiDocument();
  const expected = [
    ['get', '/api/pattern-extraction/plan'],
    ['get', '/api/pattern-extraction/status'],
    ['get', '/api/pattern-extraction/library'],
    ['get', '/api/pattern-extraction/instances'],
    ['post', '/api/actions/pattern-extraction/run'],
    ['post', '/api/actions/pattern-extraction/stop'],
  ];
  for (const [method, pathname] of expected) {
    const operation = document.paths[pathname]?.[method];
    assert.ok(operation, `${method.toUpperCase()} ${pathname} missing from OpenAPI`);
    assert.match(operation.description, /LLM|llm|pattern/i);
    const route = buildApiRouteCatalog().find(item => item.method === method.toUpperCase() && item.path === pathname);
    assert.ok(route, `${method} ${pathname} missing from gateway catalog`);
    assert.equal(route.area, 'graph');
    assert.equal(route.tag, 'Graph · Pattern Extraction');
  }
  const run = document.paths['/api/actions/pattern-extraction/run'].post;
  assert.equal(run.requestBody.content['application/json'].schema.$ref, '#/components/schemas/PatternExtractionRunRequest');
  assert.equal(document.components.schemas.PatternExtractionRunRequest.properties.target.default, 'all');
  assert.deepEqual(document.components.schemas.PatternExtractionRunRequest.properties.target.enum, ['all', 'web-ts', 'macos-swift']);
  assert.ok(run.responses[409]);
  assert.match(run.description, /no LLM/);
  assert.match(run.description, /Neo4j/);
  assert.match(run.description, /No DuckDB/);
  assert.match(run.description, /atomic system\/library-call instances/);
  const status = document.paths['/api/pattern-extraction/status'].get;
  assert.match(status.description, /PatternExtractionRun/);
  assert.match(status.description, /no JSONL or summary files/);
  assert.ok(status.parameters.some(parameter => parameter.name === 'tailLog' && parameter.in === 'query'));
  const instances = document.paths['/api/pattern-extraction/instances'].get;
  assert.ok(instances.parameters.some(parameter => parameter.name === 'target' && parameter.required === true));
  assert.ok(instances.parameters.some(parameter => parameter.name === 'fnStableId'));
  assert.match(instances.description, /EVIDENCE relationships/);
  assert.match(document.paths['/api/pattern-extraction/plan'].get.description, /DuckDB is not used/);
});

test('pattern instances and summaries are stored in the Neo4j result graph', { skip: !driver && 'Neo4j credentials are unavailable' }, async t => {
  const status = await getPatternExtractionStatus(driver);
  if (!status.outputs['web-ts'].run || !status.outputs['macos-swift'].run) return t.skip('graph pattern results are not materialized yet');
  assert.equal(status.ok, true);
  assert.equal(status.extractorVersion, '1.5.0');
  assert.equal(status.running, false);
  for (const target of ['web-ts', 'macos-swift']) {
    assert.equal(status.outputs[target].graphDatabase, target === 'web-ts' ? 'neo4j' : 'telegram-macos');
    const run = status.outputs[target].run;
    assert.equal(run.status, 'completed');
    assert.equal(run.extractorVersion, '1.5.0');
    assert.equal(run.libraryVersion, '4.0.0');
    assert.equal(run.instances, target === 'web-ts' ? 154 : 1283);
    assert.equal(run.counts.patternInstances, run.instances);
    assert.equal(run.counts.functionsMatched, target === 'web-ts' ? 154 : 1154);
    assert.equal(run.counts.rulesEvaluated, target === 'web-ts' ? 7 : 6);
    assert.ok(run.counts.byPattern['algorithm.pipeline.filter_map'] > 0);
    assert.equal(Object.hasOwn(run.counts.byPattern, 'algorithm.collection.map'), false);
  }
  assert.ok(status.outputs['web-ts'].run.counts.byPattern['pattern.immutable_nested_update'] > 0);
  assert.ok(status.outputs['macos-swift'].run.counts.byPattern['pattern.unit_of_work.transactional_write'] > 0);
  assert.ok(status.outputs['macos-swift'].run.counts.byPattern['algorithm.set.reconcile'] > 0);
  assert.equal(status.outputs['web-ts'].run.counts.byPattern['algorithm.set.reconcile'], undefined);

  const session = driver.session({ database: 'neo4j' });
  try {
    const counts = (await session.run(`
      MATCH (i:PatternInstance {target:'web-ts'})
      WITH count(i) AS instances
      MATCH (r:PatternRule {target:'web-ts'})
      WITH instances, count(r) AS rules
      MATCH (run:PatternExtractionRun {target:'web-ts'})-[:PRODUCED]->(:PatternInstance)
      WITH instances, rules, count(run) AS produced
      MATCH (:PatternInstance {target:'web-ts'})-[e:EVIDENCE]->()
      RETURN instances, rules, produced, count(e) AS evidence
    `)).records[0];
    assert.equal(counts.get('instances').toNumber(), 154);
    assert.equal(counts.get('rules').toNumber(), 7);
    assert.equal(counts.get('produced').toNumber(), 154);
    assert.equal(counts.get('evidence').toNumber(), 259);
  } finally { await session.close(); }
});

test('bounded graph reads return typed roles and evidence for both targets', { skip: !driver && 'Neo4j credentials are unavailable' }, async t => {
  const web = await listPatternInstances(driver, { target: 'web-ts', patternId: 'algorithm.pipeline.filter_map', limit: 4 });
  if (web.total === 0) return t.skip('graph pattern results are not materialized yet');
  assert.equal(web.ok, true);
  assert.ok(web.count > 0);
  for (const item of web.items) {
    assert.equal(item.patternId, 'algorithm.pipeline.filter_map');
    assert.equal(item.target, 'web-ts');
    assert.ok(item.ruleId);
    assert.ok(item.scope.fnStableId);
    assert.ok(item.evidenceIds.length >= 2);
    assert.ok(item.roles.filterCallIds.length >= 1);
    assert.ok(item.roles.mapCallIds.length >= 1);
    assert.ok(item.evidence.some(evidence => evidence.kind === 'Call' && evidence.syntax));
    assert.equal(item.derivation.detector, 'neo4j_cypher_subgraph');
  }
  const strict = await listPatternInstances(driver, { target: 'macos-swift', patternId: 'algorithm.set.reconcile', limit: 3 });
  assert.ok(strict.count > 0);
  for (const item of strict.items) {
    assert.ok(item.roles.membershipCallIds.length >= 1);
    assert.ok(item.roles.additionCallIds.length >= 1);
    assert.ok(item.roles.removalCallIds.length >= 1);
    assert.ok(item.evidenceIds.length >= 3);
    assert.equal(item.derivation.detector, 'neo4j_cypher_subgraph');
  }
  const macos = await listPatternInstances(driver, { target: 'macos-swift', patternId: 'pattern.unit_of_work.transactional_write', limit: 5 });
  assert.equal(macos.ok, true);
  assert.ok(macos.count > 0);
  for (const item of macos.items) {
    assert.equal(item.patternId, 'pattern.unit_of_work.transactional_write');
    assert.ok(item.roles.writesCallIds.length >= 2);
    assert.ok(item.evidenceIds.length >= 2);
    assert.equal(item.derivation.detector, 'neo4j_cypher_subgraph');
    assert.equal(item.derivation.evidenceCount, item.evidence.length);
  }
  const design = await listPatternInstances(driver, { target: 'web-ts', category: 'design-pattern', limit: 3 });
  assert.ok(design.count > 0);
  assert.ok(design.items.every(item => item.category === 'design-pattern'));
  await assert.rejects(() => listPatternInstances(driver, { target: 'web-ts', limit: 0 }), /limit must be an integer/);
  await assert.rejects(() => listPatternInstances(driver, { target: 'web-ts', offset: -1 }), /offset must be a nonnegative integer/);
  await assert.rejects(() => listPatternInstances(driver, { target: 'swift' }), /target must be web-ts or macos-swift/);
  assert.deepEqual(__resetPatternExtractionStateForTests(), undefined);
});
