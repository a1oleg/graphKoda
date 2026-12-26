import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSwiftParser, buildSwiftIndex } from './indexer.mjs';
import { SwiftGraphEmitter } from './emitter.mjs';
import {
  classifySwiftSystemPrimitive,
  receiverRootOf,
} from './primitiveClassifier.mjs';

async function extract(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'graphkoda-swift-test-'));
  try {
    for (const [name, source] of Object.entries(files)) {
      const target = path.join(dir, name);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, source, 'utf8');
    }
    const names = Object.keys(files).sort();
    const parser = await createSwiftParser();
    const index = await buildSwiftIndex(dir, names, { parser });
    const entities = [];
    const relationships = [];
    const stage = {
      addEntity: (kind, row) => entities.push({ kind, ...row }),
      addRelationship: (kind, row) => relationships.push({ kind, ...row }),
    };
    const emitter = new SwiftGraphEmitter({ index, stage, sourceRoot: dir });
    for (const name of names) {
      const source = fs.readFileSync(path.join(dir, name), 'utf8');
      const tree = parser.parse(source);
      try { emitter.processFile(name, source, tree); } finally { if (typeof tree.delete === 'function') tree.delete(); }
    }
    return { entities, relationships, emitter, index };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('resolves typed-parameter member call and member write', async () => {
  const { entities, relationships } = await extract({
    'Models.swift': [
      'struct User {',
      '    var name: String',
      '    var count: Int = 0',
      '    mutating func update(name: String) {',
      '        self.name = name',
      '    }',
      '}',
      '',
    ].join('\n'),
    'Use.swift': [
      'func apply(user: User, newName: String) {',
      '    user.update(name: newName)',
      '}',
      '',
    ].join('\n'),
  });
  const userType = entities.find(entity => entity.props.swiftKind === 'Type' && entity.props.name === 'User');
  const updateFn = entities.find(entity => entity.props.swiftKind === 'Function' && entity.props.name === 'update');
  const applyFn = entities.find(entity => entity.props.swiftKind === 'Function' && entity.props.name === 'apply');
  assert.ok(userType, 'struct User emitted');
  assert.ok(updateFn, 'method update emitted');
  assert.ok(applyFn, 'function apply emitted');
  assert.ok(userType.labels.includes('Struct'));
  assert.ok(updateFn.labels.includes('Method') && updateFn.labels.includes('Fn'));
  assert.equal(updateFn.props.ownerTypeStableId, userType.stableId);
  assert.ok(relationships.some(edge => edge.type === 'HAS_MEMBER' && edge.fromId === userType.stableId && edge.toId === updateFn.stableId));

  const call = entities.find(entity => entity.props.swiftKind === 'Call' && entity.props.name === 'update');
  assert.ok(call, 'member call emitted');
  assert.equal(call.props.resolutionStatus, 'resolved');
  assert.equal(call.props.calleeStableId, updateFn.stableId);
  assert.ok(relationships.some(edge => edge.type === 'CALLS' && edge.fromId === call.stableId && edge.toId === updateFn.stableId));
  assert.ok(relationships.some(edge => edge.type === 'ENCLOSED_BY' && edge.fromId === call.stableId && edge.toId === applyFn.stableId));

  const userParam = entities.find(entity => entity.props.swiftKind === 'Parameter' && entity.props.name === 'user' && entity.props.ownerCallableStableId === applyFn.stableId);
  assert.ok(userParam, 'typed parameter emitted');
  assert.ok(relationships.some(edge => edge.type === 'TYPED_AS' && edge.fromId === userParam.stableId && edge.toId === userType.stableId));

  const nameProperty = entities.find(entity => entity.props.swiftKind === 'Property' && entity.props.name === 'name');
  assert.ok(nameProperty, 'stored property emitted');
  const writes = relationships.filter(edge => edge.type === 'WRITES_TO');
  assert.ok(writes.some(edge => edge.toId === nameProperty.stableId), 'self.name assignment resolves to the stored property');
});

