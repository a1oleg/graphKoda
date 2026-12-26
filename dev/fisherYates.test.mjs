import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';

process.env.graphKoda_SOURCE_ROOT = process.cwd();
const { extractFunctionFlowGraphs, payloadForTransport } = await import('../graph/static-extract/ts/fromASTtoPreGraphFlow.ts');
const extract = files => payloadForTransport(extractFunctionFlowGraphs(ts.createProgram(files.map(f => path.resolve(f)), {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext, types: [], strict: true,
})));

test('indexed read assignment returns originate at the closing bracket', () => {
  const p = extract(['examples/fisher-yates/src/shuffle.ts']);
  const byId = new Map(p.nodes.map(n => [n.stableId, n]));
  const returns = p.edges.filter(e => e.type === 'ASSIGNS_VALUE'
    && byId.get(e.fromId)?.labels.includes('IndexedRead'));
  assert.equal(returns.length, 2);
  for (const edge of returns) {
    const sourcePart = edge.props.source_render_part_stable_id;
    const part = JSON.parse(byId.get(edge.fromId).props.render_parts_json).find(p => p.stableId === sourcePart);
    assert.equal(part?.text, ']');
    assert(part.labels.includes('CallBoundary'));
  }
});

test('for initializes once, branches, and updates after the body before retesting', () => {
  const p = extract(['examples/fisher-yates/src/shuffle.ts']);
  const id = suffix => `examples/fisher-yates/src/shuffle.ts:${suffix}`;
  const initial = p.nodes.find(n => n.stableId === id('16:6:16:13'));
  const condition = p.nodes.find(n => n.stableId === id('25:8:25:25'));
  const update = p.nodes.find(n => n.stableId === id('25:27:25:42'));
  assert(initial?.labels.includes('ValueCreate'));
  assert.equal(initial.props.operation_subject_text, 'current');
  assert(initial.props.operation_value_text.includes('value: undefined'));
  assert(condition?.labels.includes('Branch'));
  assert.deepEqual(JSON.parse(update.props.render_parts_json).map(part => part.text), ['current.index', '--']);
  assert(JSON.parse(update.props.render_parts_json)[1].labels.includes('System'));
  const edge = (from, to, type) => p.edges.some(e => e.fromId === from && e.toId === to && e.type === type);
  const assignment = p.nodes.find(n => n.stableId === id('26:4:26:43'));
  assert(assignment.labels.includes('ValueWrite') && !assignment.labels.includes('ValueCreate'));
  assert.equal(assignment.props.operation_subject_text, 'current.value');
  assert.equal(assignment.props.operation_value_text, 'alphabet[current.index]');
  assert.equal(JSON.parse(assignment.props.render_parts_json)[0].fillState, 'filled');
  assert(edge(assignment.stableId, id('26:20:26:43'), 'EVAL'));
  const read = p.nodes.find(n => n.stableId === id('26:20:26:43'));
  assert.deepEqual(JSON.parse(read.props.render_parts_json).map(part => part.text), ['alphabet', '[', 'current', '.index', ']']);
  for (const node of p.nodes) {
    for (const part of JSON.parse(node.props.render_parts_json || '[]').filter(part => part.labels?.includes('IndexedRead') && ['[', ']'].includes(part.text))) {
      assert(part.labels.includes('System') && !part.labels.includes('Virtual'));
    }
  }
  assert(edge(condition.stableId, assignment.stableId, 'TRUE'));
  assert(edge(assignment.stableId, id('27:10:27:16'), 'NEXT'));
  assert(edge(condition.stableId, id('31:2:31:18:return'), 'FALSE'));
  assert(edge(id('28:4:28:35'), update.stableId, 'NEXT'));
  assert(edge(update.stableId, condition.stableId, 'REPEATS'));
  assert(!p.edges.some(e => e.type === 'REPEATS' && e.toId === initial.stableId));
  const entry = p.nodes.find(n => n.labels.includes('For'));
  assert(entry.labels.includes('System'));
  assert(entry.labels.includes('Method'));
  assert.notEqual(entry.props.parentStepStableId, condition.props.parentStepStableId);
  assert.equal(entry.props.parentFlowBlockStableId, undefined);
  assert.equal(condition.props.parentFlowBlockStableId, update.props.parentFlowBlockStableId);
  assert(initial.props.flowStepOrder < condition.props.flowStepOrder);
  assert(condition.props.flowStepOrder < update.props.flowStepOrder);
  assert(edge(id('10:8:10:16'), initial.stableId, 'NEXT'));
  assert(edge(initial.stableId, entry.stableId, 'NEXT'));
  assert(edge(entry.stableId, condition.stableId, 'NEXT'));
  const returned = p.nodes.find(n => n.stableId === id('31:2:31:18:return'));
  assert.deepEqual(JSON.parse(returned.props.render_parts_json).map(part => part.text), ['return(', 'alphabet', ')']);
});




