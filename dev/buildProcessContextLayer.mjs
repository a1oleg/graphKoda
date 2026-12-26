#!/usr/bin/env node
// Derived process-context layer over the syntax extractor's fact graph.
//
// This is intentionally not a second syntax extractor. It reads only graph
// facts (no source files) and materializes a separate, versioned view:
//   (:Derived:ProcessTrace)
//     -[:HAS_PROCESS_STEP {stepId, role, index, ...}]-> base graph nodes
//     -[:OVERLAPS_WITH {overlapId, kind, ...}]-> (:ProcessTrace)
//     -[:DEPENDS_ON {dependencyId, kind, ...}]-> (:ProcessTrace)
//
// v1 derives process traces from registered literal-key handlers that are
// reachable from JSX event properties or from a dynamic literal-key dispatch
// candidate. Structural overlaps are shared JSX handler functions; direct
// dependencies are calls from one process hub to another registered hub.

import crypto from 'node:crypto';
import fs from 'node:fs';
import neo4j from 'neo4j-driver';

const VERSION = 'process-context/v1';
const TRACE_PREFIX = 'process-context/v1:trace:';
const STEP_PREFIX = 'process-context/v1:step:';
const OVERLAP_PREFIX = 'process-context/v1:overlap:';
const DEPENDS_PREFIX = 'process-context/v1:depends:';
const MAX_DETAIL_IDS = 40;
// Profile for the main application process registry. The syntax extractor
// stays generic (literal-key callback registrations); only this derived layer
// selects the action bus as the "main processes" profile. Override with
// PROCESS_REGISTRATION_NAMES for another codebase.
const PROCESS_REGISTRATION_NAMES = new Set(
  (process.env.PROCESS_REGISTRATION_NAMES || 'addActionHandler')
    .split(',').map((name) => name.trim()).filter(Boolean),
);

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

async function run(query, params = {}) {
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
}

const sum = (items) => items.reduce((total, item) => total + item, 0);
const sortedUnique = (items) => [...new Set(items)].sort();