test('resolves explicit initializer, instantiation and inferred local receiver type', async () => {
  const { entities, relationships } = await extract({
    'Store.swift': [
      'final class Store {',
      '    var value: Int = 0',
      '    init(value: Int) {',
      '        self.value = value',
      '    }',
      '    func set(_ newValue: Int) {',
      '        self.value = newValue',
      '    }',
      '}',
      '',
    ].join('\n'),
    'Flow.swift': [
      'func make() -> Store {',
      '    return Store(value: 1)',
      '}',
      '',
      'func use() {',
      '    let store = Store(value: 2)',
      '    store.set(3)',
      '}',
      '',
    ].join('\n'),
  });
  const storeType = entities.find(entity => entity.props.swiftKind === 'Type' && entity.props.name === 'Store');
  const initFn = entities.find(entity => entity.props.swiftKind === 'Function' && entity.props.name === 'init');
  const setFn = entities.find(entity => entity.props.swiftKind === 'Function' && entity.props.name === 'set');
  assert.ok(storeType && initFn && setFn);
  assert.ok(storeType.labels.includes('Class'));
  assert.ok(initFn.labels.includes('Constructor'));

  const constructors = entities.filter(entity => entity.props.swiftKind === 'Call' && entity.props.name === 'Store');
  assert.equal(constructors.length, 2);
  for (const call of constructors) {
    assert.equal(call.props.resolutionStatus, 'resolved');
    assert.equal(call.props.calleeStableId, initFn.stableId);
    assert.equal(call.props.targetTypeStableId, storeType.stableId);
    assert.ok(relationships.some(edge => edge.type === 'CALLS' && edge.fromId === call.stableId && edge.toId === initFn.stableId));
    assert.ok(relationships.some(edge => edge.type === 'INSTANTIATES' && edge.fromId === call.stableId && edge.toId === storeType.stableId));
  }

  const useFn = entities.find(entity => entity.props.swiftKind === 'Function' && entity.props.name === 'use');
  const setCall = entities.find(entity => entity.props.swiftKind === 'Call' && entity.props.name === 'set' && edgeOwner(relationships, entity, useFn.stableId));
  assert.ok(setCall, 'store.set call emitted inside use()');
  assert.equal(setCall.props.resolutionStatus, 'resolved');
  assert.equal(setCall.props.calleeStableId, setFn.stableId);
  assert.equal(setCall.props.receiverTypeBase, 'Store');
});

test('emits branches, loops, closures and switch arms into the enclosing function', async () => {
  const { entities, relationships } = await extract({
    'Control.swift': [
      'func process(items: [Int]) {',
      '    for item in items {',
      '        if item > 0 { print(item) }',
      '    }',
      '    switch items.count {',
      '    case 0: break',
      '    default: break',
      '    }',
      '    let closure = { (x: Int) -> Int in x + 1 }',
      '    _ = closure',
      '}',
      '',
    ].join('\n'),
  });
  const fn = entities.find(entity => entity.props.swiftKind === 'Function' && entity.props.name === 'process');
  assert.ok(fn);
  const kinds = new Set(entities.map(entity => entity.props.swiftKind));
  for (const kind of ['Function', 'Parameter', 'Loop', 'Branch', 'BranchArm', 'Closure', 'Return']) {
    if (kind === 'Return') continue; // this sample has no explicit return
    assert.ok(kinds.has(kind), `missing ${kind}`);
  }
  for (const kind of ['Loop', 'Branch', 'Closure']) {
    const node = entities.find(entity => entity.props.swiftKind === kind);
    assert.ok(node, `no ${kind} node`);
    assert.ok(relationships.some(edge => edge.type === 'ENCLOSED_BY' && edge.fromId === node.stableId && edge.toId === fn.stableId), `${kind} not enclosed by process`);
  }
  assert.equal(entities.filter(entity => entity.props.swiftKind === 'Branch').length, 2, 'if + switch branches');
  assert.equal(entities.filter(entity => entity.props.swiftKind === 'BranchArm').length, 2, 'two switch arms');
});

test('computed _modify accessor owns local bindings and does not leak them as type members', async () => {
  const { entities, relationships, index } = await extract({
    'Modify.swift': [
      'struct Box {',
      '    var value: Int {',
      '        get { 0 }',
      '        _modify {',
      '            var tmp = value',
      '            yield &tmp',
      '        }',
      '    }',
      '}',
      '',
    ].join('\n'),
  });
  const modify = entities.find(entity => entity.props.swiftKind === 'Function' && entity.props.accessorKind === 'modify');
  assert.ok(modify, '_modify accessor emitted as callable');
  const tmp = entities.find(entity => entity.props.swiftKind === 'LocalBinding' && entity.props.name === 'tmp');
  assert.ok(tmp, 'local binding inside _modify emitted');
  assert.equal(tmp.props.parentFnStableId, modify.stableId);
  assert.ok(relationships.some(edge => edge.type === 'AST_CHILD' && edge.fromId === modify.stableId && edge.toId === tmp.stableId));
  assert.equal(index.propertiesByOwner.get('Box')?.has('tmp') ?? false, false, 'tmp must not be indexed as a Box member');
  for (const edge of relationships) {
    assert.ok(entities.some(entity => entity.stableId === edge.fromId), `missing from endpoint ${edge.fromId}`);
    assert.ok(entities.some(entity => entity.stableId === edge.toId), `missing to endpoint ${edge.toId}`);
  }
});