test('Fisher extracts both writes and preserves source identity of nested calls', () => {
  const p = extract(['examples/fisher-yates/src/main.ts', 'examples/fisher-yates/src/shuffle.ts']);
  assert.equal(p.functions.length, 3);
  assert.deepEqual(p.functions.map(f => f.props.name).sort(), ['getRandom', 'shuffle', 'swap']);
  assert(p.functions.every(f => f.stableId.startsWith('examples/fisher-yates/src/shuffle.ts:')));
  const alphabetParameter = p.nodes.find(n => n.labels.includes('Parameter') && n.props.diaName === 'alphabet');
  assert(alphabetParameter.labels.includes('Collection') && !alphabetParameter.labels.includes('Virtual'));
  assert.equal(JSON.parse(alphabetParameter.props.render_parts_json)[0].kind, 'collection-container');
  const getRandom = p.functions.find(f => f.props.name === 'getRandom');
  const mathReturn = p.nodes.find(n => n.props.parentFnStableId === getRandom.stableId && n.labels.includes('Return'));
  assert.deepEqual(JSON.parse(mathReturn.props.render_parts_json).map(part => part.text), ['return(', 'randomIndex', ')']);
  const index = p.nodes.find(n => n.props.parentFnStableId === getRandom.stableId && n.labels.includes('ValueCreate') && n.props.diaName === 'randomIndex');
  assert(index);
  assert(p.edges.some(e => e.fromId === index.stableId && e.type === 'EVAL'));
  assert(p.edges.some(e => e.fromId === index.stableId && e.toId === mathReturn.stableId && e.type === 'NEXT'));
  assert.equal(p.nodes.filter(n => !n.labels.includes('Step')
    && n.props.render_parts_json?.includes('floor(')).length, 1);
  for (const name of ['length', 'current', 'random']) {
    const parameter = p.nodes.find(n => n.labels.includes('Parameter') && n.props.diaName === name);
    assert(parameter, name);
    assert(!parameter.labels.includes('OperationProvider'), name);
    assert.equal(JSON.parse(parameter.props.render_parts_json)[0].kind, 'value-container');
  }
  assert.equal(p.nodes.filter(n => n.labels.includes('Action') && n.props.render_parts_json?.includes('setAt(')).length, 2);
  const write = p.nodes.find(n => n.stableId === 'examples/fisher-yates/src/shuffle.ts:40:2:40:45');
  const reads = p.nodes.filter(n => n.stableId === 'examples/fisher-yates/src/shuffle.ts:40:28:40:44');
  assert.equal(reads.length, 1);
  assert(reads[0].labels.includes('IndexedRead'));
  assert.equal(JSON.parse(reads[0].props.render_parts_json)[0].kind, 'collection-container');
  const slotId = `${write.stableId}:value-slot`;
  const slot = p.nodes.find(n => n.stableId === slotId);
  assert.equal(slot.props.diaName, '');
  assert.equal(slot.props.container_state, 'empty');
  assert(slot.labels.includes('Virtual'));
  assert(p.edges.some(e => e.fromId === slotId && e.toId === reads[0].stableId && e.type === 'EVAL'
    && e.props.source_render_part_stable_id === `${write.stableId}:container`));
  assert(p.edges.some(e => e.fromId === `${write.stableId}:complete` && e.type === 'NEXT'
    && e.props.source_render_part_stable_id === `${write.stableId}:container`));
  const returned = p.edges.find(e => e.fromId === reads[0].stableId && e.toId === slotId && e.type === 'ASSIGNS_VALUE');
  assert(returned);
  assert.equal(returned.props.target_render_part_stable_id, `${slotId}:set`);
  assert.equal(returned.props.source_render_part_stable_id, `${reads[0].stableId}:close`);
  assert.equal(returned.props.producer_route_role, 'return-bottom');
  assert(!p.nodes.some(n => n.props.diaName === 'temporal'));
  assert(!JSON.parse(write.props.render_parts_json).some(p => p.text === 'random'));
  const current = 'examples/fisher-yates/src/shuffle.ts:41:2:41:36';
  const args = p.edges.filter(e => e.fromId === current && e.type === 'ARG');
  assert.equal(args.length, 2);
  for (const writeId of [write.stableId, current]) {
    const argumentsInOrder = p.edges.filter(e => e.fromId === writeId && e.type === 'ARG').sort((a, b) => a.props.argument_index - b.props.argument_index);
    assert.deepEqual(argumentsInOrder.map(e => e.props.argument_name), ['index', 'value']);
    assert.deepEqual(argumentsInOrder.map(e => e.props.display_label), ['index', 'value']);
  }
  const saved = args.find(e => e.props.argument_index === 1).toId;
  assert.equal(p.nodes.find(n => n.stableId === saved).props.diaName, 'current.value');
  assert(!p.edges.some(e => [current, saved].includes(e.fromId) && e.type === 'EVAL'));
  const calls = p.nodes.filter(n => n.props.callee_name === 'getRandom' && !n.labels.includes('Parameter'));
  assert(calls.length);
  assert(calls.every(n => n.props.sourceCallStableId === 'examples/fisher-yates/src/shuffle.ts:27:19:27:47'));
});


test('relocated extension tree exposes only the two userUpdate process diagrams', () => {
  const source = fs.readFileSync('../gkExplorer/extension/extension.js', 'utf8');
  const tree = source.slice(source.indexOf('async getChildren('), source.indexOf('async function activate('));
  assert(!tree.includes('graphKodaGraphExplorer.openFisherYates'));
  assert(!tree.includes('graphKodaGraphExplorer.runStubApp'));
  assert(!tree.includes('graphKodaGraphExplorer.openRuntimeAnalysis'));
  assert(tree.includes('PROCESS_ACTIONS.map'));
  assert(source.includes("registerTreeDataProvider('gkExplorer.processes'"));
});
