#!/usr/bin/env node
/** Structural checks for a graphKoda.thinSlice.v0 artifact. */
import fs from 'node:fs';

const file = process.argv[2];
if (!file) {
  console.error('Usage: node dev/swiftPilot/validateThinSlice.mjs <slice.json>');
  process.exit(2);
}
const slice = JSON.parse(fs.readFileSync(file, 'utf8'));
const fail = message => { throw new Error(message); };
const assert = (condition, message) => { if (!condition) fail(message); };

assert(slice.schema === 'graphKoda.thinSlice.v0', `unexpected schema: ${slice.schema}`);
assert(Array.isArray(slice.nodes) && slice.nodes.length > 0, 'nodes must be a non-empty array');
assert(Array.isArray(slice.relationships) && slice.relationships.length > 0, 'relationships must be a non-empty array');

const nodes = new Map();
for (const node of slice.nodes) {
  assert(typeof node.id === 'string' && node.id.length > 0, 'node without id');
  assert(!nodes.has(node.id), `duplicate node id: ${node.id}`);
  assert(Array.isArray(node.labels) && node.labels.length > 0, `node without labels: ${node.id}`);
  assert(new Set(node.labels).size === node.labels.length, `duplicate labels: ${node.id}`);
  assert(typeof node.props?.thinKind === 'string', `node without thinKind: ${node.id}`);
  assert(node.props.provenance_id === slice.provenance.id, `node provenance mismatch: ${node.id}`);
  nodes.set(node.id, node);
}

const relationships = new Map();
const byType = {};
const incoming = new Map();
const outgoing = new Map();
for (const edge of slice.relationships) {
  assert(typeof edge.signature === 'string' && edge.signature.length > 0, 'relationship without signature');
  assert(!relationships.has(edge.signature), `duplicate relationship signature: ${edge.signature}`);
  assert(nodes.has(edge.from), `relationship source missing: ${edge.signature}`);
  assert(nodes.has(edge.to), `relationship target missing: ${edge.signature}`);
  assert(edge.props?.provenance_id === slice.provenance.id, `relationship provenance mismatch: ${edge.signature}`);
  relationships.set(edge.signature, edge);
  byType[edge.type] = (byType[edge.type] ?? 0) + 1;
  if (!incoming.has(edge.to)) incoming.set(edge.to, []);
  if (!outgoing.has(edge.from)) outgoing.set(edge.from, []);
  incoming.get(edge.to).push(edge);
  outgoing.get(edge.from).push(edge);
}

const kinds = {};
for (const node of nodes.values()) {
  const kind = node.props.thinKind;
  kinds[kind] = (kinds[kind] ?? 0) + 1;
  const inEdges = incoming.get(node.id) ?? [];
  const outEdges = outgoing.get(node.id) ?? [];
  if (kind === 'Parameter') {
    assert(inEdges.filter(edge => edge.type === 'HAS_PARAMETER').length === 1, `parameter must have one HAS_PARAMETER: ${node.id}`);
    assert(outEdges.length === 0, `parameter must not have outgoing relationships: ${node.id}`);
  } else if (kind === 'Call' || kind === 'Branch' || kind === 'Loop') {
    assert(inEdges.length === 0, `${kind} must not have incoming relationships: ${node.id}`);
    assert(outEdges.filter(edge => edge.type === 'ENCLOSED_BY').length === 1, `${kind} must be enclosed by one Fn: ${node.id}`);
    assert(nodes.get(outEdges.find(edge => edge.type === 'ENCLOSED_BY').to)?.props.thinKind === 'Function', `enclosing node is not Fn: ${node.id}`);
    for (const edge of outEdges) {
      assert(edge.type === 'ENCLOSED_BY' || (kind === 'Call' && edge.type === 'CALLS'), `unexpected outgoing edge ${edge.type} on ${node.id}`);
    }
  } else if (kind === 'Function') {
    for (const edge of outEdges) assert(edge.type === 'HAS_PARAMETER', `unexpected outgoing edge ${edge.type} on Function ${node.id}`);
  } else {
    fail(`unknown thinKind: ${kind}`);
  }
  if (kind === 'Call') {
    const props = node.props;
    assert(['resolved', 'ambiguous', 'unresolved'].includes(props.resolutionStatus), `invalid call resolution status: ${node.id}`);
    const calls = (outEdges ?? []).filter(edge => edge.type === 'CALLS');
    if (props.resolutionStatus === 'resolved') {
      assert(typeof props.targetStableId === 'string', `resolved call has no Fn target id: ${node.id}`);
      if (props.targetInSlice) {
        assert(nodes.has(props.targetStableId), `resolved in-slice call target node missing: ${node.id}`);
        assert(nodes.get(props.targetStableId).props.thinKind === 'Function', `resolved call target is not Fn: ${node.id}`);
        assert(calls.length === 1 && calls[0].to === props.targetStableId, `CALLS edge missing: ${node.id}`);
      } else {
        assert(calls.length === 0, `CALLS edge emitted for target outside slice: ${node.id}`);
      }
    } else {
      assert(calls.length === 0, `non-resolved call has CALLS edge: ${node.id}`);
    }
  }
}

assert(JSON.stringify(Object.fromEntries(Object.entries(kinds).sort())) === JSON.stringify(Object.fromEntries(Object.entries(slice.stats.nodesByKind).sort())), 'nodesByKind stats mismatch');
assert(JSON.stringify(Object.fromEntries(Object.entries(byType).sort())) === JSON.stringify(Object.fromEntries(Object.entries(slice.stats.relationshipsByType).sort())), 'relationshipsByType stats mismatch');
assert(slice.stats.functions.length === kinds.Function, 'function summary count mismatch');
for (const summary of slice.stats.functions) {
  assert(nodes.get(summary.id)?.props.thinKind === 'Function', `function summary references non-Fn: ${summary.id}`);
  const own = slice.nodes.filter(node => node.props.thinKind === 'Call' && (outgoing.get(node.id) ?? []).some(edge => edge.type === 'ENCLOSED_BY' && edge.to === summary.id));
  assert(summary.calls === own.length, `call count mismatch for ${summary.name}`);
  assert(summary.resolvedCalls === own.filter(node => node.props.resolutionStatus === 'resolved').length, `resolved call count mismatch for ${summary.name}`);
}
assert(nodes.get(slice.entry.id)?.props.thinKind === 'Function', 'entry node is not a Function');

console.log(JSON.stringify({
  ok: true, file, nodes: nodes.size, relationships: relationships.size,
  kinds, byType, functions: slice.stats.functions.length,
}, null, 2));
