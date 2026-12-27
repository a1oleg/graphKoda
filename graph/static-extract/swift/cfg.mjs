/**
 * Syntax-derived Swift CFG and expression-flow edges.
 *
 * The CFG is built from the tree-sitter Swift AST only. It is deliberately
 * structural: it models statement sequencing, if/guard/switch branch outcomes,
 * loop back-edges, break/continue exits, and return/throw termination. It does
 * not perform type checking and does not pretend to be a Swift compiler CFG.
 */

import { stableIdFor } from './syntax.mjs';

const DECLARATION_TYPES = new Set([
  'function_declaration', 'init_declaration', 'deinit_declaration',
  'subscript_declaration', 'protocol_function_declaration', 'class_declaration',
  'protocol_declaration', 'struct_declaration', 'enum_declaration', 'actor_declaration',
  'extension_declaration', 'property_declaration', 'protocol_property_declaration',
  'typealias_declaration', 'enum_entry', 'import_declaration',
]);
const FUNCTION_TYPES = new Set([
  'function_declaration', 'init_declaration', 'deinit_declaration',
  'subscript_declaration', 'protocol_function_declaration',
]);

function firstWord(node) {
  return /^\s*([A-Za-z_][A-Za-z0-9_]*)/.exec(node?.text || '')?.[1] || '';
}

function direct(node, type) {
  return node.namedChildren.find(child => child.type === type) || null;
}

function isCall(node) {
  return node.type === 'call_expression';
}

function isTerminatingTransfer(node) {
  return node.type === 'control_transfer_statement'
    && ['return', 'throw', 'break', 'continue', 'fallthrough'].includes(firstWord(node));
}

function deferLambdaNode(node) {
  if (node?.type !== 'call_expression'
    || node.namedChildren[0]?.type !== 'simple_identifier'
    || node.namedChildren[0].text !== 'defer') return null;
  const suffix = node.namedChildren.find(child => child.type === 'call_suffix');
  return suffix?.namedChildren.find(child => child.type === 'lambda_literal') || null;
}

function firstCallUnder(node, file) {
  if (!node) return null;
  if (node.type === 'call_expression') return stableIdFor(file, node);
  if (node.type === 'lambda_literal' || node.type === 'closure_expression') return null;
  for (const child of node.namedChildren) {
    const found = firstCallUnder(child, file);
    if (found) return found;
  }
  return null;
}

/** Calls wrapped by a non-optional try, plus explicit throw statements. */
function collectThrowingAnchors(node, file, out) {
  if (!node) return;
  if (node.type === 'lambda_literal' || node.type === 'closure_expression'
    || FUNCTION_TYPES.has(node.type)) return;
  if (node.type === 'try_expression') {
    const text = node.text.trim();
    if (!text.startsWith('try?') && !text.startsWith('try!')) {
      const call = firstCallUnder(node, file);
      if (call) out.add(call);
    }
    return;
  }
  if (node.type === 'control_transfer_statement' && firstWord(node) === 'throw') {
    out.add(stableIdFor(file, node));
    return;
  }
  for (const child of node.namedChildren) collectThrowingAnchors(child, file, out);
}

/**
 * Top-level expression events for CFG sequencing. A call expression is one
 * event; nested calls stay nested and are joined by RECEIVER_CALL /
 * ARGUMENT_CALL instead of being flattened into a lexical list.
 */
function topLevelEvents(node, file, out) {
  if (!node) return;
  if (isCall(node) || node.type === 'assignment') {
    out.push(stableIdFor(file, node));
    return;
  }
  if (node.type === 'lambda_literal' || node.type === 'closure_expression') return;
  if (DECLARATION_TYPES.has(node.type)) return;
  for (const child of node.namedChildren) topLevelEvents(child, file, out);
}

/**
 * Return top-level calls in an expression, without descending into closures or
 * nested declarations. Used to attach argument/return value-flow edges.
 */
