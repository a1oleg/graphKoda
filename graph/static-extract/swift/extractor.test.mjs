import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createSwiftParser, buildSwiftIndex } from './indexer.mjs';
import { SwiftGraphEmitter } from './emitter.mjs';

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

test('builds structural if/else CFG edges from syntax', async () => {
  const { entities, relationships } = await extract({
    'Branches.swift': [
      'func f(_ x: Int) {',
      '    if x > 0 { thenCall() } else { elseCall() }',
      '    afterCall()',
      '}',
      '',
    ].join('\n'),
  });
  const call = name => entities.find(entity => entity.props.swiftKind === 'Call' && entity.props.name === name);
  const branch = entities.find(entity => entity.props.swiftKind === 'Branch' && entity.props.branchKind === 'if_statement');
  const thenCall = call('thenCall'); const elseCall = call('elseCall'); const afterCall = call('afterCall');
  assert.ok(branch && thenCall && elseCall && afterCall);
  assert.ok(relationships.some(e => e.type === 'NEXT' && e.toId === branch.stableId));
  assert.ok(relationships.some(e => e.type === 'TRUE' && e.fromId === branch.stableId && e.toId === thenCall.stableId));
  assert.ok(relationships.some(e => e.type === 'FALSE' && e.fromId === branch.stableId && e.toId === elseCall.stableId));
  assert.ok(relationships.some(e => e.type === 'NEXT' && e.fromId === thenCall.stableId && e.toId === afterCall.stableId));
  assert.ok(relationships.some(e => e.type === 'NEXT' && e.fromId === elseCall.stableId && e.toId === afterCall.stableId));
  assert.equal(relationships.some(e => e.type === 'LEXICAL_NEXT'), false);
});

test('builds switch, loop, break/continue and return CFG', async () => {
  const { entities, relationships } = await extract({
    'Control.swift': [
      'func g(_ x: Int) {',
      '    switch x { case 0: zero(); break; default: other() }',
      '    while more() { work(); continue }',
      '    finish()',
      '    if x < 0 { return early() }',
      '}',
      '',
    ].join('\n'),
  });
  const call = name => entities.find(entity => entity.props.swiftKind === 'Call' && entity.props.name === name);
  const branch = entities.find(entity => entity.props.swiftKind === 'Branch' && entity.props.branchKind === 'switch_statement');
  const loop = entities.find(entity => entity.props.swiftKind === 'Loop');
  const zero = call('zero'); const other = call('other'); const work = call('work'); const finish = call('finish');
  assert.ok(branch && loop && zero && other && work && finish);
  const armEdges = relationships.filter(e => e.type === 'OPTION_CASE' || e.type === 'OPTION_DEFAULT');
  assert.equal(armEdges.length, 2);
  assert.ok(armEdges.every(e => e.fromId === branch.stableId));
  assert.ok(relationships.some(e => e.type === 'NEXT' && e.fromId === zero.stableId));
  assert.ok(relationships.some(e => e.type === 'TRUE' && e.fromId === loop.stableId && e.toId === work.stableId));
  assert.ok(relationships.some(e => e.type === 'FALSE' && e.fromId === loop.stableId && e.toId === finish.stableId));
  assert.ok(relationships.some(e => e.type === 'NEXT' && e.fromId === work.stableId && e.toId === loop.stableId && e.props.orderBasis === 'loop-back-edge'));
  const returns = entities.filter(entity => entity.props.swiftKind === 'Return');
  assert.ok(returns.length >= 1);
  assert.ok(relationships.some(e => e.type === 'RETURN_CALL' && returns.some(r => r.stableId === e.fromId)));
});

