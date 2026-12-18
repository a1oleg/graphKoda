import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EXTRACTOR_INTEGRITY_RULES,
  EXTRACTOR_INTEGRITY_UNIMPLEMENTED,
  getExtractorIntegrityRules,
} from './extractorIntegrity.js';

test('extractor integrity catalog is graph-only and exposes executable Cypher', () => {
  const catalog = getExtractorIntegrityRules();
  assert.equal(catalog.ok, true);
  assert.match(catalog.scope, /No diagram/);
  assert.ok(catalog.rules.length >= 7);
  for (const rule of catalog.rules) {
    assert(rule.title && rule.description && rule.cypher);
    assert.equal(rule.kind, undefined);
    assert.equal(rule.contract, EXTRACTOR_INTEGRITY_RULES.find(item => item.id === rule.id).contract);
    assert.match(rule.cypher, /RETURN/);
    assert.doesNotMatch(rule.cypher, /drawio|Diagram|onSubmit/i);
  }
  assert.equal(catalog.rules.length, EXTRACTOR_INTEGRITY_RULES.length);
  assert.equal(catalog.graph.nodes.filter(node => node.type === 'Rule').length, EXTRACTOR_INTEGRITY_RULES.length);
  assert.equal(catalog.graph.edges.filter(edge => edge.type === 'CHECKS_OBLIGATION').length, EXTRACTOR_INTEGRITY_RULES.length);
  assert.ok(catalog.graph.nodes.some(node => node.type === 'Obligation' && node.id === 'OWN-001'));
  const primitiveRule = catalog.rules.find(rule => rule.id === 'primitive-contract');
  assert.match(primitiveRule.cypher, /n\.primitive_kind/);
  assert.match(primitiveRule.cypher, /n\.runtime_event_kind/);
  assert.doesNotMatch(primitiveRule.cypher, /n\.primitiveKind|n\.runtimeEventKind/);
  const assignmentRule = catalog.rules.find(rule => rule.id === 'assignment-flow-contract');
  assert.match(assignmentRule.cypher, /n\.primitive_kind = 'assign'/);
  assert.match(assignmentRule.cypher, /n\.producer_start_stable_id/);
  assert.match(assignmentRule.cypher, /n\.container_stable_id/);
  assert.doesNotMatch(assignmentRule.cypher, /WRITES_VALUE|TARGETS_VALUE/);
  assert.deepEqual(catalog.rules.map(rule => rule.id).sort(), [
    'argument-edge-metadata-missing',
    'assignment-flow-contract',
    'execution-occurrence-owner-ambiguous',
    'execution-occurrence-owner-missing',
    'flowblock-contract',
    'flowblock-parent-reference-missing',
    'function-owner-missing',
    'method-proxy-contract',
    'primitive-contract',
    'provenance-extractor-checkout-changed',
    'provenance-link-missing',
    'receiver-occurrence-contract',
    'runtime-syntax-kind-missing',
    'semantic-self-edge',
  ]);
});

test('unimplemented step-integrity contract levels stay explicitly unknown', () => {
  const catalog = getExtractorIntegrityRules();
  assert.equal(catalog.stepIntegrityContract.version, 2);
  assert.ok(EXTRACTOR_INTEGRITY_UNIMPLEMENTED.length > 0);
  assert.ok(EXTRACTOR_INTEGRITY_UNIMPLEMENTED.every(rule => rule.status === 'unknown'));
  assert.ok(EXTRACTOR_INTEGRITY_UNIMPLEMENTED.some(rule => rule.id === 'COV-001'));
  assert.match(catalog.limitations.join(' '), /unknown/i);
});
