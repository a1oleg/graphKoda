import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

process.env.graphKoda_SOURCE_ROOT = process.cwd();
const { extractFunctionFlowGraphs, payloadForTransport } = await import('../graph/static-extract/ts/fromASTtoPreGraphFlow.ts');
const { assertCanonicalPayload, canonicalEntity, canonicalRelationship } = await import('../graph/static-extract/ts/functionFlowGraph.canonicalModel.ts');
const { materializeMosaicVertices } = await import('./mosaicVerticesV2.mjs');

const program = ts.createProgram([path.resolve('examples/fisher-yates/src/shuffle.ts')], {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  types: [],
  strict: true,
});
const payload = payloadForTransport(extractFunctionFlowGraphs(program));

const entityKinds = ['functions', 'nodes', 'resources', 'semanticEntities'];
const relationshipKinds = ['edges', 'resourceEdges', 'resourceLinks', 'semanticRelationships'];

test('thin Fisher transport exposes only canonical entities and relationships', () => {
  for (const kind of entityKinds) {
    for (const row of payload[kind] || []) {
      assert.deepEqual(Object.keys(row).sort(), ['labels', 'props', 'stableId'], `${kind}:${row.stableId}`);
      assert.ok(row.labels.length, `${kind}:${row.stableId} labels`);
      assert.equal(row.props.stableId, undefined, `${kind}:${row.stableId} must not duplicate identity in props`);
    }
  }
  for (const kind of relationshipKinds) {
    for (const row of payload[kind] || []) {
      assert.deepEqual(Object.keys(row).sort(), ['fromId', 'props', 'toId', 'type'], kind);
    }
  }
});

test('runtime model code rejects a second flat or aliased field shape', () => {
  assert.throws(() => canonicalEntity({
    stableId: 'x', labels: ['Value'], props: {}, actionTextRaw: 'x',
  }), /must have exactly/);
  assert.throws(() => canonicalEntity({
    stableId: 'x', labels: ['Value'], props: { stableId: 'x' },
  }), /duplicate\/aliased field stableId/);
  assert.throws(() => canonicalEntity({
    stableId: 'x', labels: ['Value'], props: { valueOperationSyntax: 'x' },
  }), /duplicate\/aliased field valueOperationSyntax/);
  assert.throws(() => canonicalRelationship({
    fromId: 'a', toId: 'b', type: 'VALUE_FROM', props: {}, sourceRenderPartStableId: 'x',
  }), /must have exactly/);
  assert.equal(assertCanonicalPayload(payload), payload);
});

test('the initial alphabet literal is stored once per semantic role, without transport aliases', () => {
  const alphabet = payload.nodes.find(node =>
    node.stableId === 'examples/fisher-yates/src/shuffle.ts:10:8:10:16');
  assert.ok(alphabet);
  assert.equal(alphabet.props.action_text_raw,
    "alphabet = ['А', 'Б', 'В', 'Г', 'Д', 'Е', 'Ё', 'Ж']");
  assert.equal(alphabet.props.operation_value_text,
    "['А', 'Б', 'В', 'Г', 'Д', 'Е', 'Ё', 'Ж']");
  assert.equal(alphabet.props.value_operation_syntax, undefined);
  assert.equal(alphabet.props.valueAccessesJson, undefined);
  assert.equal(alphabet.props.renderPartsJson, undefined);
  assert.equal(alphabet.actionTextRaw, undefined);
  assert.equal(alphabet.operationValueText, undefined);
});

test('runtime occurrences retain the compiler syntaxKind', () => {
  const merged = new Map();
  for (const row of [...payload.nodes, ...payload.semanticEntities]) {
    const previous = merged.get(row.stableId);
    merged.set(row.stableId, {
      labels: [...new Set([...(previous?.labels || []), ...row.labels])],
      props: { ...(previous?.props || {}), ...row.props },
    });
  }
  const runtime = [...merged.values()].filter(node => node.labels.includes('ExecutionOccurrence')
    && typeof node.props.syntax === 'string' && node.props.syntax.trim());
  assert.ok(runtime.length > 0, 'Fisher extraction must contain runtime occurrences with syntax text');
  for (const node of runtime) {
    assert.equal(typeof node.props.syntaxKind, 'string', `runtime occurrence lost syntaxKind: ${node.props.syntax}`);
    assert.ok(node.props.syntaxKind.trim(), `runtime occurrence has empty syntaxKind: ${node.props.syntax}`);
  }
});

test('thin mosaic materialization keeps the same canonical shape and moves rendering out of node props', () => {
  const graph = materializeMosaicVertices(structuredClone(payload));
  for (const kind of entityKinds) {
    for (const row of graph[kind] || []) {
      assert.deepEqual(Object.keys(row).sort(), ['labels', 'props', 'stableId'], `${kind}:${row.stableId}`);
      assert.equal(row.props.stableId, undefined, `${kind}:${row.stableId} must not duplicate identity in props`);
    }
  }
  const alphabet = graph.nodes.find(node =>
    node.stableId === 'examples/fisher-yates/src/shuffle.ts:10:8:10:16');
  assert.ok(alphabet);
  assert.equal(alphabet.props.render_parts_json, undefined);
  assert.ok(graph.semanticEntities.some(entity =>
    entity.props.tile_text === "['А', 'Б', 'В', 'Г', 'Д', 'Е', 'Ё', 'Ж']"));
});