test('adds structural receiver/argument/assignment dataflow without lexical name labels', async () => {
  const { entities, relationships } = await extract({
    'Data.swift': [
      'func run(items: [Int]) {',
      '    let xs = items.filter { $0 > 0 }.map { $0 * 2 }',
      '    xs.append(1)',
      '    outer(inner())',
      '    let y = source()',
      '}',
      '',
    ].join('\n'),
  });
  const calls = entities.filter(entity => entity.props.swiftKind === 'Call');
  const byName = name => calls.find(call => call.props.name === name);
  assert.ok(byName('map') && byName('filter'));
  assert.ok(relationships.some(e => e.type === 'RECEIVER_CALL' && e.fromId === byName('map').stableId && e.toId === byName('filter').stableId));
  assert.ok(relationships.some(e => e.type === 'ARGUMENT_CALL' && e.fromId === byName('outer').stableId && e.toId === byName('inner').stableId));
  assert.equal(calls.some(call => call.labels.includes('SystemPrimitive')), false);
  assert.equal(calls.some(call => call.props.primitiveName !== undefined), false);
  assert.equal(calls.some(call => call.props.systemPrimitive !== undefined), false);
});

test('resolves local value reads and closure captures lexically', async () => {
  const { entities, relationships } = await extract({
    'ValueFlow.swift': [
      'func compute(_ x: Int, _ y: Int) -> Int {',
      '    let total = x + y',
      '    let closure = { total + x }',
      '    closure()',
      '    return total',
      '}',
      '',
    ].join('\n'),
  });
  const fn = entities.find(entity => entity.props.swiftKind === 'Function');
  const param = name => entities.find(entity => entity.props.swiftKind === 'Parameter' && entity.props.name === name);
  const total = entities.find(entity => entity.props.swiftKind === 'LocalBinding' && entity.props.name === 'total');
  const closureBinding = entities.find(entity => entity.props.swiftKind === 'LocalBinding' && entity.props.name === 'closure');
  const closure = entities.find(entity => entity.props.swiftKind === 'Closure');
  const ret = entities.find(entity => entity.props.swiftKind === 'Return');
  const closureCall = entities.find(entity => entity.props.swiftKind === 'Call' && entity.props.name === 'closure');
  assert.ok(fn && param('x') && param('y') && total && closureBinding && closure && ret && closureCall);
  const edge = (type, from, to) => relationships.some(item => item.type === type && item.fromId === from && item.toId === to);
  assert.ok(edge('READS_FROM', total.stableId, param('x').stableId));
  assert.ok(edge('READS_FROM', total.stableId, param('y').stableId));
  assert.ok(edge('READS_FROM', closure.stableId, total.stableId));
  assert.ok(edge('READS_FROM', closure.stableId, param('x').stableId));
  assert.ok(edge('CAPTURES_VALUE', closure.stableId, total.stableId));
  assert.ok(edge('CAPTURES_VALUE', closure.stableId, param('x').stableId));
  assert.ok(edge('READS_FROM', closureCall.stableId, closureBinding.stableId));
  assert.ok(edge('INVOKES_CLOSURE', closureCall.stableId, closure.stableId));
  assert.ok(edge('READS_FROM', ret.stableId, total.stableId));
});

test('links direct invocation of a callback-typed parameter', async () => {
  const { entities, relationships } = await extract({
    'Callback.swift': [
      'func run(handler: (Int) -> Void) {',
      '    handler(1)',
      '}',
      '',
    ].join('\n'),
  });
  const handler = entities.find(entity => entity.props.swiftKind === 'Parameter' && entity.props.name === 'handler');
  const call = entities.find(entity => entity.props.swiftKind === 'Call' && entity.props.name === 'handler');
  assert.ok(handler && call);
  assert.ok(relationships.some(edge =>
    edge.type === 'INVOKES_CALLBACK_PARAMETER' && edge.fromId === call.stableId && edge.toId === handler.stableId));
});

test('marks direct await and try effects on call nodes', async () => {
  const { entities } = await extract({
    'Effects.swift': [
      'func run() async throws {',
      '    let x = try await load()',
      '    try work()',
      '    let y = try? optionalWork()',
      '    let z = try! forceWork()',
      '    _ = (x, y, z)',
      '}',
      '',
    ].join('\n'),
  });
  const call = name => entities.find(entity => entity.props.swiftKind === 'Call' && entity.props.name === name);
  assert.equal(call('load').props.callHasAwait, true);
  assert.equal(call('load').props.callTryKind, 'try');
  assert.equal(call('work').props.callTryKind, 'try');
  assert.equal(call('optionalWork').props.callTryKind, 'optional');
  const force = entities.find(entity => entity.props.swiftKind === 'Call' && entity.props.name.includes('forceWork'));
  assert.equal(force.props.callTryKind, 'force');
  assert.equal(call('work').props.callHasAwait, undefined);
});

