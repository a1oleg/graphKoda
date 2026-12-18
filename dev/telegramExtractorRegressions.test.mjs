import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

const sourceRoot = path.resolve(process.env.TELEGRAM_SOURCE_ROOT || 'C:/GitHub/telegram-tt');
const sourceFile = path.join(sourceRoot, 'src/components/left/search/LeftSearchResultTopic.tsx');
const available = fs.existsSync(sourceFile);

test('Telegram receiver occurrences keep ON_RECEIVER evidence', { skip: !available && 'pinned Telegram source is not available' }, async () => {
  process.env.graphKoda_SOURCE_ROOT = sourceRoot;
  const { extractFunctionFlowGraphs, payloadForTransport } = await import(
    '../graph/static-extract/ts/fromASTtoPreGraphFlow.ts');
  const program = ts.createProgram([sourceFile], {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    types: [],
    strict: true,
    skipLibCheck: true,
    jsx: ts.JsxEmit.ReactJSX,
  });
  const payload = payloadForTransport(extractFunctionFlowGraphs(
    program,
    'src/components/left/search/LeftSearchResultTopic.tsx:28:30:71:1',
  ));
  const nodeById = new Map(payload.nodes.map(node => [node.stableId, node]));
  const receivers = payload.nodes.filter(node => node.labels.includes('Receiver')
    && node.props.sourceCallStableId);
  assert.ok(receivers.length > 0, 'actual Telegram function must contain receiver occurrences');
  for (const receiver of receivers) {
    const source = receiver.props.sourceCallStableId;
    const evidence = [...payload.edges, ...payload.semanticRelationships].some(edge => (
      edge.type === 'ON_RECEIVER' && edge.toId === receiver.stableId
      && (edge.fromId === source || nodeById.get(edge.fromId)?.props.sourceCallStableId === source)
    ));
    assert.ok(evidence, `${receiver.stableId} lacks ON_RECEIVER from ${source}`);
  }
});

test('Telegram execution primitives carry their contract metadata', { skip: !available && 'pinned Telegram source is not available' }, async () => {
  process.env.graphKoda_SOURCE_ROOT = sourceRoot;
  const { extractFunctionFlowGraphs, payloadForTransport } = await import(
    '../graph/static-extract/ts/fromASTtoPreGraphFlow.ts');
  const program = ts.createProgram([sourceFile], {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    types: [],
    strict: true,
    skipLibCheck: true,
    jsx: ts.JsxEmit.ReactJSX,
  });
  const payload = payloadForTransport(extractFunctionFlowGraphs(
    program,
    'src/components/left/search/LeftSearchResultTopic.tsx:28:30:71:1',
  ));
  const merged = new Map();
  for (const row of [...payload.nodes, ...payload.semanticEntities]) {
    const previous = merged.get(row.stableId);
    merged.set(row.stableId, {
      labels: [...new Set([...(previous?.labels || []), ...row.labels])],
      props: { ...(previous?.props || {}), ...row.props },
    });
  }
  const missing = [];
  for (const [stableId, node] of merged) {
    if (!node.labels.includes('Primitive') || node.labels.includes('ExecutionJunction')) continue;
    const props = node.props;
    const fields = [];
    if (props.annotationKind !== 'ExecutionPrimitive') fields.push('annotationKind');
    if (!props.primitive_kind && !props.execution_outcome) fields.push('primitive_kind/execution_outcome');
    if (!props.runtime_event_kind) fields.push('runtime_event_kind');
    if (!props.instrumentation_strategy) fields.push('instrumentation_strategy');
    if (props.primitive_kind && props.instrumentation_strategy !== 'structural-only'
      && !props.instrumentation_phase) fields.push('instrumentation_phase');
    if (props.primitive_kind && props.instrumentation_strategy !== 'structural-only'
      && !props.instrumentation_target_stable_id) fields.push('instrumentation_target_stable_id');
    if (fields.length) missing.push({ stableId, fields });
  }
  assert.deepEqual(missing, []);
});
