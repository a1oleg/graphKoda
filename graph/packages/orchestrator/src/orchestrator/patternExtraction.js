/**
 * Deterministic pattern / algorithm extraction (extractor 1.5).
 *
 * Reads the already materialized canonical syntax graphs (web TypeScript and
 * macOS Swift), applies the frozen pattern library and writes evidence-backed
 * instances under graphKoda-data/pattern-extract. No LLM is called here.
 */
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import neo4j from 'neo4j-driver';
import projectPaths from '../../../../../dev/projectPaths.cjs';
import { resolvePythonExecutable } from './graphExtract.js';

const EXTRACTOR_VERSION = '1.5.0';
const TARGET_ORDER = ['web-ts', 'macos-swift'];
const NEO4J_DATABASES = { 'web-ts': 'neo4j', 'macos-swift': 'telegram-macos' };
const TARGETS = {
  'web-ts': { label: 'Telegram Web / TypeScript', language: 'typescript' },
  'macos-swift': { label: 'Telegram macOS / Swift', language: 'swift' },
};
const MAX_LIMIT = 500;
const STATE_VERSION = 1;
const LOG_TAIL_BYTES = 24000;

let activeRun = null;
let lastRun = null;
let stateLoaded = false;

function readJson(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return null; }
}

function fileInfo(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return { path: filePath, exists: true, bytes: stat.isFile() ? stat.size : null, modifiedAt: stat.mtime.toISOString() };
  } catch {
    return { path: filePath, exists: false, bytes: null, modifiedAt: null };
  }
}

export function getPatternExtractionConfig() {
  const root = process.cwd();
  const dataRoot = path.resolve(process.env.GRAPH_PATTERN_DATA_ROOT || projectPaths.dataRoot);
  const logsDir = path.join(dataRoot, 'logs', 'pattern-extract');
  const targets = {
    'web-ts': {
      ...TARGETS['web-ts'],
      neo4jDatabase: NEO4J_DATABASES['web-ts'],
      sourceRoot: path.join(root, '..', 'telegram-tt'),
    },
    'macos-swift': {
      ...TARGETS['macos-swift'],
      neo4jDatabase: NEO4J_DATABASES['macos-swift'],
      sourceRoot: path.join(root, '..', 'telegram-macos'),
    },
  };
  return {
    root, dataRoot, logsDir, targets,
    statePath: path.join(logsDir, 'orchestrator-pattern-state.json'),
    extractorPath: path.join(root, 'graph', 'pattern-extract', 'extract.py'),
    libraryPath: path.join(root, 'graph', 'pattern-extract', 'pattern-library.v3.json'),
  };
}

function readLogTail(logPath, { tailLines = null } = {}) {
  if (!logPath || !fs.existsSync(logPath)) return '';
  try {
    const stat = fs.statSync(logPath);
    const length = Math.min(stat.size, tailLines ? Math.max(LOG_TAIL_BYTES, tailLines * 2048) : LOG_TAIL_BYTES);
    const fd = fs.openSync(logPath, 'r');
    try {
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, Math.max(0, stat.size - length));
      const text = buffer.toString('utf8');
      return tailLines ? text.split(/\r?\n/).slice(-tailLines).join('\n') : text;
    } finally { fs.closeSync(fd); }
  } catch { return ''; }
}

function toNullableNumber(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value.toNumber === 'function') return value.toNumber();
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}

function persistState() {
  try {
    const config = getPatternExtractionConfig();
    fs.mkdirSync(config.logsDir, { recursive: true });
    fs.writeFileSync(config.statePath, `${JSON.stringify({ version: STATE_VERSION, activeRun, lastRun }, null, 2)}\n`, 'utf8');
  } catch { /* State persistence is diagnostic; in-memory tracking still works. */ }
}

function ensureStateLoaded() {
  if (stateLoaded) return;
  stateLoaded = true;
  const config = getPatternExtractionConfig();
  const persisted = readJson(config.statePath);
  if (!persisted || persisted.version !== STATE_VERSION) return;
  if (persisted.activeRun && isPidAlive(persisted.activeRun.pid)) activeRun = { ...persisted.activeRun, running: true };
  else if (persisted.activeRun) lastRun = { ...persisted.activeRun, running: false, exitCode: null, signal: 'lost', finishedAt: persisted.activeRun.finishedAt || new Date().toISOString() };
  else lastRun = persisted.lastRun || null;
}

function refreshActiveRun() {
  ensureStateLoaded();
  if (activeRun && !isPidAlive(activeRun.pid)) {
    lastRun = { ...activeRun, running: false, finishedAt: activeRun.finishedAt || new Date().toISOString(), exitCode: null, signal: 'lost' };
    activeRun = null;
    persistState();
  }
}