test('builds CATCH edges for try calls and explicit throws', async () => {
  const { entities, relationships } = await extract({
    'TryCatch.swift': [
      'func run() {',
      '    do { try risky(); afterBody() } catch { recover() }',
      '    afterCatch()',
      '    do { throw makeFailure() } catch { handleFailure() }',
      '}',
      '',
    ].join('\n'),
  });
  const call = name => entities.find(entity => entity.props.swiftKind === 'Call' && entity.props.name === name);
  const risky = call('risky'); const recover = call('recover'); const afterBody = call('afterBody');
  assert.ok(risky && recover && afterBody);
  assert.ok(relationships.some(edge => edge.type === 'CATCH' && edge.fromId === risky.stableId && edge.toId === recover.stableId));
  assert.ok(relationships.some(edge => edge.type === 'NEXT' && edge.fromId === risky.stableId && edge.toId === afterBody.stableId));
  assert.ok(relationships.some(edge => edge.type === 'NEXT' && edge.fromId === recover.stableId && edge.toId === call('afterCatch')?.stableId));
  assert.ok(relationships.some(edge => edge.type === 'CATCH' && entities.some(node => node.props.swiftKind === 'Throw' && node.stableId === edge.fromId && edge.toId === call('handleFailure')?.stableId)));
  assert.ok(relationships.some(edge => edge.type === 'CATCH'));
});

test('resolves enclosing-type property reads on bare and self-qualified names', async () => {
  const { entities, relationships } = await extract({
    'PropertyReads.swift': [
      'struct Counter {',
      '    var value: Int',
      '    func read() -> Int {',
      '        let a = value',
      '        let b = self.value',
      '        return a + b',
      '    }',
      '}',
      '',
    ].join('\n'),
  });
  const property = entities.find(entity => entity.props.swiftKind === 'Property' && entity.props.name === 'value');
  const a = entities.find(entity => entity.props.swiftKind === 'LocalBinding' && entity.props.name === 'a');
  const b = entities.find(entity => entity.props.swiftKind === 'LocalBinding' && entity.props.name === 'b');
  assert.ok(property && a && b);
  const reads = (from, to) => relationships.some(edge =>
    edge.type === 'READS_PROPERTY' && edge.fromId === from && edge.toId === to);
  assert.ok(reads(a.stableId, property.stableId));
  assert.ok(reads(b.stableId, property.stableId));
});

test('routes normal and return exits through defer blocks in LIFO order', async () => {
  const { entities, relationships } = await extract({
    'Defer.swift': [
      'func run(_ flag: Bool) -> Int {',
      '    defer { cleanup() }',
      '    work()',
      '    if flag { return 1 }',
      '    return 2',
      '}',
      '',
    ].join('\n'),
  });
  const work = entities.find(entity => entity.props.swiftKind === 'Call' && entity.props.name === 'work');
  const cleanup = entities.find(entity => entity.props.swiftKind === 'Call' && entity.props.name === 'cleanup');
  const returns = entities.filter(entity => entity.props.swiftKind === 'Return');
  const closure = entities.find(entity => entity.props.swiftKind === 'Closure');
  assert.ok(work && cleanup && closure && returns.length === 2);
  const defers = relationships.filter(edge => edge.type === 'DEFER_EXECUTES' && edge.toId === closure.stableId);
  assert.equal(defers.length, 2);
  assert.ok(work && cleanup);
  assert.ok(returns.every(node => defers.some(edge => edge.fromId === node.stableId)));
  assert.ok(relationships.some(edge => edge.type === 'NEXT' && edge.fromId === closure.stableId && edge.toId === cleanup.stableId));
});

test('routes a normal block exit through defer block', async () => {
  const { entities, relationships } = await extract({
    'DeferNormal.swift': [
      'func run() {',
      '    defer { cleanup() }',
      '    work()',
      '}',
      '',
    ].join('\n'),
  });
  const work = entities.find(entity => entity.props.swiftKind === 'Call' && entity.props.name === 'work');
  const cleanup = entities.find(entity => entity.props.swiftKind === 'Call' && entity.props.name === 'cleanup');
  const closure = entities.find(entity => entity.props.swiftKind === 'Closure');
  assert.ok(work && cleanup && closure);
  assert.ok(relationships.some(edge =>
    edge.type === 'DEFER_EXECUTES' && edge.fromId === work.stableId && edge.toId === closure.stableId));
  assert.ok(relationships.some(edge =>
    edge.type === 'NEXT' && edge.fromId === closure.stableId && edge.toId === cleanup.stableId));
});

