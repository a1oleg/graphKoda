#!/usr/bin/env node
/**
 * Thin Swift function-flow pilot extractor.
 *
 * This is deliberately not a complete Swift semantic extractor. It builds a small,
 * source-backed slice around one entry function and emits a subset of the same
 * node/relationship vocabulary that graphKoda already uses for TypeScript:
 *
 *   Fn --HAS_PARAMETER--> Parameter
 *   Call | Branch | Loop --ENCLOSED_BY--> Fn
 *   Call --CALLS--> Fn
 *
 * The script is repository-agnostic: the entry file, function and search roots
 * are CLI arguments. It only uses tree-sitter syntax plus a small name/overload
 * resolver; there is no Swift compiler or type checker behind it.
 */
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const Parser = require('tree-sitter');
const Swift = require('tree-sitter-swift');

const GENERATOR = 'graphkoda-swift-thin-pilot/0.1';
const SCHEMA = 'graphKoda.thinSlice.v0';
const SOURCE = 'thin/swiftPilot';
const SKIP_DIRS = new Set([
  '.git', '.build', '.swiftpm', 'node_modules', 'DerivedData', '.derivedData',
  'build', '.cache', '__pycache__', 'Carthage',
]);

const FN_LABELS = [
  'Fn', 'Declaration', 'DeveloperDefined', 'ValueDeclaration',
  'CallableDeclaration', 'FunctionImplementation', 'GenericDeclaration',
];
const PARAMETER_LABELS = [
  'Value', 'ValueSlot', 'Parameter', 'Declaration', 'DeveloperDefined',
  'ValueDeclaration', 'CodeEntity', 'SyntaxComposition',
];
const CALL_LABELS = [
  'Call', 'Op', 'Start', 'ExecutionOccurrence', 'CallSite', 'Operation',
  'CallResult', 'CodeEntity', 'SyntaxPart',
];
const BRANCH_LABELS = ['Branch', 'Flow', 'CodeEntity', 'SyntaxPart'];
const LOOP_LABELS = ['Loop', 'Flow', 'CodeEntity', 'SyntaxPart'];

function usage() {
  return [
    'Usage:',
    '  node dev/swiftPilot/thinSliceSwift.mjs --repo <dir> --file <relative.swift> --fn <name> [options]',
    '',
    'Options:',
    '  --repo <dir>            Source repository root (required)',
    '  --file <path>           Entry Swift file, relative to --repo (required)',
    '  --fn <name>             Entry function name (required)',
    '  --search-root <path>    Repo-relative root used to index Swift funcs (repeatable; default: entry file dir)',
    '  --callee-depth <n>      Follow resolved local callees this many calls deep (default: 1)',
    '  --max-functions <n>     Safety cap for the slice (default: 40)',
    '  --out <file>            Output JSON path (default: out/<fn>-thin.json)',
    '  --start-line <n>        Disambiguate an overloaded entry by 1-based line (optional)',
    '  --pretty                Pretty-print JSON (default: on)',
    '',
    'Example:',
    '  node dev/swiftPilot/thinSliceSwift.mjs \\',
    '    --repo ../../../telegram-macos \\',
    '    --file submodules/telegram-ios/submodules/TelegramCore/Sources/UpdatePeers.swift \\',
    '    --fn updatePeers \\',
    '    --search-root submodules/telegram-ios/submodules/TelegramCore/Sources \\',
    '    --callee-depth 1 --out out/update-peers-thin.json',
  ].join('\n');
}