function publicRun(run, { tailLog = false, tailLines = null } = {}) {
  if (!run) return null;
  return tailLog || tailLines ? { ...run, logTail: readLogTail(run.logPath, { tailLines }) } : { ...run };
}

/** Validate POST /api/actions/pattern-extraction/run. */
export function validatePatternExtractionRequest(input = {}) {
  if (input === null) input = {};
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error('Request body must be an object.');
  for (const key of Object.keys(input)) {
    if (key !== 'target') throw new Error(`Invalid request: unsupported pattern extraction option ${key}.`);
  }
  const target = input.target ?? 'all';
  if (!['all', ...TARGET_ORDER].includes(target)) throw new Error('target must be one of all, web-ts, macos-swift.');
  return { target };
}

function targetPlanInfo(targetConfig, target) {
  return {
    target, label: targetConfig.label, language: targetConfig.language,
    graphDatabase: targetConfig.neo4jDatabase,
    graphLabels: {
      instances: ['PatternInstance', 'AlgorithmInstance', 'DesignPatternInstance'],
      rules: 'PatternRule', runs: 'PatternExtractionRun',
    },
  };
}

/** Return the current pattern library (rules + descriptions). */
export function getPatternExtractionLibrary() {
  const config = getPatternExtractionConfig();
  const library = readJson(config.libraryPath);
  if (!library) return { ok: false, notFound: true, error: `Pattern library not found: ${config.libraryPath}` };
  return { ok: true, ...library };
}

/** Read-only description of extractor 1.5, targets and graph storage. */
export function getPatternExtractionPlan() {
  const config = getPatternExtractionConfig();
  const library = readJson(config.libraryPath);
  ensureStateLoaded();
  const categoryCounts = {};
  for (const rule of library?.rules || []) categoryCounts[rule.category] = (categoryCounts[rule.category] || 0) + 1;
  return {
    ok: true,
    extractor: { version: EXTRACTOR_VERSION, stage: 'after-syntax-graph', deterministic: true, llmUsed: false },
    persistence: {
      kind: 'neo4j-cypher-composite', sourceOfCandidateFacts: 'neo4j-existing-primitives',
      ruleFormat: 'cypher-template', duckdbUsed: false, atomicPrimitiveInstances: false, resultFiles: false,
      graphNodeLabels: ['PatternInstance', 'AlgorithmInstance', 'DesignPatternInstance', 'PatternRule', 'PatternExtractionRun'],
      graphRelationships: ['PRODUCED', 'INSTANCE_OF', 'HAS_PATTERN', 'EVIDENCE'],
      webDatabase: 'neo4j', macosDatabase: 'telegram-macos',
    },
    script: config.extractorPath,
    library: library ? {
      id: library.id, version: library.version, ruleCount: library.rules.length, categoryCounts,
      templates: Object.keys(library.templates || {}), topologies: Object.keys(library.topologies || {}),
    } : null,
    targets: Object.fromEntries(TARGET_ORDER.map(target => [target, targetPlanInfo(config.targets[target], target)])),
    endpoints: {
      plan: '/api/pattern-extraction/plan',
      status: '/api/pattern-extraction/status',
      library: '/api/pattern-extraction/library',
      instances: '/api/pattern-extraction/instances',
      run: '/api/actions/pattern-extraction/run',
      stop: '/api/actions/pattern-extraction/stop',
    },
    request: { target: { enum: ['all', 'web-ts', 'macos-swift'], default: 'all' } },
    limits: { maxInstancesLimit: MAX_LIMIT, defaultInstancesLimit: 50 },
    running: Boolean(activeRun),
  };
}

async function graphRunStatus(driver, target) {
  const session = driver.session({ database: NEO4J_DATABASES[target] });
  try {
    const result = await session.run(
      `MATCH (r:PatternExtractionRun {target: $target})
       RETURN r.runId AS runId, r.status AS status, r.startedAt AS startedAt, r.finishedAt AS finishedAt,
              r.durationMs AS durationMs, r.discoveryDurationMs AS discoveryDurationMs,
              r.instancesWritten AS instances, r.evidenceRelationships AS evidenceRelationships,
              r.countsJson AS countsJson, r.extractorVersion AS extractorVersion,
              r.libraryVersion AS libraryVersion, r.sourceProvenanceId AS sourceProvenanceId
       ORDER BY r.startedAt DESC LIMIT 1`,
      { target },
    );
    if (!result.records.length) return null;
    const record = result.records[0];
    let counts = null;
    try { counts = JSON.parse(record.get('countsJson') || 'null'); } catch { counts = null; }
    return {
      runId: record.get('runId'), status: record.get('status'),
      startedAt: record.get('startedAt'), finishedAt: record.get('finishedAt'),
      durationMs: toNullableNumber(record.get('durationMs')),
      discoveryDurationMs: toNullableNumber(record.get('discoveryDurationMs')),
      instances: toNullableNumber(record.get('instances')),
      evidenceRelationships: toNullableNumber(record.get('evidenceRelationships')),
      extractorVersion: record.get('extractorVersion'), libraryVersion: record.get('libraryVersion'),
      sourceProvenanceId: record.get('sourceProvenanceId'), counts,
    };
  } finally {
    await session.close();
  }
}