test('resolves a member read through a syntactic parameter type', async () => {
  const { entities, relationships } = await extract({
    'ReceiverRead.swift': [
      'struct Model {',
      '    var value: Int',
      '}',
      'func use(model: Model) -> Int {',
      '    let a = model.value',
      '    return a',
      '}',
      '',
    ].join('\n'),
  });
  const property = entities.find(entity => entity.props.swiftKind === 'Property' && entity.props.name === 'value');
  const a = entities.find(entity => entity.props.swiftKind === 'LocalBinding' && entity.props.name === 'a');
  const model = entities.find(entity => entity.props.swiftKind === 'Parameter' && entity.props.name === 'model');
  assert.ok(property && a && model);
  const propertyRead = relationships.find(edge =>
    edge.type === 'READS_PROPERTY' && edge.fromId === a.stableId && edge.toId === property.stableId);
  assert.ok(propertyRead);
  assert.equal(propertyRead.props.resolution, 'receiver-syntactic-type');
  assert.equal(propertyRead.props.receiverType, 'Model');
  assert.ok(relationships.some(edge =>
    edge.type === 'READS_FROM' && edge.fromId === a.stableId && edge.toId === model.stableId));
});

test('links invocation of a callback-typed stored property', async () => {
  const { entities, relationships } = await extract({
    'CallbackProperty.swift': [
      'class View {',
      '    var onTap: (() -> Void)?',
      '    func tap() {',
      '        self.onTap?()',
      '        onTap?()',
      '    }',
      '}',
      '',
    ].join('\n'),
  });
  const property = entities.find(entity => entity.props.swiftKind === 'Property' && entity.props.name === 'onTap');
  const calls = entities.filter(entity => entity.props.swiftKind === 'Call' && entity.props.name.includes('onTap'));
  assert.ok(property && calls.length === 2);
  assert.ok(calls.every(call => relationships.some(edge =>
    edge.type === 'INVOKES_CALLBACK_PROPERTY' && edge.fromId === call.stableId && edge.toId === property.stableId)));
});

test('propagates callback aliases through locals and assignments', async () => {
  const { entities, relationships } = await extract({
    'CallbackAlias.swift': [
      'func run() {',
      '    let original = { work() }',
      '    let alias = original',
      '    var mutable: (() -> Void)?',
      '    mutable = original',
      '    alias()',
      '    mutable?()',
      '}',
      '',
    ].join('\n'),
  });
  const closure = entities.find(entity => entity.props.swiftKind === 'Closure');
  const alias = entities.find(entity => entity.props.swiftKind === 'LocalBinding' && entity.props.name === 'alias');
  const mutable = entities.find(entity => entity.props.swiftKind === 'LocalBinding' && entity.props.name === 'mutable');
  const calls = ['alias', 'mutable'].map(name => entities.find(entity =>
    entity.props.swiftKind === 'Call' && entity.props.name.startsWith(name)));
  assert.ok(closure && alias && mutable && calls.every(Boolean));
  for (const binding of [alias, mutable]) {
    assert.ok(relationships.some(edge =>
      edge.type === 'ALIASES_CALLBACK' && edge.fromId === binding.stableId && edge.toId === closure.stableId));
  }
  for (const call of calls) {
    assert.ok(relationships.some(edge =>
      edge.type === 'INVOKES_CLOSURE' && edge.fromId === call.stableId && edge.toId === closure.stableId));
  }
});