function expressionCalls(node, file, out) {
  if (!node) return;
  if (isCall(node)) {
    out.push(stableIdFor(file, node));
    return;
  }
  if (node.type === 'lambda_literal' || node.type === 'closure_expression') return;
  if (DECLARATION_TYPES.has(node.type)) return;
  for (const child of node.namedChildren) expressionCalls(child, file, out);
}

export function buildSwiftCfg({ file, tree }) {
  const edges = [];
  const edgeKeys = new Set();

  function add(fromId, toId, type, props = {}) {
    if (!fromId || !toId || fromId === toId) return;
    const key = `${type}\u0001${fromId}\u0001${toId}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ fromId, toId, type, props: { ...props, source: 'swift-syntax-cfg' } });
  }

  function connect(incoming, target) {
    for (const item of incoming) add(item.id, target, item.type || 'NEXT');
  }

  function next(ids) {
    return ids.map(id => ({ id, type: 'NEXT' }));
  }

  function mergeNormal(...results) {
    const seen = new Set();
    const out = [];
    for (const result of results) {
      for (const item of result?.normal || []) {
        const key = `${item.type || 'NEXT'}\u0001${item.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(item);
      }
    }
    return out;
  }

  function emptyResult(normal = []) {
    return { normal, breaks: [], continues: [], fallthrough: [], returns: [], throws: [] };
  }
  const deferredClosureResults = new Map();

  function processDeferredClosure(lambdaNode, ctx) {
    const closureId = stableIdFor(ctx.file, lambdaNode);
    if (deferredClosureResults.has(closureId)) return deferredClosureResults.get(closureId);
    const body = lambdaNode.namedChildren.find(child => child.type === 'statements') || null;
    const result = body
      ? processBlock(body, [{ id: closureId, type: 'NEXT' }], ctx)
      : emptyResult([{ id: closureId, type: 'NEXT' }]);
    deferredClosureResults.set(closureId, result);
    return result;
  }

  function applyDefers(result, deferredLambdas, ctx) {
    if (!deferredLambdas.length) return result;
    const categories = ['normal', 'breaks', 'continues', 'fallthrough', 'returns', 'throws'];
    const routed = { normal: [], breaks: [], continues: [], fallthrough: [], returns: [], throws: [] };
    for (const category of categories) {
      const exits = result[category] || [];
      if (!exits.length) continue;
      let nextExits = exits;
      for (const lambdaNode of [...deferredLambdas].reverse()) {
        const closureId = stableIdFor(ctx.file, lambdaNode);
        for (const item of nextExits) {
          add(item.id, closureId, 'DEFER_EXECUTES', { orderBasis: 'defer-lifo' });
        }
        // A defer body normally completes; its normal exits continue through
        // the next deferred block (or to the original exit continuation).
        nextExits = processDeferredClosure(lambdaNode, ctx).normal;
      }
      routed[category] = nextExits;
    }
    return routed;
  }

  function processBlock(statementsNode, incoming, ctx) {
    if (!statementsNode) return emptyResult(incoming);
    let normal = incoming;
    const breaks = [];
    const continues = [];
    const fallthrough = [];
    const returns = [];
    const throws = [];
    const deferredLambdas = [];
    const children = statementsNode.type === 'statements'
      ? statementsNode.namedChildren
      : statementsNode.namedChildren;
    for (const statement of children) {
      const deferred = deferLambdaNode(statement);
      if (deferred) {
        deferredLambdas.push(deferred);
        continue;
      }
      const result = processStatement(statement, normal, ctx);
      normal = result.normal;
      breaks.push(...result.breaks);
      continues.push(...result.continues);
      fallthrough.push(...result.fallthrough);
      returns.push(...(result.returns || []));
      throws.push(...(result.throws || []));
    }
    return applyDefers({ normal, breaks, continues, fallthrough, returns, throws }, deferredLambdas, ctx);
  }

  function processElse(ifNode, elseNode, incoming, ctx) {
    if (!elseNode) return emptyResult(incoming);
    // In tree-sitter-swift the `else` marker is a sibling of the following
    // statements (or nested if_statement), not always their parent.
    const elseIndex = ifNode.namedChildren.indexOf(elseNode);
    const sibling = ifNode.namedChildren.slice(elseIndex + 1)
      .find(child => child.type === 'statements' || child.type === 'if_statement');
    if (sibling?.type === 'statements') return processBlock(sibling, incoming, ctx);
    if (sibling?.type === 'if_statement') return processStatement(sibling, incoming, ctx);
    const nestedIf = elseNode.namedChildren.find(child => child.type === 'if_statement');
    if (nestedIf) return processStatement(nestedIf, incoming, ctx);
    const body = elseNode.namedChildren.find(child => child.type === 'statements');
    if (body) return processBlock(body, incoming, ctx);
    return emptyResult(incoming);
  }

  function processIf(node, incoming, ctx) {
    const file = ctx.file;
    const branchId = stableIdFor(file, node);
    connect(incoming, branchId);
    const thenBody = node.namedChildren.find(child => child.type === 'statements') || null;
    const elseNode = direct(node, 'else');
    const thenResult = thenBody
      ? processBlock(thenBody, [{ id: branchId, type: 'TRUE' }], ctx)
      : emptyResult([{ id: branchId, type: 'TRUE' }]);
    const elseResult = elseNode
      ? processElse(node, elseNode, [{ id: branchId, type: 'FALSE' }], ctx)
      : emptyResult([{ id: branchId, type: 'FALSE' }]);
    return {
      normal: mergeNormal(thenResult, elseResult),
      breaks: [...thenResult.breaks, ...elseResult.breaks],
      continues: [...thenResult.continues, ...elseResult.continues],
      fallthrough: [...thenResult.fallthrough, ...elseResult.fallthrough],
      returns: [...(thenResult.returns || []), ...(elseResult.returns || [])],
      throws: [...(thenResult.throws || []), ...(elseResult.throws || [])],
    };
  }

  function processGuard(node, incoming, ctx) {
    const file = ctx.file;
    const branchId = stableIdFor(file, node);
    connect(incoming, branchId);
    const failureBody = node.namedChildren
      .filter(child => child.type === 'statements')
      .at(-1);
    const failure = failureBody
      ? processBlock(failureBody, [{ id: branchId, type: 'FALSE' }], ctx)
      : emptyResult([]);
    return {
      normal: [{ id: branchId, type: 'TRUE' }, ...failure.normal],
      breaks: failure.breaks,
      continues: failure.continues,
      fallthrough: failure.fallthrough,
      returns: failure.returns || [],
      throws: failure.throws || [],
    };
  }

  function processSwitch(node, incoming, ctx) {
    const file = ctx.file;
    const branchId = stableIdFor(file, node);
    connect(incoming, branchId);
    const normal = [];
    const breaks = [];
    const continues = [];
    const fallthrough = [];
    const returns = [];
    const throws = [];
    for (const arm of node.namedChildren.filter(child => child.type === 'switch_entry')) {
      const armId = stableIdFor(file, arm);
      const isDefault = /^\s*default\b/.test(arm.text);
      add(branchId, armId, isDefault ? 'OPTION_DEFAULT' : 'OPTION_CASE');
      const body = direct(arm, 'statements');
      const result = body
        ? processBlock(body, [{ id: armId, type: 'NEXT' }], ctx)
        : emptyResult([{ id: armId, type: 'NEXT' }]);
      normal.push(...result.normal);
      // break inside a switch leaves the switch; continue still targets the
      // enclosing loop and is propagated to it.
      normal.push(...result.breaks);
      continues.push(...result.continues);
      fallthrough.push(...result.fallthrough);
      returns.push(...(result.returns || []));
      throws.push(...(result.throws || []));
    }
    return { normal, breaks, continues, fallthrough, returns, throws };
  }

  function processLoop(node, incoming, ctx) {
    const file = ctx.file;
    const loopId = stableIdFor(file, node);
    connect(incoming, loopId);
    const body = node.namedChildren.find(child => child.type === 'statements') || null;
    const bodyResult = body
      ? processBlock(body, [{ id: loopId, type: 'TRUE' }], ctx)
      : emptyResult([{ id: loopId, type: 'TRUE' }]);
    // Normal body completion and continue both go to the loop header. The
    // header's FALSE edge is the loop's normal continuation.
    for (const item of [...bodyResult.normal, ...bodyResult.continues]) {
      add(item.id, loopId, 'NEXT', { orderBasis: 'loop-back-edge' });
    }
    return {
      normal: [{ id: loopId, type: 'FALSE' }, ...bodyResult.breaks],
      breaks: [],
      continues: [],
      fallthrough: bodyResult.fallthrough,
      returns: bodyResult.returns || [],
      throws: bodyResult.throws || [],
    };
  }

  function processDo(node, incoming, ctx) {
    const file = ctx.file;
    const body = direct(node, 'statements');
    const bodyResult = body ? processBlock(body, incoming, ctx) : emptyResult(incoming);
    const throwing = new Set();
    collectThrowingAnchors(body, file, throwing);
    const catchBlocks = node.namedChildren.filter(child => child.type === 'catch_block');
    const catchNormal = [];
    const breaks = [...bodyResult.breaks];
    const continues = [...bodyResult.continues];
    const fallthrough = [...bodyResult.fallthrough];
    const returns = [...(bodyResult.returns || [])];
    const throws = [...(bodyResult.throws || [])];
    for (const catchBlock of catchBlocks) {
      const catchBody = direct(catchBlock, 'statements');
      const catchIncoming = [...throwing].map(id => ({ id, type: 'CATCH' }));
      const result = catchBody
        ? processBlock(catchBody, catchIncoming, ctx)
        : emptyResult(catchIncoming);
      catchNormal.push(...result.normal);
      breaks.push(...result.breaks);
      continues.push(...result.continues);
      fallthrough.push(...result.fallthrough);
      returns.push(...(result.returns || []));
      throws.push(...(result.throws || []));
    }
    return {
      normal: mergeNormal(bodyResult, { normal: catchNormal }),
      breaks, continues, fallthrough,
      returns, throws,
    };
  }

  function processStatement(statement, incoming, ctx) {
    const file = ctx.file;
    if (!statement) return emptyResult(incoming);
    if (statement.type === 'statements') return processBlock(statement, incoming, ctx);
    if (statement.type === 'if_statement') return processIf(statement, incoming, ctx);
    if (statement.type === 'guard_statement') return processGuard(statement, incoming, ctx);
    if (statement.type === 'switch_statement') return processSwitch(statement, incoming, ctx);
    if (statement.type === 'do_statement') return processDo(statement, incoming, ctx);
    if (['for_statement', 'while_statement', 'repeat_while_statement'].includes(statement.type)) {
      return processLoop(statement, incoming, ctx);
    }
    if (statement.type === 'control_transfer_statement') {
      const keyword = firstWord(statement);
      if (keyword === 'break') return { normal: [], breaks: incoming, continues: [], fallthrough: [] };
      if (keyword === 'continue') return { normal: [], breaks: [], continues: incoming, fallthrough: [] };
      if (keyword === 'fallthrough') return { normal: [], breaks: [], continues: [], fallthrough: incoming };
      const id = stableIdFor(file, statement);
      connect(incoming, id);
      return {
        normal: [], breaks: [], continues: [], fallthrough: [],
        returns: keyword === 'return' ? [{ id, type: 'RETURN' }] : [],
        throws: keyword === 'throw' ? [{ id, type: 'THROW' }] : [],
      };
    }
    if (DECLARATION_TYPES.has(statement.type)) {
      // Nested declarations are separate CFG roots. A local binding is not an
      // executable control event, but its initializer call expression is.
      const events = [];
      if (statement.type === 'property_declaration' || statement.type === 'protocol_property_declaration') {
        const value = statement.childForFieldName('value');
        const source = value || statement.namedChildren.find(child => child.type === 'call_expression');
        topLevelEvents(source, file, events);
      }
      if (events.length === 0) return emptyResult(incoming);
      connect(incoming, events[0]);
      for (let index = 0; index + 1 < events.length; index += 1) add(events[index], events[index + 1], 'NEXT');
      return emptyResult(next([events.at(-1)]));
    }
    const events = [];
    if (isCall(statement) || statement.type === 'assignment') events.push(stableIdFor(file, statement));
    else topLevelEvents(statement, file, events);
    if (events.length === 0) return emptyResult(incoming);
    connect(incoming, events[0]);
    for (let index = 0; index + 1 < events.length; index += 1) add(events[index], events[index + 1], 'NEXT');
    return emptyResult(next([events.at(-1)]));
  }

  const roots = [];
  function collectRoots(node) {
    if (['function_declaration', 'init_declaration', 'deinit_declaration', 'subscript_declaration', 'protocol_function_declaration'].includes(node.type)) {
      const body = direct(node, 'function_body') || node.namedChildren.find(child => child.type === 'function_body');
      if (body) roots.push({ rootId: stableIdFor(file, node), body, closure: false });
    } else if (node.type === 'lambda_literal') {
      roots.push({ rootId: stableIdFor(file, node), body: node, closure: true });
    }
    for (const child of node.namedChildren) collectRoots(child);
  }
  collectRoots(tree.rootNode);

  for (const root of roots) {
    if (deferredClosureResults.has(root.rootId)) continue;
    const ctx = { file };
    const body = root.closure
      ? root.body.namedChildren.find(child => child.type === 'statements') || null
      : root.body;
    const incoming = [{ id: root.rootId, type: 'NEXT' }];
    if (!body) continue;
    const result = processBlock(body, incoming, ctx);
    if (result.normal.length > 0) {
      // No synthetic END node: normal exits have no outgoing flow edge.
    }
  }

  // Expression dataflow: direct calls passed as arguments to an outer call and
  // direct calls returned/assigned. These are structural AST relations, not
  // lexical name inference.
  function walkDataflow(node) {
    if (isCall(node)) {
      const outerId = stableIdFor(file, node);
      for (const suffix of node.namedChildren.filter(child => child.type === 'call_suffix')) {
        for (const args of suffix.namedChildren.filter(child => child.type === 'value_arguments')) {
          for (const argument of args.namedChildren.filter(child => child.type === 'value_argument')) {
            const calls = [];
            for (const child of argument.namedChildren) expressionCalls(child, file, calls);
            for (const callId of [...new Set(calls)]) add(outerId, callId, 'ARGUMENT_CALL');
          }
        }
      }
    } else if (node.type === 'control_transfer_statement' && firstWord(node) === 'return') {
      const returnId = stableIdFor(file, node);
      const calls = [];
      for (const child of node.namedChildren) expressionCalls(child, file, calls);
      for (const callId of [...new Set(calls)]) add(returnId, callId, 'RETURN_CALL');
    } else if (node.type === 'assignment') {
      const assignmentId = stableIdFor(file, node);
      const value = node.childForFieldName('result') || node.namedChildren.at(-1);
      const calls = [];
      expressionCalls(value, file, calls);
      for (const callId of [...new Set(calls)]) add(assignmentId, callId, 'ASSIGNMENT_CALL');
    }
    for (const child of node.namedChildren) walkDataflow(child);
  }
  walkDataflow(tree.rootNode);

  return edges;
}
