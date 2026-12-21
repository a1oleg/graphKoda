#!/usr/bin/env node
// Generic, context-sensitive traversal of field effects produced by a function.
//
// The traversal uses only graph primitives:
//   function -RETURNS_VALUE-> value
//   call -CALLS-> function
//   call -HAS_ARGUMENT-> argument -BINDS_TO_PARAMETER-> parameter
//   reference -RESOLVES_TO-> declaration -VALUE_FROM-> value
//   object -HAS_PROPERTY-> property-value
//   object -SPREADS_FROM-> spread-value
//   object -CONSTRUCTS_MEMBER-> member declaration
//
// A field effect is a path of field slots (for example users.byId.[userId])
// ending in members reconstructed by an ObjectConstruction. Candidate flags
// distinguish direct propagation from call-argument/spread guesses.
//
// Usage:
//   node dev/traceFieldEffects.mjs <function-stableId> [--json] [--all]

import fs from 'node:fs';
import neo4j from 'neo4j-driver';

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

const args = process.argv.slice(2);
const fnStableId = args.find((arg) => !arg.startsWith('--'));
const jsonOutput = args.includes('--json');
const showAllFields = args.includes('--all');
if (!fnStableId) {
  console.error('Usage: node dev/traceFieldEffects.mjs <function-stableId> [--json] [--all]');
  process.exit(1);
}

const maxStates = Number(process.env.TRACE_FIELD_MAX_STATES || 20_000);
const maxPathLength = Number(process.env.TRACE_FIELD_MAX_PATH || 10);
const maxDepth = Number(process.env.TRACE_FIELD_MAX_DEPTH || 80);

const env = readEnv();
const driver = neo4j.driver(
  env.NEO4J_URI,
  neo4j.auth.basic(env.NEO4J_USERNAME, env.NEO4J_PASSWORD),
  { connectionTimeout: 30_000 },
);
const session = driver.session({ database: env.NEO4J_DATABASE });
const plain = (value) => {
  if (neo4j.isInt(value)) return value.toNumber();
  if (Array.isArray(value)) return value.map(plain);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, plain(item)]));
  }
  return value;
};
const run = async (query, params = {}) => (
  (await session.run(query, params, { timeout: 120_000 })).records
);

const nodeCache = new Map();
const outgoingCache = new Map();

async function getNode(id) {
  if (!nodeCache.has(id)) {
    const rows = await run(
      `MATCH (n {stableId: $id})
       RETURN labels(n) AS labels, n.name AS name, n.startLine AS line,
              n.repoRelativePath AS path, n.declarationKind AS declarationKind`,
      { id },
    );
    nodeCache.set(id, rows.length
      ? {
        id,
        labels: rows[0].get('labels'),
        name: rows[0].get('name'),
        line: plain(rows[0].get('line')),
        path: rows[0].get('path'),
        declarationKind: rows[0].get('declarationKind'),
      }
      : null);
  }
  return nodeCache.get(id);
}

async function getOutgoing(id) {
  if (!outgoingCache.has(id)) {
    const rows = await run(
      `MATCH (n {stableId: $id})-[r]->(m)
       RETURN type(r) AS type, properties(r) AS props, m.stableId AS to,
              labels(m) AS labels, m.name AS name, m.startLine AS line,
              m.repoRelativePath AS path`,
      { id },
    );
    outgoingCache.set(id, rows.map((row) => ({
      type: row.get('type'),
      props: plain(row.get('props')),
      to: row.get('to'),
      toLabels: row.get('labels'),
      toName: row.get('name'),
      toLine: plain(row.get('line')),
      toPath: row.get('path'),
    })).filter((row) => typeof row.to === 'string'));
  }
  return outgoingCache.get(id);
}

const rootNode = await getNode(fnStableId);
if (!rootNode) throw new Error(`No graph node for ${fnStableId}`);
if (!rootNode.labels.includes('FunctionImplementation')) {
  throw new Error(`${fnStableId} is not a FunctionImplementation (${rootNode.labels.join(', ')})`);
}

let frameSequence = 0;
const rootFrame = { fn: fnStableId, call: null, parent: null, key: 'root', seq: ++frameSequence };
const queue = [{
  id: fnStableId,
  path: [],
  frame: rootFrame,
  candidate: false,
  depth: 0,
  witness: [fnStableId],
}];
const seen = new Set();
const effects = new Map();
let explored = 0;
let truncated = false;

function enqueue(state) {
  if (state.depth > maxDepth || state.path.length > maxPathLength) {
    truncated = true;
    return;
  }
  const key = [state.id, state.path.join('\u001f'), state.frame.key, state.candidate ? 'c' : 'e'].join('\u001e');
  if (seen.has(key)) return;
  seen.add(key);
  queue.push(state);
}

function recordEffect(state, edge) {
  const fieldPath = [...state.path, edge.props.memberName || edge.toName || '<field>'];
  const key = `${fieldPath.join('\u001f')}\u001e${edge.to}`;
  const candidate = state.candidate || Boolean(edge.props.candidate);
  const existing = effects.get(key);
  if (existing) {
    existing.candidate = existing.candidate && candidate;
    return;
  }
  effects.set(key, {
    path: fieldPath,
    field: fieldPath[fieldPath.length - 1],
    memberId: edge.to,
    memberPath: edge.toPath,
    memberLine: edge.toLine,
    resolution: edge.props.resolution || null,
    explicitProperty: Boolean(edge.props.explicitProperty),
    candidate,
    witness: state.witness.slice(),
  });
}