function parseArgs(argv) {
  const opts = {
    repo: null, file: null, fn: null, searchRoots: [], calleeDepth: 1,
    maxFunctions: 40, out: null, startLine: null, pretty: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const need = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--help': case '-h': console.log(usage()); process.exit(0); break;
      case '--repo': opts.repo = need(); break;
      case '--file': opts.file = need(); break;
      case '--fn': opts.fn = need(); break;
      case '--search-root': opts.searchRoots.push(need()); break;
      case '--callee-depth': opts.calleeDepth = Number(need()); break;
      case '--max-functions': opts.maxFunctions = Number(need()); break;
      case '--out': opts.out = need(); break;
      case '--start-line': opts.startLine = Number(need()); break;
      case '--no-pretty': opts.pretty = false; break;
      default: throw new Error(`Unknown argument: ${arg}\n\n${usage()}`);
    }
  }
  if (!opts.repo || !opts.file || !opts.fn) throw new Error(`--repo, --file and --fn are required.\n\n${usage()}`);
  if (!Number.isInteger(opts.calleeDepth) || opts.calleeDepth < 0) throw new Error('--callee-depth must be a non-negative integer');
  if (!Number.isInteger(opts.maxFunctions) || opts.maxFunctions < 1) throw new Error('--max-functions must be a positive integer');
  if (opts.startLine !== null && (!Number.isInteger(opts.startLine) || opts.startLine < 1)) throw new Error('--start-line must be a positive integer');
  return opts;
}

function toPosix(value) {
  return value.split(path.sep).join('/');
}

function lineColumn(node, end = false) {
  const position = end ? node.endPosition : node.startPosition;
  return { line: position.row + 1, column: position.column };
}

function stableId(file, node) {
  const start = lineColumn(node);
  const end = lineColumn(node, true);
  return `${file}:${start.line}:${start.column}:${end.line}:${end.column}`;
}

function truncate(text, limit = 4000) {
  return text.length <= limit ? text : `${text.slice(0, limit - 3)}...`;
}

function git(repo, args) {
  try {
    return execFileSync('git', ['-C', repo, ...args], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function topLevelSnippet(text, marker, limit = 4000) {
  const index = text.indexOf(marker);
  return truncate((index >= 0 ? text.slice(0, index) : text).trim(), limit);
}

function parseParameter(node) {
  const text = node.text.trim();
  const colon = text.indexOf(':');
  const namePart = (colon >= 0 ? text.slice(0, colon) : text).trim();
  const remainder = colon >= 0 ? text.slice(colon + 1).trim() : '';
  const tokens = namePart.split(/\s+/).filter(Boolean);
  let externalName = tokens.length > 0 ? tokens[0] : '';
  let name = tokens.length > 0 ? tokens[tokens.length - 1] : '';
  if (tokens.length === 1) externalName = name;

  // Default-value detection is only approximate: tree-sitter's parameter node
  // does not expose it as a named field in the installed grammar version.
  const hasDefault = /(^|[^=!<>])=(?!=)/.test(remainder);
  const typeText = hasDefault ? remainder.slice(0, remainder.search(/(^|[^=!<>])=(?!=)/)).trim() : remainder;
  return {
    id: null,
    name,
    externalName,
    typeText,
    hasDefault,
    syntax: truncate(text, 500),
    startLine: lineColumn(node).line,
    startColumn: lineColumn(node).column,
    endLine: lineColumn(node, true).line,
    endColumn: lineColumn(node, true).column,
  };
}

function declaredName(node) {
  const header = node.text.slice(0, Math.min(node.text.length, 400));
  const match = /\b(?:class|struct|enum|extension|actor|protocol)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(header);
  return match ? match[1] : null;
}

function isTypeDeclaration(node) {
  return node.type === 'class_declaration' || node.type === 'struct_declaration'
    || node.type === 'enum_declaration' || node.type === 'extension_declaration'
    || node.type === 'actor_declaration' || node.type === 'protocol_declaration';
}

function descriptorFromNode(node, file, scope, source) {
  const nameNode = node.childForFieldName('name');
  const name = nameNode ? nameNode.text : null;
  if (!name) return null;
  const params = node.namedChildren
    .filter(child => child.type === 'parameter')
    .map((paramNode, index) => {
      const param = parseParameter(paramNode);
      param.id = stableId(file, paramNode);
      param.index = index;
      return param;
    });
  const prefix = source.slice(node.startIndex, node.startIndex + node.text.indexOf('func '));
  return {
    id: stableId(file, node),
    kind: 'Fn',
    name,
    container: scope,
    file,
    startLine: lineColumn(node).line,
    startColumn: lineColumn(node).column,
    endLine: lineColumn(node, true).line,
    endColumn: lineColumn(node, true).column,
    startIndex: node.startIndex,
    endIndex: node.endIndex,
    params,
    isStatic: /\b(?:static|class)\s+/.test(prefix),
    modifiers: prefix.trim(),
    syntax: topLevelSnippet(node.text, '{', 1200),
  };
}

function visitFunctions(node, scope, file, source, visit) {
  for (const child of node.namedChildren) {
    if (child.type === 'function_declaration') {
      const descriptor = descriptorFromNode(child, file, scope, source);
      if (descriptor) visit(descriptor, child);
      // Nested functions are not indexed separately: a thin slice stays at
      // declaration scope. We still need their calls to be attributed to the
      // enclosing function, which the entry extraction does below.
      continue;
    }
    let childScope = scope;
    if (isTypeDeclaration(child)) {
      const name = declaredName(child);
      if (name) childScope = name;
    }
    visitFunctions(child, childScope, file, source, visit);
  }
}

function listSwiftFiles(rootDir) {
  const result = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(full);
      } else if (entry.isFile() && entry.name.endsWith('.swift')) {
        result.push(full);
      }
    }
  }
  result.sort();
  return result;
}