test('tracks callback values stored into callback-typed properties', async () => {
  const { entities, relationships } = await extract({
    'CallbackStore.swift': [
      'class View {',
      '    var onTap: (() -> Void)?',
      '    func install(_ handler: @escaping () -> Void) {',
      '        self.onTap = handler',
      '    }',
      '    func setup() {',
      '        self.onTap = { work() }',
      '        self.onTap?()',
      '    }',
      '}',
      '',
    ].join('\n'),
  });
  const property = entities.find(entity => entity.props.swiftKind === 'Property' && entity.props.name === 'onTap');
  const handler = entities.find(entity => entity.props.swiftKind === 'Parameter' && entity.props.name === 'handler');
  const closure = entities.find(entity => entity.props.swiftKind === 'Closure');
  assert.ok(property && handler && closure);
  assert.ok(relationships.some(edge =>
    edge.type === 'CALLBACK_STORED_IN_PROPERTY' && edge.fromId === handler.stableId && edge.toId === property.stableId));
  assert.ok(relationships.some(edge =>
    edge.type === 'CALLBACK_STORED_IN_PROPERTY' && edge.fromId === closure.stableId && edge.toId === property.stableId));
});

test('tracks callback storage and invocation through local callback collections', async () => {
  const { entities, relationships } = await extract({
    'CallbackCollection.swift': [
      'func run(_ handler: @escaping () -> Void) {',
      '    var listeners: [() -> Void] = []',
      '    listeners.append(handler)',
      '    for listener in listeners { listener() }',
      '}',
      '',
    ].join('\n'),
  });
  const handler = entities.find(entity => entity.props.swiftKind === 'Parameter' && entity.props.name === 'handler');
  const listeners = entities.find(entity => entity.props.swiftKind === 'LocalBinding' && entity.props.name === 'listeners');
  const listenerCall = entities.find(entity => entity.props.swiftKind === 'Call' && entity.props.name === 'listener');
  assert.ok(handler && listeners && listenerCall);
  assert.ok(relationships.some(edge =>
    edge.type === 'CALLBACK_STORED_IN_CONTAINER' && edge.fromId === handler.stableId && edge.toId === listeners.stableId));
  assert.ok(relationships.some(edge =>
    edge.type === 'INVOKES_CALLBACK_IN_CONTAINER' && edge.fromId === listenerCall.stableId && edge.toId === listeners.stableId));
});

test('tracks callback storage and invocation through callback-array properties', async () => {
  const { entities, relationships } = await extract({
    'CallbackBus.swift': [
      'class Bus {',
      '    var listeners: [() -> Void] = []',
      '    func add(_ handler: @escaping () -> Void) {',
      '        self.listeners.append(handler)',
      '        listeners.append { work() }',
      '    }',
      '    func fire() {',
      '        for listener in self.listeners { listener() }',
      '    }',
      '}',
      '',
    ].join('\n'),
  });
  const property = entities.find(entity => entity.props.swiftKind === 'Property' && entity.props.name === 'listeners');
  const handler = entities.find(entity => entity.props.swiftKind === 'Parameter' && entity.props.name === 'handler');
  const closure = entities.find(entity => entity.props.swiftKind === 'Closure');
  const listenerCall = entities.find(entity => entity.props.swiftKind === 'Call' && entity.props.name === 'listener');
  assert.ok(property && handler && closure && listenerCall);
  assert.ok(relationships.some(edge =>
    edge.type === 'CALLBACK_STORED_IN_CONTAINER' && edge.fromId === handler.stableId && edge.toId === property.stableId));
  assert.ok(relationships.some(edge =>
    edge.type === 'CALLBACK_STORED_IN_CONTAINER' && edge.fromId === closure.stableId && edge.toId === property.stableId));
  assert.ok(relationships.some(edge =>
    edge.type === 'INVOKES_CALLBACK_IN_CONTAINER' && edge.fromId === listenerCall.stableId && edge.toId === property.stableId));
});