try {
  const started = Date.now();
  const [countsRow] = await run(`MATCH (n) WHERE NOT n:Derived RETURN count(n) AS nodes`);
  const [relCountsRow] = await run(`
    MATCH ()-[r]->()
    WHERE r.derivedLayer IS NULL
    RETURN count(r) AS relationships
  `);
  const graphCounts = {
    nodes: countsRow.nodes,
    relationships: relCountsRow.relationships,
  };
  const snapshotId = crypto.createHash('sha1')
    .update(`${VERSION}|${graphCounts.nodes}|${graphCounts.relationships}`)
    .digest('hex').slice(0, 16);

  // --- 1. Read the public graph primitives that define v1 traces. ---------

  const propRows = await run(`
    MATCH (p:JsxPropertyValue)
    WHERE p.name STARTS WITH 'on'
    MATCH (p)-[:VALUE_FROM]->(v)
    OPTIONAL MATCH (v)-[:RESOLVES_TO]->(t)
    OPTIONAL MATCH (t)-[:VALUE_FROM]->(df:FunctionImplementation)
    OPTIONAL MATCH (t)-[:VALUE_FROM]->(wc:Call)-[:HAS_ARGUMENT]->(wf:FunctionImplementation)
    WITH p, coalesce(
      CASE WHEN v:FunctionImplementation THEN v END,
      CASE WHEN t:FunctionImplementation THEN t END,
      df, wf
    ) AS fn
    WHERE fn IS NOT NULL
    RETURN p.stableId AS propId, p.name AS event,
           p.repoRelativePath AS propPath, p.startLine AS propLine,
           fn.stableId AS handlerId, fn.name AS handlerName,
           fn.repoRelativePath AS handlerPath, fn.startLine AS handlerLine
  `);

  const registrationRows = await run(`
    MATCH (reg:Call)-[r:REGISTERS_HANDLER]->(hub:FunctionImplementation)
    RETURN reg.stableId AS registrationStableId,
           reg.name AS registrationName,
           hub.stableId AS hubId,
           hub.name AS hubName,
           hub.repoRelativePath AS hubPath,
           hub.startLine AS hubLine,
           r.key AS key,
           r.resolution AS resolution
  `);

  const inboundDispatchRows = await run(`
    MATCH (call:Call)-[r:CALLS]->(hub:FunctionImplementation)
    WHERE r.resolution = 'literal-key-registered-handler-candidate'
    RETURN hub.stableId AS hubId, count(*) AS calls,
           count(DISTINCT r.key) AS keys
  `);

  const jsxHandlers = new Map();
  const propsById = new Map();
  for (const row of propRows) {
    let info = jsxHandlers.get(row.handlerId);
    if (!info) {
      info = {
        id: row.handlerId,
        name: row.handlerName,
        path: row.handlerPath,
        line: row.handlerLine,
        props: new Map(),
      };
      jsxHandlers.set(row.handlerId, info);
    }
    info.props.set(row.propId, {
      id: row.propId,
      name: row.event,
      path: row.propPath,
      line: row.propLine,
    });
    propsById.set(row.propId, info.props.get(row.propId));
  }
  const jsxHandlerIds = [...jsxHandlers.keys()].sort();

  const registrationsByHub = new Map();
  for (const row of registrationRows) {
    if (!PROCESS_REGISTRATION_NAMES.has(row.registrationName)) continue;
    let info = registrationsByHub.get(row.hubId);
    if (!info) {
      info = {
        hubId: row.hubId,
        hubName: row.hubName,
        hubPath: row.hubPath,
        hubLine: row.hubLine,
        keys: new Set(),
        registrationStableIds: new Set(),
        registrationNames: new Set(),
      };
      registrationsByHub.set(row.hubId, info);
    }
    if (row.key) info.keys.add(row.key);
    info.registrationStableIds.add(row.registrationStableId);
    if (row.registrationName) info.registrationNames.add(row.registrationName);
  }

  const inboundDispatchByHub = new Map(inboundDispatchRows.map((row) => [row.hubId, row]));

  // All calls owned by a resolved JSX handler function.
  const jsxCallRows = jsxHandlerIds.length ? await run(`
    MATCH (call:Call)
    WHERE call.parentFnStableId IN $handlerIds
    MATCH (call)-[:CALLS|CALL]->(hub:FunctionImplementation)
    RETURN call.parentFnStableId AS handlerId, hub.stableId AS hubId,
           count(DISTINCT call) AS calls
  `, { handlerIds: jsxHandlerIds }) : [];

  const jsxHandlersByHub = new Map();
  for (const row of jsxCallRows) {
    if (!registrationsByHub.has(row.hubId)) continue;
    let handlers = jsxHandlersByHub.get(row.hubId);
    if (!handlers) handlers = new Map();
    handlers.set(row.handlerId, (handlers.get(row.handlerId) || 0) + row.calls);
    jsxHandlersByHub.set(row.hubId, handlers);
  }

  const traceHubIds = sortedUnique([
    ...jsxHandlersByHub.keys(),
    ...inboundDispatchByHub.keys(),
  ].filter((hubId) => registrationsByHub.has(hubId)));
  const traceIdByHub = new Map(traceHubIds.map((hubId) => [hubId, `${TRACE_PREFIX}${hubId}`]));
  const traceHubSet = new Set(traceHubIds);

  // Direct calls made from a trace hub's function body.
  const directCallRows = traceHubIds.length ? await run(`
    MATCH (call:Call)
    WHERE call.parentFnStableId IN $hubIds
    MATCH (call)-[rel:CALLS|CALL]->(callee:FunctionImplementation)
    RETURN call.parentFnStableId AS hubId,
           call.stableId AS callId,
           call.name AS callName,
           call.startLine AS callLine,
           callee.stableId AS calleeId,
           callee.name AS calleeName,
           callee.repoRelativePath AS calleePath,
           callee.startLine AS calleeLine,
           rel.resolution AS resolution,
           coalesce(rel.candidate, false) AS candidate
  `, { hubIds: traceHubIds }) : [];

  // --- 2. Build derived nodes, steps and edges in memory. -----------------

  const traceRows = [];
  const stepRows = [];
  const overlapMap = new Map();
  const dependencyMap = new Map();

  const directByHub = new Map();
  for (const row of directCallRows) {
    let perHub = directByHub.get(row.hubId);
    if (!perHub) perHub = new Map();
    let item = perHub.get(row.calleeId);
    if (!item) {
      item = {
        calleeId: row.calleeId,
        calleeName: row.calleeName,
        calleePath: row.calleePath,
        calleeLine: row.calleeLine,
        calls: [],
        resolutions: new Set(),
        candidates: [],
      };
      perHub.set(row.calleeId, item);
    }
    if (!item.calls.includes(row.callId)) item.calls.push(row.callId);
    if (row.resolution) item.resolutions.add(row.resolution);
    item.candidates.push(Boolean(row.candidate));
    directByHub.set(row.hubId, perHub);
  }

  for (const hubId of traceHubIds) {
    const registration = registrationsByHub.get(hubId);
    const handlers = jsxHandlersByHub.get(hubId) || new Map();
    const inbound = inboundDispatchByHub.get(hubId);
    const keys = sortedUnique([...registration.keys].map((key) => key.replace(/^'|'$/g, '')));
    const traceId = traceIdByHub.get(hubId);
    const propIds = new Set();
    const events = new Set();
    for (const handlerId of handlers.keys()) {
      const handler = jsxHandlers.get(handlerId);
      for (const prop of handler?.props.values() || []) {
        propIds.add(prop.id);
        events.add(prop.name);
      }
    }
    traceRows.push({
      id: traceId,
      props: {
        id: traceId,
        name: keys[0] || registration.hubName || hubId,
        actionKeys: keys,
        hubStableId: hubId,
        hubName: registration.hubName,
        hubPath: registration.hubPath,
        hubLine: registration.hubLine,
        registrationStableIds: sortedUnique([...registration.registrationStableIds]),
        registrationNames: sortedUnique([...registration.registrationNames]),
        derivedLayer: VERSION,
        ruleSetVersion: VERSION,
        buildId,
        snapshotId,
        builtAt,
        candidate: true,
        status: 'derived-candidate',
        hasJsxInitiators: handlers.size > 0,
        jsxHandlerCount: handlers.size,
        jsxPropertyCount: propIds.size,
        eventNames: sortedUnique([...events]),
        inboundDispatchCallCount: inbound?.calls || 0,
        inboundDispatchKeyCount: inbound?.keys || 0,
        directCalleeCount: directByHub.get(hubId)?.size || 0,
      },
    });

    const addStep = (role, targetId, extra = {}) => {
      const stepId = `${STEP_PREFIX}${traceId}|${role}|${targetId}`;
      stepRows.push({
        stepId,
        traceId,
        targetId,
        props: {
          stepId,
          role,
          derivedLayer: VERSION,
          ruleSetVersion: VERSION,
          buildId,
          snapshotId,
          ...extra,
        },
      });
    };

    addStep('process-hub', hubId, { index: 0, label: registration.hubName || null });
    let stepIndex = 1;
    for (const handlerId of [...handlers.keys()].sort()) {
      const handler = jsxHandlers.get(handlerId);
      addStep('jsx-handler', handlerId, {
        index: stepIndex++,
        label: handler.name || null,
        eventNames: sortedUnique([...handler.props.values()].map((prop) => prop.name)),
        jsxPropertyCount: handler.props.size,
      });
    }
    for (const propId of [...propIds].sort()) {
      const prop = propsById.get(propId);
      addStep('jsx-property', propId, {
        index: stepIndex++,
        label: prop?.name || null,
        event: prop?.name || null,
      });
    }
    for (const [calleeId, item] of [...(directByHub.get(hubId) || new Map()).entries()].sort()) {
      addStep('direct-callee', calleeId, {
        index: stepIndex++,
        label: item.calleeName || null,
        callCount: item.calls.length,
        callStableIds: item.calls.slice(0, MAX_DETAIL_IDS),
        resolutions: sortedUnique([...item.resolutions]),
        candidate: item.candidates.every(Boolean),
      });
      if (!traceHubSet.has(calleeId) || calleeId === hubId) continue;
      const from = traceIdByHub.get(hubId);
      const to = traceIdByHub.get(calleeId);
      const dependencyId = `${DEPENDS_PREFIX}${from}|${to}`;
      const existing = dependencyMap.get(dependencyId);
      const target = existing || {
        dependencyId,
        from,
        to,
        kind: 'calls-process-hub',
        callStableIds: [],
        resolutions: new Set(),
        candidates: [],
      };
      target.callStableIds.push(...item.calls);
      for (const resolution of item.resolutions) target.resolutions.add(resolution);
      target.candidates.push(...item.candidates);
      dependencyMap.set(dependencyId, target);
    }
  }

  // Structural overlaps: a JSX handler function that reaches two process hubs.
  const hubsByHandler = new Map();
  for (const [hubId, handlers] of jsxHandlersByHub.entries()) {
    for (const handlerId of handlers.keys()) {
      let list = hubsByHandler.get(handlerId);
      if (!list) list = [];
      list.push(hubId);
      hubsByHandler.set(handlerId, list);
    }
  }
  for (const [handlerId, hubs] of hubsByHandler.entries()) {
    const uniqueHubs = sortedUnique(hubs);
    for (let i = 0; i < uniqueHubs.length; i += 1) {
      for (let j = i + 1; j < uniqueHubs.length; j += 1) {
        const a = traceIdByHub.get(uniqueHubs[i]);
        const b = traceIdByHub.get(uniqueHubs[j]);
        if (!a || !b) continue;
        const left = a < b ? a : b;
        const right = a < b ? b : a;
        const overlapId = `${OVERLAP_PREFIX}${left}|${right}`;
        let overlap = overlapMap.get(overlapId);
        if (!overlap) {
          overlap = { overlapId, from: left, to: right, kind: 'shared-jsx-handler', handlerIds: [] };
          overlapMap.set(overlapId, overlap);
        }
        overlap.handlerIds.push(handlerId);
      }
    }
  }

  const overlapRows = [...overlapMap.values()].map((overlap) => ({
    ...overlap,
    handlerIds: sortedUnique(overlap.handlerIds),
  }));
  const dependencyRows = [...dependencyMap.values()].map((dependency) => ({
    ...dependency,
    callStableIds: sortedUnique(dependency.callStableIds),
    resolutions: sortedUnique([...dependency.resolutions]),
  }));
  console.error(
    `[process-context] traces=${traceRows.length} steps=${stepRows.length}`
    + ` overlaps=${overlapRows.length} dependencies=${dependencyRows.length}`,
  );

  // --- 3. Materialize into the separate Derived namespace. ----------------

  await run(`MATCH (n:Derived:ProcessTrace) DETACH DELETE n`);
  await run(`
    MATCH ()-[r:HAS_PROCESS_STEP|OVERLAPS_WITH|DEPENDS_ON]->()
    WHERE r.derivedLayer = $version
    DELETE r
  `, { version: VERSION });
  await run(`
    MATCH (n:Derived:ProcessContextState)
    WHERE n.ruleSetVersion = $version
    DETACH DELETE n
  `, { version: VERSION });

  // The extractor's stableId indexes are label-specific. Ensure lookups used
  // by the derived layer are indexed too; otherwise a MATCH by stableId inside
  // UNWIND falls back to a full graph scan for every row.
  await run(`CREATE INDEX process_context_trace_id IF NOT EXISTS FOR (n:ProcessTrace) ON (n.id)`);
  await run(`CREATE INDEX process_context_jsx_property_stable_id IF NOT EXISTS FOR (n:JsxPropertyValue) ON (n.stableId)`);
  await run(`CALL db.awaitIndexes(300)`);

  for (let offset = 0; offset < traceRows.length; offset += 200) {
    const batch = traceRows.slice(offset, offset + 200);
    await run(`
      UNWIND $rows AS row
      MERGE (p:Derived:ProcessTrace {id: row.id})
      SET p = row.props
    `, { rows: batch });
  }
  const functionStepRows = stepRows.filter((row) => row.props.role !== 'jsx-property');
  const propertyStepRows = stepRows.filter((row) => row.props.role === 'jsx-property');
  for (let offset = 0; offset < functionStepRows.length; offset += 500) {
    const batch = functionStepRows.slice(offset, offset + 500);
    await run(`
      UNWIND $rows AS row
      MATCH (p:Derived:ProcessTrace {id: row.traceId})
      MATCH (target:Fn {stableId: row.targetId})
      MERGE (p)-[r:HAS_PROCESS_STEP {stepId: row.stepId}]->(target)
      SET r += row.props
    `, { rows: batch });
  }
  for (let offset = 0; offset < propertyStepRows.length; offset += 500) {
    const batch = propertyStepRows.slice(offset, offset + 500);
    await run(`
      UNWIND $rows AS row
      MATCH (p:Derived:ProcessTrace {id: row.traceId})
      MATCH (target:JsxPropertyValue {stableId: row.targetId})
      MERGE (p)-[r:HAS_PROCESS_STEP {stepId: row.stepId}]->(target)
      SET r += row.props
    `, { rows: batch });
  }
  for (let offset = 0; offset < overlapRows.length; offset += 500) {
    const batch = overlapRows.slice(offset, offset + 500).map((overlap) => ({
      overlapId: overlap.overlapId,
      from: overlap.from,
      to: overlap.to,
      props: {
        overlapId: overlap.overlapId,
        kind: overlap.kind,
        derivedLayer: VERSION,
        ruleSetVersion: VERSION,
        buildId,
        snapshotId,
        handlerIds: overlap.handlerIds.slice(0, MAX_DETAIL_IDS),
        sharedHandlerCount: overlap.handlerIds.length,
        candidate: true,
      },
    }));
    await run(`
      UNWIND $rows AS row
      MATCH (a:Derived:ProcessTrace {id: row.from})
      MATCH (b:Derived:ProcessTrace {id: row.to})
      MERGE (a)-[r:OVERLAPS_WITH {overlapId: row.overlapId}]->(b)
      SET r += row.props
    `, { rows: batch });
  }
  for (let offset = 0; offset < dependencyRows.length; offset += 500) {
    const batch = dependencyRows.slice(offset, offset + 500).map((dependency) => ({
      dependencyId: dependency.dependencyId,
      from: dependency.from,
      to: dependency.to,
      props: {
        dependencyId: dependency.dependencyId,
        kind: dependency.kind,
        derivedLayer: VERSION,
        ruleSetVersion: VERSION,
        buildId,
        snapshotId,
        callStableIds: dependency.callStableIds.slice(0, MAX_DETAIL_IDS),
        callCount: dependency.callStableIds.length,
        resolutions: dependency.resolutions,
        candidate: dependency.candidates.every(Boolean),
      },
    }));
    await run(`
      UNWIND $rows AS row
      MATCH (a:Derived:ProcessTrace {id: row.from})
      MATCH (b:Derived:ProcessTrace {id: row.to})
      MERGE (a)-[r:DEPENDS_ON {dependencyId: row.dependencyId}]->(b)
      SET r += row.props
    `, { rows: batch });
  }

  const state = {
    id: `process-context/current:${VERSION}`,
    ruleSetVersion: VERSION,
    buildId,
    snapshotId,
    builtAt,
    graphNodeCount: graphCounts.nodes,
    graphRelationshipCount: graphCounts.relationships,
    traceCount: traceRows.length,
    stepCount: stepRows.length,
    overlapCount: overlapRows.length,
    dependencyCount: dependencyRows.length,
    jsxHandlerCount: jsxHandlerIds.length,
    jsxPropertyResolutionCount: propRows.length,
    registeredHubCount: registrationsByHub.size,
    dispatchTargetHubCount: inboundDispatchByHub.size,
  };
  await run(`
    MERGE (s:Derived:ProcessContextState {id: $id})
    SET s = $state
  `, { id: state.id, state });

  const report = {
    ...state,
    topTraces: traceRows
      .map((row) => ({
        id: row.id,
        name: row.props.name,
        keys: row.props.actionKeys,
        jsxHandlers: row.props.jsxHandlerCount,
        jsxProperties: row.props.jsxPropertyCount,
        directCallees: row.props.directCalleeCount,
      }))
      .sort((left, right) => right.jsxHandlers - left.jsxHandlers)
      .slice(0, 20),
    topOverlaps: overlapRows
      .map((row) => ({
        overlapId: row.overlapId,
        from: row.from,
        to: row.to,
        sharedHandlerCount: row.handlerIds.length,
      }))
      .sort((left, right) => right.sharedHandlerCount - left.sharedHandlerCount)
      .slice(0, 20),
    topDependencies: dependencyRows
      .map((row) => ({
        dependencyId: row.dependencyId,
        from: row.from,
        to: row.to,
        callCount: row.callStableIds.length,
        resolutions: row.resolutions,
      }))
      .sort((left, right) => right.callCount - left.callCount)
      .slice(0, 20),
    elapsedMs: Date.now() - started,
  };
  fs.writeFileSync(
    'tmp/process-context-layer-build.json',
    `${JSON.stringify(report, null, 2)}\n`,
    'utf8',
  );
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} finally {
  await session.close();
  await driver.close();
}