/** Managed process state plus latest graph-resident PatternExtractionRun per target. */
export async function getPatternExtractionStatus(driver, { tailLog = false, tailLines = null } = {}) {
  const config = getPatternExtractionConfig();
  ensureStateLoaded();
  refreshActiveRun();
  const outputs = {};
  for (const target of TARGET_ORDER) {
    outputs[target] = {
      target, label: config.targets[target].label, language: config.targets[target].language,
      graphDatabase: NEO4J_DATABASES[target],
      run: await graphRunStatus(driver, target),
    };
  }
  return {
    ok: true,
    extractorVersion: EXTRACTOR_VERSION,
    running: Boolean(activeRun),
    activeRun: publicRun(activeRun, { tailLog, tailLines }),
    lastRun: publicRun(lastRun, { tailLog, tailLines }),
    outputs,
  };
}

/** Start the deterministic extractor as a managed background process. */
export function startPatternExtraction(input = {}) {
  const config = getPatternExtractionConfig();
  const { target } = validatePatternExtractionRequest(input);
  if (!fs.existsSync(config.extractorPath)) return { ok: false, notFound: true, error: `Pattern extractor not found: ${config.extractorPath}` };
  if (!fs.existsSync(config.libraryPath)) return { ok: false, notFound: true, error: `Pattern library not found: ${config.libraryPath}` };
  ensureStateLoaded();
  refreshActiveRun();
  if (activeRun) return { ok: false, running: true, error: `A pattern extraction operation is already running (${activeRun.target}).`, activeRun: publicRun(activeRun) };
  fs.mkdirSync(config.logsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logPath = path.join(config.logsDir, `pattern-extract-${target}-${stamp}.log`);
  const python = resolvePythonExecutable();
  const args = [config.extractorPath, '--target', target];
  const logFd = fs.openSync(logPath, 'a');
  let child;
  try {
    child = spawn(python, args, { cwd: config.root, env: { ...process.env }, detached: process.platform !== 'win32', stdio: ['ignore', logFd, logFd], windowsHide: true });
  } finally { fs.closeSync(logFd); }
  const run = {
    id: randomUUID(), operation: 'pattern-extraction', target, label: `pattern-extract-${target}`,
    pid: child.pid ?? null, startedAt: new Date().toISOString(), finishedAt: null, running: true,
    exitCode: null, signal: null, error: null, command: python, args, request: { target }, logPath,
  };
  activeRun = run;
  lastRun = null;
  const finalize = (exitCode, signal, error = null) => {
    if (!activeRun || activeRun.id !== run.id) return;
    lastRun = { ...run, running: false, finishedAt: new Date().toISOString(), exitCode: Number.isInteger(exitCode) ? exitCode : null, signal: signal || null, error: error ? String(error) : null };
    activeRun = null;
    persistState();
  };
  child.once('error', error => finalize(null, null, error));
  child.once('exit', (code, signal) => finalize(code, signal));
  child.unref();
  persistState();
  return { ok: true, running: true, run: publicRun(run) };
}

/** Stop the managed extractor process tree. */
export function stopPatternExtraction() {
  ensureStateLoaded();
  refreshActiveRun();
  if (!activeRun) return { ok: true, running: false, stopped: false, message: 'No active pattern extraction is running.', lastRun: publicRun(lastRun) };
  const run = activeRun;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(run.pid), '/T', '/F'], { windowsHide: true, timeout: 15000 });
  else { try { process.kill(-run.pid, 'SIGTERM'); } catch { try { process.kill(run.pid, 'SIGTERM'); } catch {} } }
  lastRun = { ...run, running: false, finishedAt: new Date().toISOString(), exitCode: null, signal: 'stopped' };
  activeRun = null;
  persistState();
  return { ok: true, running: false, stopped: true, stoppedPids: [run.pid], lastRun: publicRun(lastRun, { tailLog: true }) };
}

function parseLimit(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const number = Number(raw);
  if (!Number.isInteger(number) || number < 1 || number > MAX_LIMIT) throw new Error(`limit must be an integer between 1 and ${MAX_LIMIT}.`);
  return number;
}