function buildFunctionIndex(repoRoot, searchRoots) {
  const parser = new Parser();
  parser.setLanguage(Swift);
  const byId = new Map();
  const byName = new Map();
  const containers = new Set();
  const files = [];
  for (const root of searchRoots) files.push(...listSwiftFiles(root));
  const uniqueFiles = [...new Set(files.map(file => path.resolve(file)))];
  let parsedFiles = 0;
  let filesWithSyntaxErrors = 0;
  let indexedFunctions = 0;
  for (const absFile of uniqueFiles) {
    let source;
    try {
      source = fs.readFileSync(absFile, 'utf8');
    } catch {
      continue;
    }
    if (!/\bfunc\s+/.test(source)) continue;
    let tree;
    try {
      tree = parser.parse(source);
    } catch {
      continue;
    }
    parsedFiles += 1;
    if (tree.rootNode.hasError) filesWithSyntaxErrors += 1;
    const file = toPosix(path.relative(repoRoot, absFile));
    visitFunctions(tree.rootNode, null, file, source, descriptor => {
      indexedFunctions += 1;
      byId.set(descriptor.id, descriptor);
      const list = byName.get(descriptor.name) ?? [];
      list.push(descriptor);
      byName.set(descriptor.name, list);
      if (descriptor.container) containers.add(descriptor.container);
    });
  }
  return {
    byId, byName, containers,
    metrics: { files: uniqueFiles.length, parsedFiles, filesWithSyntaxErrors, indexedFunctions },
  };
}

function externalLabel(param) {
  return param.externalName === '_' ? '_' : param.externalName;
}

function callMatchesOverload(descriptor, labels) {
  if (labels.length > descriptor.params.length) return false;
  for (let i = 0; i < labels.length; i += 1) {
    const actual = labels[i] ?? '_';
    if (actual !== externalLabel(descriptor.params[i])) return false;
  }
  for (let i = labels.length; i < descriptor.params.length; i += 1) {
    if (!descriptor.params[i].hasDefault) return false;
  }
  return true;
}

