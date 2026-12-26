#!/usr/bin/env node
// Build a deterministic sequence-view model for a DiagramBlock from Neo4j.
//
// Scope of v1: a function block. The view expands its direct call graph to a
// bounded depth in lexical call-site order, and includes process context
// blocks that directly participate in the target function.
//
// Usage:
//   node dev/buildSequenceView.mjs --block-id <diagram-block-id> [--out view.json]
//   node dev/buildSequenceView.mjs --name updateUser [--out view.json]

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import neo4j from 'neo4j-driver';

export const SEQUENCE_VIEW_VERSION = 'sequence-view/v1';

function readEnv() {
  return Object.fromEntries(
    fs.readFileSync('graph/.env', 'utf8')
      .split(/\r?\n/)
      .filter((line) => /^\s*[^#][^=]*=/.test(line))
      .map((line) => {
        const index = line.indexOf('=');
        return [line.slice(0, index).trim(), line.slice(index + 1).trim().replace(/^['"]|['"]$/g, '')];
      }),
  );
}

const plain = (value) => {
  if (neo4j.isInt(value)) return value.toNumber();
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]));
  }
  return value;
};
const run = async (session, query, params = {}) => {
  const result = await session.run(query, params, { timeout: 180_000 });
  return result.records.map((record) => {
    const row = {};
    for (const key of record.keys) row[String(key)] = plain(record.get(key));
    return row;
  });
};
const sortedUnique = (values) => [...new Set(values)].sort();
const normalizeSyntax = (value) => (value || '').replace(/\s+/g, ' ').trim();
const posix = (value) => String(value || '').replace(/\\/g, '/');
const architectureIdForPath = (value) => (
  value ? `diagram-block/v1:architecture:${posix(value)}` : null
);
const makeSignature = (viewInput) => crypto.createHash('sha1')
  .update(JSON.stringify(viewInput)).digest('hex');

export async function resolveFunctionBlock(session, { blockId, name }) {
  let rows;
  if (blockId) {
    rows = await run(session, `
      MATCH (b:DiagramBlock {id: $value})
      RETURN b.id AS id, b.kind AS kind, b.name AS name, b.label AS label
    `, { value: blockId });
  } else if (name) {
    rows = await run(session, `
      MATCH (b:DiagramBlock {kind: 'function', name: $value})
      RETURN b.id AS id, b.kind AS kind, b.name AS name, b.label AS label
      ORDER BY b.id
    `, { value: name });
  } else {
    throw new Error('Pass --block-id or --name');
  }
  if (!rows.length) throw new Error(`No function block found for ${blockId || name}`);
  const functionRows = rows.filter((row) => row.kind === 'function');
  if (functionRows.length !== 1) {
    throw new Error(`Expected exactly one function block, got ${JSON.stringify(rows)}`);
  }
  return functionRows[0];
}

/**
 * Build the view using an already-open neo4j Session.
 * The returned object is deterministic for a fixed graph + options.
 */
export async function buildSequenceView(session, {
  targetBlockId,
  maxCallDepth = Number(process.env.SEQUENCE_VIEW_MAX_CALL_DEPTH || 2),
}) {
  if (!Number.isInteger(maxCallDepth) || maxCallDepth < 1 || maxCallDepth > 6) {
    throw new Error('maxCallDepth must be an integer from 1 to 6');
  }

  const [target] = await run(session, `
    MATCH (b:DiagramBlock {id: $id})
    OPTIONAL MATCH (b)-[:REPRESENTS]->(represented)
    RETURN b.id AS id, b.kind AS kind, b.name AS name, b.label AS label, b.path AS path,
           b.startLine AS startLine, b.endLine AS endLine, b.lineSpan AS lineSpan,
           b.shared AS shared, b.processCount AS processCount,
           b.contextOnly AS contextOnly, b.isLargeFunction AS isLargeFunction,
           b.axisEligible AS axisEligible, b.functionStableId AS functionStableId,
           b.snapshotId AS snapshotId, represented.id AS representedId,
           represented.hubStableId AS representedHubStableId
  `, { id: targetBlockId });
  if (!target) throw new Error(`No DiagramBlock for ${targetBlockId}`);
  if (target.kind !== 'function') {
    throw new Error(`sequence-view/v1 currently targets function blocks; got ${target.kind}`);
  }
  const rootFnId = target.functionStableId || target.representedId;
  const [blockState] = await run(session, `
    MATCH (s:Derived:DiagramBlockState)
    RETURN s.ruleSetVersion AS ruleSetVersion, s.signature AS signature,
           s.snapshotId AS snapshotId
  `);
  if (!blockState) throw new Error('DiagramBlockState is required');
  if (blockState.snapshotId !== target.snapshotId) {
    throw new Error('DiagramBlock target and block state snapshots differ');
  }

  // --- Process context: process blocks that directly participate in target.
  const callerRows = await run(session, `
    MATCH (b:DiagramBlock {id: $id})-[m:PARTICIPATES_IN]->(p:ProcessTrace)
    MATCH (pb:DiagramBlock {kind: 'process'})-[:REPRESENTS]->(p)
    OPTIONAL MATCH (call:Call)
    WHERE call.parentFnStableId = p.hubStableId
      AND call.name IS NOT NULL
      AND call.stableId IS NOT NULL
      AND NOT call.stableId STARTS WITH 'visual:'
      AND EXISTS {
        MATCH (call)-[:CALLS|CALL]->(:FunctionImplementation {stableId: $rootFnId})
      }
    RETURN pb.id AS blockId, pb.label AS label, pb.name AS name, pb.path AS path,
           pb.startLine AS startLine, pb.endLine AS endLine, pb.lineSpan AS lineSpan,
           pb.shared AS shared, pb.processCount AS processCount,
           pb.hubStableId AS hubStableId, m.roles AS roles,
           call.stableId AS callId, call.name AS callName, call.startLine AS callLine,
           call.startColumn AS callColumn, call.syntax AS callSyntax
  `, { id: targetBlockId, rootFnId });

  const callers = new Map();
  for (const row of callerRows) {
    let caller = callers.get(row.blockId);
    if (!caller) {
      caller = {
        blockId: row.blockId,
        kind: 'process',
        label: row.label || row.name || row.blockId,
        name: row.name || row.label || row.blockId,
        path: row.path,
        architecturePath: row.path ? path.posix.dirname(posix(row.path)) : null,
        architectureId: architectureIdForPath(row.path ? path.posix.dirname(posix(row.path)) : null),
        startLine: row.startLine,
        endLine: row.endLine,
        lineSpan: row.lineSpan,
        shared: Boolean(row.shared),
        processCount: row.processCount || 0,
        hubStableId: row.hubStableId,
        roles: new Set(),
        callSites: new Map(),
        section: 'process',
        role: 'caller-process',
      };
      callers.set(row.blockId, caller);
    }
    for (const role of row.roles || []) caller.roles.add(role);
    if (row.callId) {
      caller.callSites.set(row.callId, {
        callId: row.callId,
        callName: row.callName,
        line: row.callLine,
        column: row.callColumn,
        syntax: normalizeSyntax(row.callSyntax),
      });
    }
  }
  const sortedCallers = [...callers.values()]
    .map((caller) => ({ ...caller, roles: sortedUnique([...caller.roles]), callSites: [...caller.callSites.values()] }))
    .sort((left, right) => String(left.architecturePath).localeCompare(String(right.architecturePath))
      || String(left.label).localeCompare(String(right.label))
      || String(left.blockId).localeCompare(String(right.blockId)));

  // --- Bounded call graph expansion in lexical call-site order. -----------
  const functions = new Map();
  functions.set(rootFnId, {
    id: rootFnId,
    name: target.name,
    path: target.path,
    startLine: target.startLine,
    endLine: target.endLine,
    lineSpan: target.lineSpan,
  });
  const callsByCaller = new Map();
  const callAccumulator = new Map();
  let frontier = [rootFnId];
  const expanded = new Set();

  for (let depth = 0; depth < maxCallDepth && frontier.length; depth += 1) {
    const ids = frontier.filter((id) => !expanded.has(id));
    if (!ids.length) break;
    const rows = await run(session, `
      MATCH (call:Call)
      WHERE call.parentFnStableId IN $ids
        AND call.name IS NOT NULL
        AND call.startLine IS NOT NULL
        AND call.stableId IS NOT NULL
        AND NOT call.stableId STARTS WITH 'visual:'
      MATCH (call)-[rel:CALLS|CALL]->(callee:FunctionImplementation)
      RETURN call.parentFnStableId AS callerId,
             call.stableId AS callId, call.name AS callName,
             call.startLine AS callLine, call.startColumn AS callColumn,
             call.syntax AS callSyntax, call.repoRelativePath AS callPath,
             type(rel) AS relType, rel.resolution AS resolution,
             coalesce(rel.candidate, false) AS candidate,
             callee.stableId AS calleeId, callee.name AS calleeName,
             callee.repoRelativePath AS calleePath,
             callee.startLine AS calleeStartLine, callee.endLine AS calleeEndLine
    `, { ids });
    for (const row of rows) {
      if (!functions.has(row.calleeId)) {
        functions.set(row.calleeId, {
          id: row.calleeId,
          name: row.calleeName,
          path: row.calleePath,
          startLine: row.calleeStartLine,
          endLine: row.calleeEndLine,
          lineSpan: row.calleeStartLine != null && row.calleeEndLine != null
            ? Math.max(0, row.calleeEndLine - row.calleeStartLine + 1) : null,
        });
      }
      const key = [row.callerId, row.callId, row.calleeId].join('\u0001');
      let call = callAccumulator.get(key);
      if (!call) {
        call = {
          callerId: row.callerId,
          callId: row.callId,
          callName: row.callName,
          line: row.callLine,
          column: row.callColumn,
          path: row.callPath,
          syntax: normalizeSyntax(row.callSyntax),
          calleeId: row.calleeId,
          resolutions: new Set(),
          candidates: [],
        };
        callAccumulator.set(key, call);
      }
      if (row.resolution) call.resolutions.add(row.resolution);
      call.candidates.push(Boolean(row.candidate));
    }
    for (const id of ids) expanded.add(id);
    frontier = sortedUnique(rows.map((row) => row.calleeId).filter((id) => !expanded.has(id)));
  }

  for (const call of callAccumulator.values()) {
    const list = callsByCaller.get(call.callerId) || [];
    list.push({
      ...call,
      resolutions: sortedUnique([...call.resolutions]),
      candidate: call.candidates.length > 0 && call.candidates.every(Boolean),
    });
    callsByCaller.set(call.callerId, list);
  }
  for (const list of callsByCaller.values()) {
    list.sort((left, right) => (left.line ?? 1e9) - (right.line ?? 1e9)
      || (left.column ?? 1e9) - (right.column ?? 1e9)
      || String(left.callName).localeCompare(String(right.callName))
      || String(left.calleeId).localeCompare(String(right.calleeId)));
  }

  // --- Resolve function blocks and architecture grouping metadata. ---------
  const functionIds = [...functions.keys()].sort();
  const blockRows = await run(session, `
    MATCH (b:DiagramBlock {kind: 'function'})-[:REPRESENTS]->(f:Fn)
    WHERE f.stableId IN $ids
    RETURN f.stableId AS functionId, b.id AS blockId, b.label AS label, b.name AS name,
           b.path AS path, b.startLine AS startLine, b.endLine AS endLine,
           b.lineSpan AS lineSpan, b.shared AS shared, b.processCount AS processCount,
           b.contextOnly AS contextOnly, b.isLargeFunction AS isLargeFunction,
           b.axisEligible AS axisEligible
  `, { ids: functionIds });
  const blockByFunction = new Map(blockRows.map((row) => [row.functionId, row]));
  const missingBlocks = functionIds.filter((id) => !blockByFunction.has(id));
  if (missingBlocks.length) {
    throw new Error(`No DiagramBlock for callees: ${missingBlocks.join(', ')}`);
  }

  // --- Flatten a lexical call tree into ordered messages. -----------------
  const events = [];
  const firstSeen = new Map([[rootFnId, 0]]);
  let nextSeen = 1;
  const addSeen = (fnId) => {
    if (!firstSeen.has(fnId)) firstSeen.set(fnId, nextSeen++);
  };
  const visit = (fnId, depth, stack, prefix) => {
    const calls = callsByCaller.get(fnId) || [];
    calls.forEach((call, index) => {
      addSeen(call.calleeId);
      const number = `${prefix}${index + 1}`;
      events.push({
        kind: 'call',
        number,
        depth,
        fromBlockId: blockByFunction.get(fnId).blockId,
        toBlockId: blockByFunction.get(call.calleeId).blockId,
        callStableId: call.callId,
        callName: call.callName,
        label: call.syntax || `${call.callName}(…)`,
        sourcePath: call.path,
        sourceLine: call.line,
        sourceColumn: call.column,
        resolutionTypes: call.resolutions,
        candidate: call.candidate,
      });
      if (depth + 1 < maxCallDepth && !stack.has(call.calleeId)) {
        const nextStack = new Set(stack);
        nextStack.add(call.calleeId);
        visit(call.calleeId, depth + 1, nextStack, `${number}.`);
      }
      events.push({
        kind: 'return',
        number: null,
        depth,
        fromBlockId: blockByFunction.get(call.calleeId).blockId,
        toBlockId: blockByFunction.get(fnId).blockId,
        callStableId: call.callId,
        label: 'return',
        candidate: call.candidate,
      });
    });
  };
  visit(rootFnId, 0, new Set([rootFnId]), '');
  events.forEach((event, index) => { event.order = index + 1; });

  const entryEvents = [];
  for (const caller of sortedCallers) {
    const sites = [...caller.callSites].sort((left, right) => (left.line ?? 1e9) - (right.line ?? 1e9)
      || (left.column ?? 1e9) - (right.column ?? 1e9)
      || String(left.callId).localeCompare(String(right.callId)));
    if (!sites.length) {
      entryEvents.push({
        kind: 'entry',
        number: `E${entryEvents.length + 1}`,
        fromBlockId: caller.blockId,
        toBlockId: targetBlockId,
        callStableId: null,
        callName: target.label,
        label: `calls ${target.label}(…)`,
        sourcePath: caller.path,
        sourceLine: null,
        candidate: false,
      });
      continue;
    }
    for (const site of sites) {
      entryEvents.push({
        kind: 'entry',
        number: `E${entryEvents.length + 1}`,
        fromBlockId: caller.blockId,
        toBlockId: targetBlockId,
        callStableId: site.callId,
        callName: site.callName,
        label: site.syntax || `${site.callName}(…)`,
        sourcePath: caller.path,
        sourceLine: site.line,
        sourceColumn: site.column,
        candidate: false,
      });
    }
  }

  // --- Assemble ordered axes (caller processes, then function-cal lee scope).
  const processAxes = sortedCallers.map((caller) => ({
    blockId: caller.blockId,
    kind: 'process',
    section: 'process',
    role: 'caller-process',
    label: caller.label,
    name: caller.name,
    path: caller.path,
    architecturePath: caller.architecturePath,
    architectureId: caller.architectureId,
    startLine: caller.startLine,
    endLine: caller.endLine,
    lineSpan: caller.lineSpan,
    shared: caller.shared,
    processCount: caller.processCount,
    contextOnly: false,
    isLargeFunction: false,
    axisEligible: true,
    roles: caller.roles,
    firstSeen: null,
  }));
  const functionAxes = functionIds
    .map((fnId) => {
      const block = blockByFunction.get(fnId);
      const dir = block.path ? path.posix.dirname(posix(block.path)) : null;
      return {
        blockId: block.blockId,
        kind: 'function',
        section: 'function',
        role: fnId === rootFnId ? 'target-function' : 'callee-function',
        label: block.label || block.name || block.blockId,
        name: block.name || block.label || block.blockId,
        path: block.path,
        architecturePath: dir,
        architectureId: architectureIdForPath(dir),
        startLine: block.startLine,
        endLine: block.endLine,
        lineSpan: block.lineSpan,
        shared: Boolean(block.shared),
        processCount: block.processCount || 0,
        contextOnly: Boolean(block.contextOnly),
        isLargeFunction: Boolean(block.isLargeFunction),
        axisEligible: Boolean(block.axisEligible),
        roles: [fnId === rootFnId ? 'target' : 'callee'],
        firstSeen: firstSeen.get(fnId),
      };
    })
    .sort((left, right) => String(left.architecturePath).localeCompare(String(right.architecturePath))
      || left.firstSeen - right.firstSeen
      || String(left.blockId).localeCompare(String(right.blockId)));
  const axes = [...processAxes, ...functionAxes].map((axis, index) => ({ ...axis, index }));
  const groups = [];
  for (const axis of axes) {
    const last = groups[groups.length - 1];
    if (last && last.architectureId === axis.architectureId && last.section === axis.section) {
      last.axisIds.push(axis.blockId);
    } else {
      groups.push({
        architectureId: axis.architectureId,
        architecturePath: axis.architecturePath,
        section: axis.section,
        label: axis.architecturePath || '(no path)',
        axisIds: [axis.blockId],
      });
    }
  }

  const canonicalView = {
    viewVersion: SEQUENCE_VIEW_VERSION,
    profileId: 'sequence-view-profile/function-call-tree/v1',
    target: {
      blockId: targetBlockId,
      functionStableId: rootFnId,
      name: target.name,
      label: target.label,
      kind: target.kind,
      path: target.path,
      startLine: target.startLine,
      endLine: target.endLine,
      lineSpan: target.lineSpan,
      processCount: target.processCount,
      shared: Boolean(target.shared),
    },
    context: {
      snapshotId: target.snapshotId,
      contextRuleSetVersion: 'process-context/v1',
      blockRuleSetVersion: blockState.ruleSetVersion,
      blockSignature: blockState.signature,
      maxCallDepth,
      orderBasis: 'lexical-call-site-order',
      entryOrderBasis: 'architecture-path-then-label-then-line',
      dynamicOrderAsserted: false,
    },
    axes,
    groups,
    entries: entryEvents,
    events,
    summary: {
      processAxes: processAxes.length,
      functionAxes: functionAxes.length,
      entryEvents: entryEvents.length,
      callEvents: events.filter((event) => event.kind === 'call').length,
      returnEvents: events.filter((event) => event.kind === 'return').length,
    },
  };
  const signature = makeSignature(canonicalView);
  return { ...canonicalView, viewId: `${SEQUENCE_VIEW_VERSION}:${signature.slice(0, 16)}`, signature };
}

async function main() {
  const args = process.argv.slice(2);
  const valueOf = (flag) => {
    const index = args.indexOf(flag);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const blockId = valueOf('--block-id');
  const name = valueOf('--name');
  const out = valueOf('--out');
  const maxCallDepth = Number(valueOf('--max-call-depth') ?? process.env.SEQUENCE_VIEW_MAX_CALL_DEPTH ?? 2);
  const env = readEnv();
  const driver = neo4j.driver(env.NEO4J_URI, neo4j.auth.basic(env.NEO4J_USERNAME, env.NEO4J_PASSWORD), { connectionTimeout: 30_000 });
  const session = driver.session({ database: env.NEO4J_DATABASE });
  try {
    const resolved = await resolveFunctionBlock(session, { blockId, name });
    const view = await buildSequenceView(session, { targetBlockId: resolved.id, maxCallDepth });
    const json = `${JSON.stringify(view, null, 2)}\n`;
    if (out) fs.writeFileSync(out, json, 'utf8');
    else process.stdout.write(json);
    console.error(`[sequence-view] ${view.viewId} axes=${view.axes.length} entries=${view.entries.length} events=${view.events.length}`);
  } finally {
    await session.close();
    await driver.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/(.:)/, '$1'))) {
  main().catch((error) => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  });
}