function parseOffset(raw) {
  if (raw === undefined || raw === null || raw === '') return 0;
  const number = Number(raw);
  if (!Number.isInteger(number) || number < 0) throw new Error('offset must be a nonnegative integer.');
  return number;
}

function parseJsonObject(text) {
  try {
    const value = JSON.parse(text || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}

function evidenceKind(labels) {
  if (labels.includes('Call')) return 'Call';
  const preferred = ['ObjectConstruction', 'Assignment', 'Value', 'ValueAccess', 'StateWrite'];
  return preferred.find(label => labels.includes(label)) || labels[0] || 'SyntaxExpression';
}

/** Bounded read of pattern instances directly from the Neo4j result graph. */
export async function listPatternInstances(driver, { target, patternId, category, fnStableId, limit, offset } = {}) {
  if (!TARGET_ORDER.includes(target)) throw new Error('target must be web-ts or macos-swift.');
  const normalizedLimit = parseLimit(limit, 50);
  const normalizedOffset = parseOffset(offset);
  const session = driver.session({ database: NEO4J_DATABASES[target] });
  const params = {
    target, patternId: patternId || null, category: category || null, fnStableId: fnStableId || null,
    limit: neo4j.int(normalizedLimit), offset: neo4j.int(normalizedOffset),
  };
  try {
    const countResult = await session.run(
      `MATCH (run:PatternExtractionRun {target: $target})-[:PRODUCED]->(i:PatternInstance)
       WHERE ($patternId IS NULL OR i.patternId = $patternId)
         AND ($category IS NULL OR i.category = $category)
         AND ($fnStableId IS NULL OR i.scopeFnStableId = $fnStableId)
       RETURN count(i) AS total`,
      params,
    );
    const total = countResult.records[0].get('total').toNumber();
    if (total === 0) {
      return {
        ok: true, target, patternId: patternId || null, category: category || null,
        fnStableId: fnStableId || null, limit: normalizedLimit, offset: normalizedOffset,
        total: 0, count: 0, truncated: false, items: [],
      };
    }
    const pageResult = await session.run(
      `MATCH (run:PatternExtractionRun {target: $target})-[:PRODUCED]->(i:PatternInstance)
       WHERE ($patternId IS NULL OR i.patternId = $patternId)
         AND ($category IS NULL OR i.category = $category)
         AND ($fnStableId IS NULL OR i.scopeFnStableId = $fnStableId)
       WITH i ORDER BY i.patternId, i.scopeFnStableId, i.id
       SKIP $offset LIMIT $limit
       OPTIONAL MATCH (i)-[ev:EVIDENCE]->(e)
       WITH i, collect(
         CASE WHEN e IS NULL THEN NULL ELSE {
           role: ev.role, stableId: e.stableId, labels: labels(e),
           name: coalesce(e.name, e.calleeName, ''),
           syntax: coalesce(e.syntax, ''),
           file: coalesce(e.repoRelativePath, e.repo_relative_path, ''),
           startLine: coalesce(e.startLine, e.start_line, 0)
         } END
       ) AS evidenceRows
       RETURN properties(i) AS instance, evidenceRows`,
      params,
    );
    const items = pageResult.records.map(record => {
      const props = record.get('instance');
      const rawEvidence = record.get('evidenceRows') || [];
      const evidence = rawEvidence.filter(Boolean).map(item => ({
        role: item.role, stableId: item.stableId, kind: evidenceKind(item.labels || []),
        name: item.name || '', syntax: item.syntax || '', file: item.file || '',
        startLine: toNullableNumber(item.startLine),
      })).sort((a, b) => a.stableId.localeCompare(b.stableId) || String(a.role).localeCompare(String(b.role)));
      return {
        id: props.id, target: props.target, patternId: props.patternId,
        category: props.category, title: props.title,
        scope: {
          fnStableId: props.scopeFnStableId, fnName: props.scopeFnName || null,
          file: props.scopeFile || null, startLine: toNullableNumber(props.scopeStartLine),
        },
        roles: parseJsonObject(props.rolesJson),
        ruleId: props.ruleId,
        evidenceIds: [...new Set(evidence.map(item => item.stableId))].sort(),
        evidence,
        derivation: parseJsonObject(props.derivationJson),
      };
    });
    return {
      ok: true, target, patternId: patternId || null, category: category || null,
      fnStableId: fnStableId || null, limit: normalizedLimit, offset: normalizedOffset,
      total, count: items.length, truncated: normalizedOffset + items.length < total, items,
    };
  } finally {
    await session.close();
  }
}

/** Test seam: reset process-local job tracking. */
export function __resetPatternExtractionStateForTests() {
  activeRun = null;
  lastRun = null;
  stateLoaded = true;
}