while (queue.length) {
  if (explored >= maxStates) {
    truncated = true;
    break;
  }
  const state = queue.shift();
  explored += 1;
  const node = await getNode(state.id);
  if (!node) continue;
  const outgoing = await getOutgoing(state.id);
  const labels = new Set(node.labels);
  const withStep = (edge, extra = {}) => ({
    ...state,
    ...extra,
    depth: state.depth + 1,
    witness: [...state.witness, `${edge.type}:${edge.to}`],
  });

  if (labels.has('FunctionImplementation')) {
    for (const edge of outgoing.filter((item) => item.type === 'RETURNS_VALUE')) {
      enqueue(withStep(edge, { id: edge.to }));
    }
    // A function whose declared return type matches a parameter type may
    // return that argument's value through a wrapper. This is a candidate
    // summary, then resolved against the exact call site below.
    for (const edge of outgoing.filter((item) => item.type === 'RETURNS_PARAMETER_CANDIDATE')) {
      enqueue(withStep(edge, { id: edge.to, candidate: true }));
    }
  }

  if (labels.has('Call')) {
    for (const edge of outgoing.filter((item) => item.type === 'CALLS'
      && item.toLabels.includes('FunctionImplementation'))) {
      const frame = {
        fn: edge.to,
        call: state.id,
        parent: state.frame,
        key: `${state.frame.key}>${state.id}>${edge.to}`,
        seq: ++frameSequence,
      };
      enqueue(withStep(edge, { id: edge.to, frame }));
    }
  }

  if (labels.has('ObjectConstruction')) {
    for (const edge of outgoing.filter((item) => item.type === 'CONSTRUCTS_MEMBER')) {
      recordEffect(state, edge);
    }
    for (const edge of outgoing.filter((item) => item.type === 'HAS_PROPERTY')) {
      const propertyName = edge.props.propertyName || edge.toName;
      if (!propertyName) continue;
      enqueue(withStep(edge, {
        id: edge.to,
        path: [...state.path, String(propertyName)],
      }));
    }
    for (const edge of outgoing.filter((item) => item.type === 'SPREADS_FROM')) {
      enqueue(withStep(edge, { id: edge.to, candidate: true }));
    }
  }

  // Ordinary value/decorator nodes: declarations, references, property values,
  // spread values, argument values.
  for (const edge of outgoing.filter((item) => item.type === 'VALUE_FROM')) {
    enqueue(withStep(edge, { id: edge.to }));
  }
  if (labels.has('Reference') || labels.has('ValueReference')) {
    for (const edge of outgoing.filter((item) => item.type === 'RESOLVES_TO'
      && !item.toLabels.includes('MemberDeclaration')
      && !item.toLabels.includes('TypeDeclaration'))) {
      enqueue(withStep(edge, { id: edge.to }));
    }
  }

  // A parameter receives its value from the argument of the exact call that
  // entered this frame. Do not enumerate every caller of the function.
  if (state.frame.call) {
    const rows = await run(
      `MATCH (call:Call {stableId: $callId})-[:HAS_ARGUMENT]->(argument)
       MATCH (argument)-[:BINDS_TO_PARAMETER]->(parameter {stableId: $parameterId})
       RETURN DISTINCT argument.stableId AS id`,
      { callId: state.frame.call, parameterId: state.id },
    );
    for (const row of rows) {
      const frame = state.frame.parent;
      enqueue({
        ...state,
        id: row.get('id'),
        frame,
        depth: state.depth + 1,
        witness: [...state.witness, `RETURN_TO_CALLER:${state.frame.call}`],
      });
    }
  }
}

const effectList = [...effects.values()];
const byPath = new Map();
for (const effect of effectList) {
  const key = effect.path.slice(0, -1).join('.');
  const group = byPath.get(key) || {
    path: key || '(returned value)',
    fields: 0,
    candidateFields: 0,
    explicitFields: 0,
    sample: [],
    types: new Set(),
  };
  group.fields += 1;
  if (effect.candidate) group.candidateFields += 1;
  if (effect.explicitProperty) group.explicitFields += 1;
  if (group.sample.length < 12) group.sample.push(effect.field);
  if (effect.memberPath) group.types.add(effect.memberPath);
  byPath.set(key, group);
}
const groups = [...byPath.values()]
  .map((group) => ({ ...group, types: [...group.types] }))
  .sort((left, right) => left.path.localeCompare(right.path));

if (jsonOutput) {
  process.stdout.write(`${JSON.stringify({
    functionStableId: fnStableId,
    exploredStates: explored,
    truncated,
    groups,
    effects: showAllFields ? effectList : undefined,
  }, null, 2)}\n`);
} else {
  console.log(`${rootNode.name || '<anonymous>'} ${fnStableId}`);
  console.log(`explored states: ${explored}${truncated ? ' (truncated by limits)' : ''}`);
  for (const group of groups) {
    console.log(
      `  ${group.path}: ${group.fields} fields`
      + `${group.candidateFields ? `, ${group.candidateFields} candidate` : ''}`
      + `${group.explicitFields ? `, ${group.explicitFields} explicit` : ''}`
      + ` — ${group.sample.join(', ')}`,
    );
  }
}

await session.close();
await driver.close();
