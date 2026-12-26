#!/usr/bin/env node
// Diagram-block projection stage over process-context/v1.
//
// This stage assigns stable, reusable axis identities:
//   kind=process      one per ProcessTrace / action hub
//   kind=function     a participating non-hub FunctionImplementation
//   kind=architecture path-derived directory hierarchy around participants
//
// It does not draw a sequence diagram. It produces the participant/block
// view-model that a deterministic sequence-view builder can consume.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import neo4j from 'neo4j-driver';

const VERSION = 'diagram-block/v1';
const CONTEXT_VERSION = 'process-context/v1';
const BLOCK_PREFIX = 'diagram-block/v1:';
const PROFILE_ID = 'diagram-block-profile/telegram-tt/v1';
const LARGE_FUNCTION_MIN_LINES = Number(process.env.DIAGRAM_BLOCK_LARGE_FUNCTION_LINES || 40);
const MAX_DETAIL_IDS = 40;

function readEnv() {
  return Object.fromEntries(
    fs.readFileSync('graph/.env', 'utf8')
      .split(/\r?\n/)
      .filter((line) => /^\s*[^#][^=]*=/.test(line))
      .map((line) => {
        const index = line.indexOf('=');
        return [
          line.slice(0, index).trim(),
          line.slice(index + 1).trim().replace(/^['"]|['"]$/g, ''),
        ];
      }),
  );
}

const env = readEnv();
const driver = neo4j.driver(
  env.NEO4J_URI,
  neo4j.auth.basic(env.NEO4J_USERNAME, env.NEO4J_PASSWORD),
  { connectionTimeout: 30_000 },
);
const session = driver.session({ database: env.NEO4J_DATABASE });
const builtAt = new Date().toISOString();
const buildId = crypto.randomUUID();
const plain = (value) => {
  if (neo4j.isInt(value)) return value.toNumber();
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]));
  }
  return value;
};
const run = async (query, params = {}) => {
  try {
    const result = await session.run(query, params, { timeout: 300_000 });
    return result.records.map((record) => {
      const row = {};
      for (const key of record.keys) row[String(key)] = plain(record.get(key));
      return row;
    });
  } catch (error) {
    error.message = `${error.message}\nQuery: ${query.replace(/\s+/g, ' ').slice(0, 500)}`;
    throw error;
  }
};
const uniqueSorted = (values) => [...new Set(values)].sort();
const posixPath = (value) => value.replace(/\\/g, '/');
const dirnameOf = (filePath) => path.posix.dirname(posixPath(filePath));
const basenameOf = (filePath) => path.posix.basename(posixPath(filePath));
const directoryAncestors = (filePath) => {
  const dir = dirnameOf(filePath);
  if (!dir || dir === '.') return [];
  const parts = dir.split('/');
  const result = [];
  for (let i = 1; i <= parts.length; i += 1) result.push(parts.slice(0, i).join('/'));
  return result;
};