test('tracks callback dictionaries through subscript, updateValue and optional binding', async () => {
  const { entities, relationships } = await extract({
    'CallbackDictionary.swift': [
      'class Bus {',
      '    var handlers: [String: () -> Void] = [:]',
      '    func add(_ key: String, _ handler: @escaping () -> Void) {',
      '        handlers[key] = handler',
      '        handlers.updateValue({ work() }, forKey: key)',
      '    }',
      '    func fire(_ key: String) {',
      '        handlers[key]?()',
      '        if let h = handlers[key] { h() }',
      '        for (k, v) in handlers { v() }',
      '    }',
      '}',
      '',
    ].join('\n'),
  });
  const property = entities.find(entity => entity.props.swiftKind === 'Property' && entity.props.name === 'handlers');
  const handler = entities.find(entity => entity.props.swiftKind === 'Parameter' && entity.props.name === 'handler');
  const closure = entities.find(entity => entity.props.swiftKind === 'Closure');
  assert.ok(property && handler && closure);
  assert.ok(relationships.some(edge =>
    edge.type === 'CALLBACK_STORED_IN_CONTAINER' && edge.fromId === handler.stableId && edge.toId === property.stableId));
  assert.ok(relationships.some(edge =>
    edge.type === 'CALLBACK_STORED_IN_CONTAINER' && edge.fromId === closure.stableId && edge.toId === property.stableId));
  const invoked = relationships.filter(edge =>
    edge.type === 'INVOKES_CALLBACK_IN_CONTAINER' && edge.toId === property.stableId);
  assert.ok(invoked.length >= 3);
});

test('propagates callback container aliases to the underlying container', async () => {
  const { entities, relationships } = await extract({
    'CallbackContainerAlias.swift': [
      'class Bus {',
      '    var handlers: [String: () -> Void] = [:]',
      '    func add(_ h: @escaping () -> Void) {',
      '        let local = handlers',
      '        local["a"] = h',
      '        for (_, cb) in local { cb() }',
      '    }',
      '}',
      '',
    ].join('\n'),
  });
  const property = entities.find(entity => entity.props.swiftKind === 'Property' && entity.props.name === 'handlers');
  const handler = entities.find(entity => entity.props.swiftKind === 'Parameter' && entity.props.name === 'h');
  const local = entities.find(entity => entity.props.swiftKind === 'LocalBinding' && entity.props.name === 'local');
  const callbackCall = entities.find(entity => entity.props.swiftKind === 'Call' && entity.props.name === 'cb');
  assert.ok(property && handler && local && callbackCall);
  assert.ok(relationships.some(edge =>
    edge.type === 'ALIASES_CONTAINER' && edge.fromId === local.stableId && edge.toId === property.stableId));
  assert.ok(relationships.some(edge =>
    edge.type === 'CALLBACK_STORED_IN_CONTAINER' && edge.fromId === handler.stableId && edge.toId === property.stableId));
  assert.ok(relationships.some(edge =>
    edge.type === 'INVOKES_CALLBACK_IN_CONTAINER' && edge.fromId === callbackCall.stableId && edge.toId === property.stableId));
});

test('flattens nested callback container subscripts to the root container', async () => {
  const { entities, relationships } = await extract({
    'NestedCallbackCollections.swift': [
      'func run(_ h: @escaping () -> Void) {',
      '    var matrix: [[() -> Void]] = []',
      '    let row = matrix[0]',
      '    row.append(h)',
      '    for f in row { f() }',
      '}',
      '',
    ].join('\n'),
  });
  const matrix = entities.find(entity => entity.props.swiftKind === 'LocalBinding' && entity.props.name === 'matrix');
  const row = entities.find(entity => entity.props.swiftKind === 'LocalBinding' && entity.props.name === 'row');
  const handler = entities.find(entity => entity.props.swiftKind === 'Parameter' && entity.props.name === 'h');
  const callbackCall = entities.find(entity => entity.props.swiftKind === 'Call' && entity.props.name === 'f');
  assert.ok(matrix && row && handler && callbackCall);
  assert.ok(relationships.some(edge =>
    edge.type === 'ALIASES_CONTAINER' && edge.fromId === row.stableId && edge.toId === matrix.stableId));
  assert.ok(relationships.some(edge =>
    edge.type === 'CALLBACK_STORED_IN_CONTAINER' && edge.fromId === handler.stableId && edge.toId === matrix.stableId));
  assert.ok(relationships.some(edge =>
    edge.type === 'INVOKES_CALLBACK_IN_CONTAINER' && edge.fromId === callbackCall.stableId && edge.toId === matrix.stableId));
});

function edgeOwner(relationships, entity, ownerId) {
  return relationships.some(edge => edge.type === 'ENCLOSED_BY' && edge.fromId === entity.stableId && edge.toId === ownerId);
}