function describeCall(node, source) {
  const suffix = node.namedChildren.find(child => child.type === 'call_suffix');
  if (!suffix) return null;
  const rawCallee = source.slice(node.startIndex, suffix.startIndex).trim();
  const simplePath = /^([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\s*(?:<[^<>]*>)?\s*[?!]?\s*$/.exec(rawCallee);
  let receiver = null;
  let calleeName = null;
  if (simplePath) {
    const parts = simplePath[1].split('.');
    calleeName = parts[parts.length - 1];
    receiver = parts.length > 1 ? parts.slice(0, -1).join('.') : null;
  } else {
    const tail = /([A-Za-z_][A-Za-z0-9_]*)\s*(?:<[^<>]*>)?\s*[?!]?\s*$/.exec(rawCallee);
    calleeName = tail ? tail[1] : rawCallee;
  }
  const valueArguments = suffix.namedChildren.find(child => child.type === 'value_arguments');
  const labels = [];
  if (valueArguments) {
    for (const arg of valueArguments.namedChildren) {
      if (arg.type !== 'value_argument') continue;
      const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:/.exec(arg.text);
      labels.push(match ? match[1] : null);
    }
  }
  return {
    rawCallee, receiver, calleeName, labels,
    hasSimpleReceiver: simplePath !== null,
    argumentsCount: labels.length,
    syntax: truncate(node.text, 4000),
  };
}

function resolveCall(descriptor, call, index) {
  const all = index.byName.get(call.calleeName) ?? [];
  let pool = all;
  if (call.receiver) {
    if (!call.hasSimpleReceiver) {
      return { status: 'unresolved', reason: 'complex-receiver', candidates: [] };
    }
    const receiverParts = call.receiver.split('.');
    const receiverType = receiverParts[receiverParts.length - 1];
    if (receiverType === 'self' || receiverType === 'Self') {
      pool = all.filter(candidate => candidate.container === descriptor.container);
    } else if (index.containers.has(receiverType)) {
      pool = all.filter(candidate => candidate.container === receiverType);
    } else {
      return { status: 'unresolved', reason: 'receiver-type-not-indexed', candidates: [] };
    }
  } else {
    pool = all.filter(candidate => candidate.container === null || candidate.container === descriptor.container);
  }
  if (pool.length === 0) {
    const reason = all.length > 0 ? 'declaration-not-visible-by-simple-name' : 'not-in-local-index';
    return { status: 'unresolved', reason, candidates: [] };
  }
  const matched = pool.filter(candidate => callMatchesOverload(candidate, call.labels));
  if (matched.length === 1) {
    return { status: 'resolved', targetId: matched[0].id, candidates: [matched[0].id] };
  }
  if (matched.length > 1) {
    return { status: 'ambiguous', reason: 'multiple-overloads', candidates: matched.map(candidate => candidate.id) };
  }
  return { status: 'unresolved', reason: 'no-overload-matched-labels-or-arity', candidates: pool.map(candidate => candidate.id) };
}

function snippetBeforeBrace(text) {
  const brace = text.indexOf('{');
  return truncate((brace >= 0 ? text.slice(0, brace) : text).trim(), 600);
}

function makeNode(id, labels, props) {
  return { id, labels, props };
}

function makeEdge(type, fromId, toId, props = {}) {
  return {
    signature: `${type}:${fromId}->${toId}`,
    from: fromId, to: toId, type, props,
  };
}

function extractFunctionFacts(descriptor, parser, parsedFiles, sourceContext) {
  const parsed = parsedFiles.get(descriptor.file);
  if (!parsed) throw new Error(`File for function was not parsed: ${descriptor.file}`);
  const { source, tree } = parsed;
  const node = findFunctionNode(tree, descriptor);
  if (!node) throw new Error(`Function AST node was not found for ${descriptor.id}`);
  const file = descriptor.file;
  const common = () => ({
    source: SOURCE,
    language: 'swift',
    provenance_id: sourceContext.provenanceId,
    repoRelativePath: file,
    startLine: lineColumn(node).line,
    startColumn: lineColumn(node).column,
    endLine: lineColumn(node, true).line,
    endColumn: lineColumn(node, true).column,
  });
  const fnNode = makeNode(descriptor.id, descriptor.container ? [...FN_LABELS, 'Method'] : [...FN_LABELS], {
    ...common(),
    name: descriptor.name,
    label: descriptor.name,
    thinKind: 'Function',
    container: descriptor.container,
    isStatic: descriptor.isStatic,
    signature: descriptor.syntax,
    start_line: descriptor.startLine,
    start_column: descriptor.startColumn,
    end_line: descriptor.endLine,
    end_column: descriptor.endColumn,
    repo_relative_path: file,
  });
  const nodes = [fnNode];
  const edges = [];
  for (const param of descriptor.params) {
    nodes.push(makeNode(param.id, [...PARAMETER_LABELS], {
      source: SOURCE,
      language: 'swift',
      provenance_id: sourceContext.provenanceId,
      thinKind: 'Parameter',
      name: param.name,
      label: param.name,
      externalName: param.externalName,
      parameterName: param.name,
      typeText: param.typeText,
      hasDefault: param.hasDefault,
      index: param.index,
      repoRelativePath: file,
      repo_relative_path: file,
      startLine: param.startLine,
      startColumn: param.startColumn,
      endLine: param.endLine,
      endColumn: param.endColumn,
      start_line: param.startLine,
      start_column: param.startColumn,
      end_line: param.endLine,
      end_column: param.endColumn,
      syntax: param.syntax,
    }));
    edges.push(makeEdge('HAS_PARAMETER', descriptor.id, param.id, {
      source: SOURCE, provenance_id: sourceContext.provenanceId, index: param.index,
    }));
  }

  const calls = [];
  for (const callNode of node.descendantsOfType('call_expression')) {
    const call = describeCall(callNode, source);
    if (!call) continue;
    const id = stableId(file, callNode);
    const resolution = resolveCall(descriptor, call, sourceContext.index);
    const callRecord = {
      id, ...call, resolution,
      startLine: lineColumn(callNode).line,
      startColumn: lineColumn(callNode).column,
      endLine: lineColumn(callNode, true).line,
      endColumn: lineColumn(callNode, true).column,
    };
    calls.push(callRecord);
    nodes.push(makeNode(id, [...CALL_LABELS], {
      source: SOURCE,
      language: 'swift',
      provenance_id: sourceContext.provenanceId,
      thinKind: 'Call',
      name: call.calleeName,
      label: call.calleeName,
      syntax: call.syntax,
      callee: {
        text: call.rawCallee,
        name: call.calleeName,
        receiver: call.receiver,
        argumentLabels: call.labels,
      },
      resolutionStatus: resolution.status,
      ...(resolution.reason ? { resolutionReason: resolution.reason } : {}),
      ...(resolution.targetId ? { targetStableId: resolution.targetId } : {}),
      ...(resolution.candidates?.length ? { candidateStableIds: resolution.candidates } : {}),
      repoRelativePath: file,
      repo_relative_path: file,
      startLine: callRecord.startLine,
      startColumn: callRecord.startColumn,
      endLine: callRecord.endLine,
      endColumn: callRecord.endColumn,
    }));
    edges.push(makeEdge('ENCLOSED_BY', id, descriptor.id, {
      source: SOURCE, provenance_id: sourceContext.provenanceId,
    }));
    if (resolution.status === 'resolved') {
      edges.push(makeEdge('CALLS', id, resolution.targetId, {
        source: SOURCE, provenance_id: sourceContext.provenanceId,
      }));
    }
  }

  const branches = [];
  for (const kind of ['if_statement', 'guard_statement', 'switch_statement']) {
    for (const branchNode of node.descendantsOfType(kind)) {
      const id = stableId(file, branchNode);
      const start = lineColumn(branchNode);
      const end = lineColumn(branchNode, true);
      branches.push({ id, kind, startLine: start.line, endLine: end.line });
      nodes.push(makeNode(id, [...BRANCH_LABELS], {
        source: SOURCE,
        language: 'swift',
        provenance_id: sourceContext.provenanceId,
        thinKind: 'Branch',
        name: kind.replace(/_statement$/, ''),
        label: kind,
        branchKind: kind,
        syntax: snippetBeforeBrace(branchNode.text),
        repoRelativePath: file,
        repo_relative_path: file,
        startLine: start.line,
        startColumn: start.column,
        endLine: end.line,
        endColumn: end.column,
      }));
      edges.push(makeEdge('ENCLOSED_BY', id, descriptor.id, {
        source: SOURCE, provenance_id: sourceContext.provenanceId,
      }));
    }
  }

  const loops = [];
  for (const kind of ['for_statement', 'while_statement', 'repeat_while_statement']) {
    for (const loopNode of node.descendantsOfType(kind)) {
      const id = stableId(file, loopNode);
      const start = lineColumn(loopNode);
      const end = lineColumn(loopNode, true);
      loops.push({ id, kind, startLine: start.line, endLine: end.line });
      nodes.push(makeNode(id, [...LOOP_LABELS], {
        source: SOURCE,
        language: 'swift',
        provenance_id: sourceContext.provenanceId,
        thinKind: 'Loop',
        name: kind.replace(/_statement$/, ''),
        label: kind,
        loopKind: kind,
        syntax: snippetBeforeBrace(loopNode.text),
        repoRelativePath: file,
        repo_relative_path: file,
        startLine: start.line,
        startColumn: start.column,
        endLine: end.line,
        endColumn: end.column,
      }));
      edges.push(makeEdge('ENCLOSED_BY', id, descriptor.id, {
        source: SOURCE, provenance_id: sourceContext.provenanceId,
      }));
    }
  }
  return { fnNode, nodes, edges, calls, branches, loops };
}

function findFunctionNode(tree, descriptor) {
  const stack = [tree.rootNode];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node.type === 'function_declaration' && node.startIndex === descriptor.startIndex
      && node.endIndex === descriptor.endIndex) {
      return node;
    }
    for (let i = node.namedChildCount - 1; i >= 0; i -= 1) stack.push(node.namedChild(i));
  }
  return null;
}