try {
  const started = Date.now();
  const [contextState] = await run(`
    MATCH (s:Derived:ProcessContextState)
    WHERE s.ruleSetVersion = $version
    RETURN s.id AS id, s.snapshotId AS snapshotId, s.buildId AS contextBuildId,
           s.traceCount AS traceCount
    ORDER BY s.builtAt DESC
    LIMIT 1
  `, { version: CONTEXT_VERSION });
  if (!contextState) throw new Error('process-context/v1 state node is required before building blocks');
  const snapshotId = contextState.snapshotId;

  const traceRows = await run(`
    MATCH (p:Derived:ProcessTrace)
    RETURN p.id AS id, p.name AS name, p.hubStableId AS hubStableId,
           p.hubName AS hubName, p.hubPath AS hubPath, p.hubLine AS hubLine,
           p.snapshotId AS snapshotId
  `);
  const stepRows = await run(`
    MATCH (p:Derived:ProcessTrace)-[s:HAS_PROCESS_STEP]->(fn:Fn)
    WHERE s.role IN ['process-hub', 'jsx-handler', 'direct-callee']
    RETURN p.id AS traceId, s.role AS role, coalesce(s.candidate, false) AS candidate,
           fn.stableId AS functionId, fn.name AS functionName,
           fn.repoRelativePath AS functionPath, fn.startLine AS startLine,
           fn.endLine AS endLine
  `);

  const functions = new Map();
  for (const row of stepRows) {
    if (!functions.has(row.functionId)) {
      functions.set(row.functionId, {
        id: row.functionId,
        name: row.functionName || null,
        path: row.functionPath || null,
        startLine: row.startLine ?? null,
        endLine: row.endLine ?? null,
        lineSpan: row.startLine != null && row.endLine != null
          ? Math.max(0, row.endLine - row.startLine + 1) : null,
      });
    }
  }

  const traces = new Map(traceRows.map((row) => [row.id, row]));
  const hubBlockByFunction = new Map();
  const blocks = new Map();

  for (const trace of traceRows) {
    const fn = functions.get(trace.hubStableId);
    const blockId = `${BLOCK_PREFIX}process:${trace.hubStableId}`;
    hubBlockByFunction.set(trace.hubStableId, blockId);
    const existing = blocks.get(blockId);
    const base = {
      id: blockId,
      kind: 'process',
      name: trace.name || trace.hubName || trace.hubStableId,
      label: trace.name || trace.hubName || trace.hubStableId,
      hubStableId: trace.hubStableId,
      processTraceIds: [trace.id],
      evidenceStableId: trace.hubStableId,
      path: trace.hubPath || fn?.path || null,
      startLine: trace.hubLine ?? fn?.startLine ?? null,
      endLine: fn?.endLine ?? null,
      lineSpan: fn?.lineSpan ?? null,
      isLargeFunction: fn?.lineSpan != null && fn.lineSpan >= LARGE_FUNCTION_MIN_LINES,
      axisEligible: true,
    };
    blocks.set(blockId, existing ? {
      ...existing,
      processTraceIds: uniqueSorted([...existing.processTraceIds, trace.id]),
    } : base);
  }

  for (const fn of functions.values()) {
    if (hubBlockByFunction.has(fn.id)) continue;
    const blockId = `${BLOCK_PREFIX}function:${fn.id}`;
    const stem = fn.path ? basenameOf(fn.path) : null;
    const label = fn.name && fn.name !== 'ArrowFunction'
      ? fn.name
      : `${stem || 'function'}:${fn.startLine ?? '?'}`;
    const isLarge = fn.lineSpan != null && fn.lineSpan >= LARGE_FUNCTION_MIN_LINES;
    blocks.set(blockId, {
      id: blockId,
      kind: 'function',
      name: fn.name || '',
      label,
      functionStableId: fn.id,
      evidenceStableId: fn.id,
      path: fn.path,
      startLine: fn.startLine,
      endLine: fn.endLine,
      lineSpan: fn.lineSpan,
      isLargeFunction: isLarge,
      axisEligible: isLarge,
    });
  }

  const blockByFunction = new Map();
  for (const block of blocks.values()) {
    if (block.kind === 'process') blockByFunction.set(block.hubStableId, block.id);
    else if (block.kind === 'function') blockByFunction.set(block.functionStableId, block.id);
  }

  // Call-neighbourhood function blocks make deeper sequence views possible
  // without inventing view-local participants. These blocks are context
  // participants: they carry REPRESENTS/architecture links but do not claim
  // direct ProcessTrace participation unless they were original step targets.
  const callScopeDepth = Number(process.env.DIAGRAM_BLOCK_CALL_SCOPE_DEPTH || 2);
  const callScopeExpanded = new Set();
  let callScopeFrontier = [...blockByFunction.keys()];
  for (let depth = 1; depth <= callScopeDepth && callScopeFrontier.length; depth += 1) {
    const rows = await run(`
      MATCH (call:Call)
      WHERE call.parentFnStableId IN $ids
      MATCH (call)-[:CALLS|CALL]->(callee:FunctionImplementation)
      WHERE callee.repoRelativePath STARTS WITH 'src/'
        AND callee.startLine IS NOT NULL AND callee.endLine IS NOT NULL
      RETURN DISTINCT call.parentFnStableId AS callerId,
             callee.stableId AS calleeId, callee.name AS calleeName,
             callee.repoRelativePath AS calleePath,
             callee.startLine AS startLine, callee.endLine AS endLine
    `, { ids: callScopeFrontier });
    const nextFrontier = [];
    const nextSeen = new Set();
    for (const row of rows) {
      let fn = functions.get(row.calleeId);
      if (!fn) {
        fn = {
          id: row.calleeId,
          name: row.calleeName || null,
          path: row.calleePath || null,
          startLine: row.startLine ?? null,
          endLine: row.endLine ?? null,
          lineSpan: row.startLine != null && row.endLine != null
            ? Math.max(0, row.endLine - row.startLine + 1) : null,
        };
        functions.set(row.calleeId, fn);
      }
      if (!blockByFunction.has(row.calleeId)) {
        const blockId = `${BLOCK_PREFIX}function:${row.calleeId}`;
        const stem = fn.path ? basenameOf(fn.path) : null;
        const label = fn.name && fn.name !== 'ArrowFunction'
          ? fn.name
          : `${stem || 'function'}:${fn.startLine ?? '?'}`;
        const isLarge = fn.lineSpan != null && fn.lineSpan >= LARGE_FUNCTION_MIN_LINES;
        blocks.set(blockId, {
          id: blockId,
          kind: 'function',
          name: fn.name || '',
          label,
          functionStableId: fn.id,
          evidenceStableId: fn.id,
          path: fn.path,
          startLine: fn.startLine,
          endLine: fn.endLine,
          lineSpan: fn.lineSpan,
          isLargeFunction: isLarge,
          axisEligible: isLarge,
          callScopeDepth: depth,
          contextOnly: true,
          processCount: 0,
          shared: false,
        });
        blockByFunction.set(row.calleeId, blockId);
        if (depth < callScopeDepth && !callScopeExpanded.has(row.calleeId) && !nextSeen.has(row.calleeId)) {
          nextSeen.add(row.calleeId);
          nextFrontier.push(row.calleeId);
        }
      } else if (depth < callScopeDepth && !callScopeExpanded.has(row.calleeId)
        && !nextSeen.has(row.calleeId)) {
        nextSeen.add(row.calleeId);
        nextFrontier.push(row.calleeId);
      }
    }
    for (const id of callScopeFrontier) callScopeExpanded.add(id);
    callScopeFrontier = nextFrontier;
  }

  // Architecture blocks are path-derived, not asserted architecture truth.
  // Each participating function contributes its directory ancestors.
  const architectures = new Map();
  const architectureMembers = new Map();
  const architectureFunctions = new Map();
  const architectureDirect = new Map();
  const ensureArchitecture = (dir) => {
    if (!architectures.has(dir)) {
      const depth = dir.split('/').length;
      architectures.set(dir, {
        id: `${BLOCK_PREFIX}architecture:${dir}`,
        kind: 'architecture',
        name: dir,
        label: dir,
        path: dir,
        depth,
        evidenceStableId: null,
        axisEligible: true,
      });
    }
  };
  for (const block of blocks.values()) {
    if (!block.path) continue;
    for (const dir of dirnameOf(block.path).split('/').reduce((acc, part, index) => {
      acc.push((index === 0 ? part : `${acc[index - 1]}/${part}`));
      return acc;
    }, [])) {
      ensureArchitecture(dir);
    }
    const directDir = dirnameOf(block.path);
    const directList = architectureDirect.get(directDir) || [];
    directList.push(block.id);
    architectureDirect.set(directDir, directList);
  }
  for (const dir of architectures.keys()) {
    const parts = dir.split('/');
    if (parts.length > 1) ensureArchitecture(parts.slice(0, -1).join('/'));
  }

  const traceBlockRoles = new Map();
  const addTraceBlockRole = (traceId, blockId, role, candidate, functionId = null) => {
    const key = `${traceId}\u0001${blockId}`;
    let row = traceBlockRoles.get(key);
    if (!row) {
      row = { traceId, blockId, roles: new Set(), stepCount: 0, candidate: false, functionIds: new Set() };
      traceBlockRoles.set(key, row);
    }
    row.roles.add(role);
    row.stepCount += 1;
    if (candidate) row.candidate = true;
    if (functionId) row.functionIds.add(functionId);
  };

  for (const row of stepRows) {
    const blockId = blockByFunction.get(row.functionId);
    if (!blockId) throw new Error(`No block for function ${row.functionId}`);
    addTraceBlockRole(row.traceId, blockId, row.role, row.candidate, row.functionId);
  }

  // Architecture participation = union of participants of functions under it.
  for (const row of traceBlockRoles.values()) {
    for (const functionId of row.functionIds) {
      const fn = functions.get(functionId);
      if (!fn?.path) continue;
      for (const dir of directoryAncestors(fn.path)) {
        const key = `${row.traceId}\u0001${dir}`;
        let set = architectureMembers.get(key);
        if (!set) {
          set = new Set();
          architectureMembers.set(key, set);
        }
        for (const functionId2 of row.functionIds) set.add(functionId2);
        const functionsForDir = architectureFunctions.get(dir) || new Set();
        for (const functionId2 of row.functionIds) functionsForDir.add(functionId2);
        architectureFunctions.set(dir, functionsForDir);
      }
    }
  }

  const architectureMemberRows = [];
  const architectureProcessCounts = new Map();
  for (const [key, functionSet] of architectureMembers.entries()) {
    const [traceId, dir] = key.split('\u0001');
    const count = (architectureProcessCounts.get(dir) || new Set());
    count.add(traceId);
    architectureProcessCounts.set(dir, count);
    architectureMemberRows.push({
      traceId,
      blockId: architectures.get(dir).id,
      props: {
        roles: ['architecture'],
        stepCount: functionSet.size,
        functionCount: functionSet.size,
        candidate: true,
        derivedLayer: VERSION,
        snapshotId,
      },
    });
  }

  // Fill process/function/architecture metadata and shared flags.
  for (const block of blocks.values()) {
    const participants = new Set();
    for (const row of traceBlockRoles.values()) if (row.blockId === block.id) participants.add(row.traceId);
    block.processCount = participants.size;
    block.shared = participants.size > 1;
  }
  for (const [dir, block] of architectures.entries()) {
    const participants = architectureProcessCounts.get(dir) || new Set();
    block.processCount = participants.size;
    block.shared = participants.size > 1;
    block.functionCount = architectureFunctions.get(dir)?.size || 0;
    block.directFunctionCount = architectureDirect.get(dir)?.length || 0;
  }

  const allBlocks = [...blocks.values(), ...architectures.values()];
  const blockRows = allBlocks.map((block) => ({
    id: block.id,
    props: {
      id: block.id,
      kind: block.kind,
      name: block.name,
      label: block.label,
      path: block.path ?? null,
      depth: block.depth ?? null,
      startLine: block.startLine ?? null,
      endLine: block.endLine ?? null,
      lineSpan: block.lineSpan ?? null,
      isLargeFunction: block.isLargeFunction ?? false,
      axisEligible: block.axisEligible ?? true,
      evidenceStableId: block.evidenceStableId ?? null,
      hubStableId: block.hubStableId ?? null,
      functionStableId: block.functionStableId ?? null,
      processCount: block.processCount ?? 0,
      shared: block.shared ?? false,
      contextOnly: block.contextOnly ?? false,
      callScopeDepth: block.callScopeDepth ?? null,
      functionCount: block.functionCount ?? null,
      directFunctionCount: block.directFunctionCount ?? null,
      derivedLayer: VERSION,
      ruleSetVersion: VERSION,
      profileId: PROFILE_ID,
      contextRuleSetVersion: CONTEXT_VERSION,
      contextBuildId: contextState.buildId,
      snapshotId,
      buildId,
      builtAt,
      candidate: true,
    },
  }));

  const membershipRows = [...traceBlockRoles.values()].map((row) => ({
    traceId: row.traceId,
    blockId: row.blockId,
    props: {
      roles: uniqueSorted([...row.roles]),
      stepCount: row.stepCount,
      candidate: row.candidate,
      derivedLayer: VERSION,
      snapshotId,
    },
  }));
  for (const row of architectureMemberRows) membershipRows.push(row);

  // Parent -> child architecture hierarchy.
  const hierarchyRows = [];
  for (const [dir] of architectures.entries()) {
    const parts = dir.split('/');
    if (parts.length <= 1) continue;
    const parent = parts.slice(0, -1).join('/');
    const parentBlock = architectures.get(parent);
    if (!parentBlock) continue;
    hierarchyRows.push({
      parentId: parentBlock.id,
      childId: architectures.get(dir).id,
      derivedLayer: VERSION,
      snapshotId,
      candidate: true,
    });
  }
  // Direct directory -> function-block containment.
  const containsRows = [];
  for (const [dir, blockIds] of architectureDirect.entries()) {
    const arch = architectures.get(dir);
    if (!arch) continue;
    for (const childId of uniqueSorted(blockIds)) {
      containsRows.push({
        parentId: arch.id,
        childId,
        derivedLayer: VERSION,
        snapshotId,
        candidate: true,
      });
    }
  }

  const representRows = [];
  for (const block of blocks.values()) {
    if (block.kind === 'process') representRows.push({ blockId: block.id, targetId: block.processTraceIds[0], targetKind: 'ProcessTrace' });
    else if (block.kind === 'function') representRows.push({ blockId: block.id, targetId: block.functionStableId, targetKind: 'Fn' });
  }

  // --- Materialize the block namespace. -----------------------------------
  const signatureData = {
    version: VERSION,
    profileId: PROFILE_ID,
    snapshotId,
    largeFunctionMinLines: LARGE_FUNCTION_MIN_LINES,
    blocks: blockRows
      .map((row) => [row.id, row.props.kind, row.props.label, row.props.processCount, row.props.shared,
        row.props.isLargeFunction, row.props.axisEligible])
      .sort(),
    memberships: membershipRows
      .map((row) => [row.blockId, row.traceId, row.props.roles.join(','), row.props.stepCount, row.props.candidate])
      .sort(),
    hierarchy: hierarchyRows.map((row) => [row.parentId, row.childId]).sort(),
    contains: containsRows.map((row) => [row.parentId, row.childId]).sort(),
  };
  const signature = crypto.createHash('sha1').update(JSON.stringify(signatureData)).digest('hex');

  await run(`
    CREATE INDEX diagram_block_id IF NOT EXISTS
    FOR (n:DiagramBlock) ON (n.id)
  `);
  await run(`CALL db.awaitIndexes(300)`);
  await run(`MATCH (n:Derived:DiagramBlock) DETACH DELETE n`);
  await run(`
    MATCH (n:Derived:DiagramBlockState)
    WHERE n.ruleSetVersion = $version
    DETACH DELETE n
  `, { version: VERSION });

  for (let offset = 0; offset < blockRows.length; offset += 200) {
    await run(`
      UNWIND $rows AS row
      MERGE (b:Derived:DiagramBlock {id: row.id})
      SET b = row.props
    `, { rows: blockRows.slice(offset, offset + 200) });
  }

  for (let offset = 0; offset < membershipRows.length; offset += 500) {
    const batch = membershipRows.slice(offset, offset + 500);
    await run(`
      UNWIND $rows AS row
      MATCH (b:Derived:DiagramBlock {id: row.blockId})
      MATCH (p:Derived:ProcessTrace {id: row.traceId})
      MERGE (b)-[r:PARTICIPATES_IN {snapshotId: row.props.snapshotId}]->(p)
      SET r += row.props
    `, { rows: batch });
  }
  for (let offset = 0; offset < hierarchyRows.length; offset += 500) {
    await run(`
      UNWIND $rows AS row
      MATCH (a:Derived:DiagramBlock {id: row.parentId})
      MATCH (b:Derived:DiagramBlock {id: row.childId})
      MERGE (a)-[r:HAS_PART {snapshotId: row.snapshotId}]->(b)
      SET r += row
    `, { rows: hierarchyRows.slice(offset, offset + 500) });
  }
  for (let offset = 0; offset < containsRows.length; offset += 500) {
    await run(`
      UNWIND $rows AS row
      MATCH (a:Derived:DiagramBlock {id: row.parentId})
      MATCH (b:Derived:DiagramBlock {id: row.childId})
      MERGE (a)-[r:CONTAINS_BLOCK {snapshotId: row.snapshotId}]->(b)
      SET r += row
    `, { rows: containsRows.slice(offset, offset + 500) });
  }
  for (let offset = 0; offset < representRows.length; offset += 500) {
    const batch = representRows.slice(offset, offset + 500);
    const processBatch = batch.filter((row) => row.targetKind === 'ProcessTrace');
    const functionBatch = batch.filter((row) => row.targetKind === 'Fn');
    if (processBatch.length) {
      await run(`
        UNWIND $rows AS row
        MATCH (b:Derived:DiagramBlock {id: row.blockId})
        MATCH (target:Derived:ProcessTrace {id: row.targetId})
        MERGE (b)-[:REPRESENTS]->(target)
      `, { rows: processBatch });
    }
    if (functionBatch.length) {
      await run(`
        UNWIND $rows AS row
        MATCH (b:Derived:DiagramBlock {id: row.blockId})
        MATCH (target:Fn {stableId: row.targetId})
        MERGE (b)-[:REPRESENTS]->(target)
      `, { rows: functionBatch });
    }
  }

  const state = {
    id: `diagram-block/current:${VERSION}`,
    ruleSetVersion: VERSION,
    profileId: PROFILE_ID,
    contextRuleSetVersion: CONTEXT_VERSION,
    contextBuildId: contextState.buildId,
    snapshotId,
    buildId,
    builtAt,
    largeFunctionMinLines: LARGE_FUNCTION_MIN_LINES,
    blockCount: allBlocks.length,
    processBlockCount: allBlocks.filter((block) => block.kind === 'process').length,
    functionBlockCount: allBlocks.filter((block) => block.kind === 'function').length,
    architectureBlockCount: architectures.size,
    sharedBlockCount: allBlocks.filter((block) => block.shared).length,
    largeFunctionBlockCount: allBlocks.filter((block) => block.kind === 'function' && block.isLargeFunction).length,
    membershipCount: membershipRows.length,
    hierarchyCount: hierarchyRows.length,
    containsBlockCount: containsRows.length,
    signature,
  };
  await run(`
    MERGE (s:Derived:DiagramBlockState {id: $id})
    SET s = $state
  `, { id: state.id, state });

  const report = {
    ...state,
    topSharedBlocks: allBlocks
      .filter((block) => block.shared)
      .map((block) => ({
        id: block.id,
        kind: block.kind,
        name: block.name,
        path: block.path,
        processCount: block.processCount,
        functionCount: block.functionCount ?? null,
        directFunctionCount: block.directFunctionCount ?? null,
      }))
      .sort((left, right) => right.processCount - left.processCount
        || String(left.id).localeCompare(String(right.id)))
      .slice(0, 25),
    largeFunctionSamples: allBlocks
      .filter((block) => block.kind === 'function' && block.isLargeFunction)
      .map((block) => ({
        id: block.id,
        label: block.label,
        path: block.path,
        lineSpan: block.lineSpan,
        processCount: block.processCount,
      }))
      .sort((left, right) => right.lineSpan - left.lineSpan || String(left.id).localeCompare(String(right.id)))
      .slice(0, 20),
    elapsedMs: Date.now() - started,
  };
  fs.writeFileSync('tmp/diagram-block-build.json', `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} finally {
  await session.close();
  await driver.close();
}