test('classifies Swift stdlib collection primitives without relabelling workspace methods', async () => {
  const { entities } = await extract({
    'Box.swift': [
      'struct Box {',
      '    func map(_ value: Int) -> Int { value }',
      '}',
      '',
    ].join('\n'),
    'Use.swift': [
      'func analyze(items: [Int], box: Box) {',
      '    let xs = items.filter { $0 > 0 }.map { $0 * 2 }',
      '    xs.append(1)',
      '    xs.contains(2)',
      '    _ = box.map(1)',
      '}',
      '',
    ].join('\n'),
  });
  const calls = entities.filter(entity => entity.props.swiftKind === 'Call');
  const find = name => calls.find(call => call.props.name === name);
  for (const name of ['filter', 'map', 'append', 'contains']) {
    const call = calls.find(item => item.props.name === name && item.props.targetTypeStableId === undefined && item.props.resolutionStatus !== 'resolved');
    assert.ok(call, `missing call ${name}`);
    assert.equal(call.props.systemPrimitive, true, `${name} must be a SystemPrimitive`);
    assert.ok(call.labels.includes('System') && call.labels.includes('SystemPrimitive'));
    assert.equal(call.props.primitiveFamily, 'collection');
    assert.equal(call.props.primitiveName, name);
    assert.ok(call.props.primitiveEvidence);
  }
  assert.equal(find('append').props.receiverRoot, 'xs');
  const workspaceMap = calls.find(call => call.props.name === 'map' && call.props.resolutionStatus === 'resolved');
  assert.ok(workspaceMap, 'Box.map call must resolve to workspace declaration');
  assert.equal(workspaceMap.props.systemPrimitive, undefined);
  assert.equal(workspaceMap.labels.includes('SystemPrimitive'), false);
  assert.equal(workspaceMap.props.primitiveName, 'map');
});

test('adds receiver-call dataflow and lexical call-order edges for Swift chains', async () => {
  const { entities, relationships } = await extract({
    'Chain.swift': [
      'func run(items: [Int]) {',
      '    let xs = items.filter { $0 > 0 }.map { $0 * 2 }',
      '    xs.append(1)',
      '    xs.contains(2)',
      '}',
      '',
    ].join('\n'),
  });
  const calls = entities.filter(entity => entity.props.swiftKind === 'Call');
  const filter = calls.find(call => call.props.name === 'filter');
  const map = calls.find(call => call.props.name === 'map');
  assert.ok(filter && map);
  assert.ok(relationships.some(edge =>
    edge.type === 'RECEIVER_CALL' && edge.fromId === map.stableId && edge.toId === filter.stableId));
  assert.equal(receiverRootOf('transition.inserted.filter { $0 }'), 'transition');
  const orderEdges = relationships.filter(edge => edge.type === 'LEXICAL_NEXT' && edge.props.orderBasis === 'start-position');
  assert.ok(orderEdges.length >= 3, 'calls in one Fn must be linked in lexical order');
  assert.ok(orderEdges.some(edge => edge.fromId === filter.stableId || edge.toId === filter.stableId));
  assert.ok(orderEdges.every(edge => entities.some(entity => entity.stableId === edge.fromId) && entities.some(entity => entity.stableId === edge.toId)));
});

test('primitive classifier rejects resolved workspace targets and understands system types', () => {
  assert.equal(receiverRootOf('self.items.first'), 'self');
  assert.deepEqual(classifySwiftSystemPrimitive({ calleeName: 'map', hasResolvedTarget: true }), {
    isSystemPrimitive: false, evidence: 'workspace-target',
  });
  const collection = classifySwiftSystemPrimitive({ calleeName: 'append', receiverTypeBase: 'Array<Int>' });
  assert.equal(collection.isSystemPrimitive, true);
  assert.equal(collection.family, 'collection');
  const string = classifySwiftSystemPrimitive({ calleeName: 'hasPrefix', receiverTypeBase: 'String' });
  assert.equal(string.family, 'string');
  const constructor = classifySwiftSystemPrimitive({ calleeName: 'Set', isConstructor: true });
  assert.equal(constructor.isSystemPrimitive, true);
  assert.equal(constructor.evidence, 'stdlib-type');
  assert.equal(classifySwiftSystemPrimitive({ calleeName: 'customThing' }).isSystemPrimitive, false);
});

function edgeOwner(relationships, entity, ownerId) {
  return relationships.some(edge => edge.type === 'ENCLOSED_BY' && edge.fromId === entity.stableId && edge.toId === ownerId);
}