function collectTargets(facts) {
  const ids = new Set();
  for (const call of facts.calls) {
    if (call.resolution.status === 'resolved') ids.add(call.resolution.targetId);
  }
  return [...ids];
}

function summarize(nodes, edges, selected, factsById, index, options) {
  const byKind = {};
  for (const node of nodes) {
    const kind = node.props.thinKind || 'Unknown';
    byKind[kind] = (byKind[kind] ?? 0) + 1;
  }
  const relByType = {};
  for (const edge of edges) relByType[edge.type] = (relByType[edge.type] ?? 0) + 1;
  const resolution = { resolved: 0, ambiguous: 0, unresolved: 0 };
  const resolutionReasons = {};
  let callTargetsInSlice = 0;
  let callTargetsOutsideSlice = 0;
  const functions = [];
  for (const [id, info] of selected) {
    const facts = factsById.get(id);
    const descriptor = info.descriptor;
    functions.push({
      id, name: descriptor.name, container: descriptor.container, file: descriptor.file,
      startLine: descriptor.startLine, endLine: descriptor.endLine,
      depth: info.depth, params: descriptor.params.length,
      calls: facts.calls.length,
      resolvedCalls: facts.calls.filter(call => call.resolution.status === 'resolved').length,
      branches: facts.branches.length, loops: facts.loops.length,
    });
    for (const call of facts.calls) {
      resolution[call.resolution.status] += 1;
      if (call.resolution.status === 'unresolved' || call.resolution.status === 'ambiguous') {
        const reason = call.resolution.reason || call.resolution.status;
        resolutionReasons[reason] = (resolutionReasons[reason] ?? 0) + 1;
      }
      if (call.resolution.status === 'resolved') {
        if (selected.has(call.resolution.targetId)) callTargetsInSlice += 1;
        else callTargetsOutsideSlice += 1;
      }
    }
  }
  functions.sort((a, b) => a.depth - b.depth || a.file.localeCompare(b.file) || a.startLine - b.startLine);
  return {
    nodesByKind: byKind,
    relationshipsByType: relByType,
    resolution,
    resolutionReasons,
    callTargetsInSlice,
    callTargetsOutsideSlice,
    functions,
    indexMetrics: index.metrics,
    options,
  };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const repoRoot = path.resolve(opts.repo);
  if (!fs.existsSync(repoRoot)) throw new Error(`Repository does not exist: ${repoRoot}`);
  const entryAbs = path.resolve(repoRoot, opts.file);
  const relativeEntry = toPosix(path.relative(repoRoot, entryAbs));
  if (relativeEntry.startsWith('../') || path.isAbsolute(relativeEntry)) throw new Error('--file must be inside --repo');
  if (!fs.existsSync(entryAbs)) throw new Error(`Entry file does not exist: ${entryAbs}`);
  const outPath = path.resolve(opts.out || path.join(path.dirname(fileURLToPath(import.meta.url)), 'out', `${opts.fn}-thin.json`));
  const searchRoots = (opts.searchRoots.length > 0 ? opts.searchRoots : [path.dirname(relativeEntry)])
    .map(root => path.resolve(repoRoot, root));
  for (const root of searchRoots) {
    if (!fs.existsSync(root)) throw new Error(`Search root does not exist: ${root}`);
  }

  const startedAt = Date.now();
  const index = buildFunctionIndex(repoRoot, searchRoots);
  const rootCandidates = [...index.byId.values()].filter(candidate => candidate.file === relativeEntry
    && candidate.name === opts.fn && (opts.startLine === null || candidate.startLine === opts.startLine));
  if (rootCandidates.length === 0) throw new Error(`Function ${opts.fn} was not found in ${relativeEntry}`);
  if (rootCandidates.length > 1) {
    throw new Error(`Function name is ambiguous in ${relativeEntry}; pass --start-line. Candidates: ${rootCandidates.map(candidate => candidate.startLine).join(', ')}`);
  }
  const rootDescriptor = rootCandidates[0];
  const sourceDir = path.dirname(entryAbs);
  const sourceRevision = git(sourceDir, ['rev-parse', 'HEAD']);
  const sourceTopLevel = git(sourceDir, ['rev-parse', '--show-toplevel']);
  const rootRevision = git(repoRoot, ['rev-parse', 'HEAD']);
  const sourceRevisionRelative = sourceTopLevel ? toPosix(path.relative(repoRoot, sourceTopLevel)) : null;
  const provenanceId = crypto.createHash('sha256').update(JSON.stringify({
    generator: GENERATOR, sourceRevision, rootRevision, entry: rootDescriptor.id, options: {
      calleeDepth: opts.calleeDepth, maxFunctions: opts.maxFunctions, searchRoots: opts.searchRoots,
    },
  })).digest('hex');
  const sourceContext = { index, provenanceId };
  const parser = new Parser();
  parser.setLanguage(Swift);
  const parsedFiles = new Map();
  const getParsed = file => {
    if (parsedFiles.has(file)) return parsedFiles.get(file);
    const abs = path.resolve(repoRoot, file);
    const source = fs.readFileSync(abs, 'utf8');
    const tree = parser.parse(source);
    const parsed = { source, tree };
    parsedFiles.set(file, parsed);
    return parsed;
  };
  const factsById = new Map();
  const ensureFacts = descriptor => {
    if (factsById.has(descriptor.id)) return factsById.get(descriptor.id);
    getParsed(descriptor.file);
    const facts = extractFunctionFacts(descriptor, parser, parsedFiles, sourceContext);
    factsById.set(descriptor.id, facts);
    return facts;
  };

  const selected = new Map([[rootDescriptor.id, { descriptor: rootDescriptor, depth: 0 }]]);
  const queue = [rootDescriptor];
  let reachedFunctionCap = false;
  while (queue.length > 0) {
    const current = queue.shift();
    const info = selected.get(current.id);
    const facts = ensureFacts(current);
    if (info.depth >= opts.calleeDepth) continue;
    for (const targetId of collectTargets(facts).sort()) {
      if (selected.has(targetId)) continue;
      const target = index.byId.get(targetId);
      if (!target) continue;
      if (selected.size >= opts.maxFunctions) {
        reachedFunctionCap = true;
        continue;
      }
      selected.set(targetId, { descriptor: target, depth: info.depth + 1 });
      queue.push(target);
    }
  }

  const nodesById = new Map();
  const edgesBySignature = new Map();
  for (const id of selected.keys()) {
    const facts = ensureFacts(selected.get(id).descriptor);
    for (const node of facts.nodes) nodesById.set(node.id, node);
    for (const edge of facts.edges) {
      // CALLS to functions outside the selected slice are represented by
      // targetStableId on the Call node rather than a dangling relationship.
      if (edge.type === 'CALLS' && !selected.has(edge.to)) continue;
      edgesBySignature.set(edge.signature, edge);
    }
  }
  // Annotate calls with final slice membership and provenance data.
  for (const node of nodesById.values()) {
    if (node.props.thinKind === 'Call' && node.props.targetStableId) {
      node.props.targetInSlice = selected.has(node.props.targetStableId);
    }
  }
  const nodes = [...nodesById.values()].sort((a, b) => a.id.localeCompare(b.id));
  const relationships = [...edgesBySignature.values()].sort((a, b) => a.signature.localeCompare(b.signature));
  const stats = summarize(nodes, relationships, selected, factsById, index, {
    repo: toPosix(repoRoot), entryFile: relativeEntry, entryFunction: opts.fn,
    calleeDepth: opts.calleeDepth, maxFunctions: opts.maxFunctions,
    searchRoots: searchRoots.map(root => toPosix(path.relative(repoRoot, root))),
  });
  stats.reachedFunctionCap = reachedFunctionCap;
  stats.elapsedMs = Date.now() - startedAt;

  const output = {
    schema: SCHEMA,
    generator: GENERATOR,
    generatedAt: new Date().toISOString(),
    language: 'swift',
    entry: {
      id: rootDescriptor.id,
      name: rootDescriptor.name,
      file: rootDescriptor.file,
      startLine: rootDescriptor.startLine,
      endLine: rootDescriptor.endLine,
    },
    provenance: {
      id: provenanceId, sourceRevision, rootRevision, sourceTopLevel: sourceTopLevel ? toPosix(sourceTopLevel) : null,
      sourceRelativeToRepo: sourceRevisionRelative,
    },
    nodes,
    relationships,
    stats,
    caveats: [
      'Thin structural slice: functions, parameters, calls, branches and loops only.',
      'No expression/data-flow/value graph, no writes/reads, no annotations, no runtime evidence.',
      'Call resolution uses indexed names, receiver type names and argument labels; no Swift type checker.',
      'Most member calls on domain objects remain unresolved unless their receiver is an indexed nominal type.',
      'Nested functions are not indexed as separate Fn nodes; calls inside them belong to the enclosing function.',
      'Only the selected functions are emitted; resolved CALLS outside the slice remain as targetStableId on Call nodes.',
    ],
  };
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${JSON.stringify(output, null, opts.pretty ? 2 : 0)}\n`, 'utf8');
  const summary = {
    ok: true, out: outPath, entry: output.entry, nodes: nodes.length,
    relationships: relationships.length, functions: selected.size,
    nodesByKind: stats.nodesByKind, relationshipsByType: stats.relationshipsByType,
    resolution: stats.resolution, resolutionReasons: stats.resolutionReasons,
    callTargetsInSlice: stats.callTargetsInSlice,
    callTargetsOutsideSlice: stats.callTargetsOutsideSlice,
    indexMetrics: stats.indexMetrics, elapsedMs: stats.elapsedMs,
  };
  console.log(JSON.stringify(summary, null, 2));
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  process.exit(1);
}
