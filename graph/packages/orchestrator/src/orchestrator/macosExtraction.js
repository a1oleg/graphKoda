/**
 * Managed macOS Swift extraction / Neo4j ingestion for the orchestrator.
 *
 * The native Telegram web graph is deliberately out of scope. All extraction
 * writes go to the isolated macOS data root, and the only Neo4j database this
 * module reads or replaces is GRAPH_MACOS_NEO4J_DATABASE (default
 * telegram-macos). The existing web database `neo4j` is rejected.
 */
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import neo4j from 'neo4j-driver';

const MAX_EXTRACT_LIMIT_FILES = 100000;
const MIN_IMPORT_BATCH_SIZE = 1000;
const MAX_IMPORT_BATCH_SIZE = 500000;
const LOG_TAIL_BYTES = 24000;
const MAX_LOG_READ_BYTES = 512 * 1024;
const STATE_VERSION = 1;

let activeRun = null;
let lastRun = null;
let stateLoaded = false;

export function getMacosConfig() {
  const root = process.cwd();
  const sourceRoot = path.resolve(
    process.env.GRAPH_MACOS_SOURCE_ROOT || path.join(root, '..', 'telegram-macos'),
  );
  const dataRoot = path.resolve(
    process.env.GRAPH_MACOS_DATA_ROOT || path.join(root, '..', 'graphKoda-data', 'telegram-macos'),
  );
  const database = process.env.GRAPH_MACOS_NEO4J_DATABASE || 'telegram-macos';
  if (!/^[A-Za-z][A-Za-z0-9.-]*$/.test(database) || ['neo4j', 'system'].includes(database)) {
    throw new Error('GRAPH_MACOS_NEO4J_DATABASE must name an isolated database, not neo4j or system.');
  }
  const cacheDir = path.join(dataRoot, 'cache');
  const logsDir = path.join(dataRoot, 'logs');
  return {
    root, sourceRoot, dataRoot, database, cacheDir, logsDir,
    orchestratorLogsDir: path.join(logsDir, 'orchestrator'),
    statePath: path.join(logsDir, 'orchestrator-macos-state.json'),
    summaryPath: path.join(logsDir, 'swift-extraction-summary.json'),
    validationPath: path.join(logsDir, 'validation.json'),
    databasePath: path.join(cacheDir, 'function-flow.duckdb'),
    parquetDir: path.join(cacheDir, 'function-flow-parquet'),
    extractorPath: path.join(root, 'graph', 'static-extract', 'swift', 'extract.mjs'),
    importerWrapperPath: path.join(root, 'dev', 'neo4j', 'macosGraph.mjs'),
  };
}

function readJsonIfExists(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function fileInfo(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return {
      path: filePath,
      exists: true,
      bytes: stat.isFile() ? stat.size : null,
      modifiedAt: stat.mtime.toISOString(),
      directory: stat.isDirectory(),
    };
  } catch {
    return { path: filePath, exists: false, bytes: null, modifiedAt: null, directory: false };
  }
}

function readLogTail(logPath, { tailLines = null } = {}) {
  if (!logPath || !fs.existsSync(logPath)) return '';
  try {
    const stat = fs.statSync(logPath);
    const maxBytes = tailLines
      ? Math.min(MAX_LOG_READ_BYTES, Math.max(LOG_TAIL_BYTES, tailLines * 2048))
      : LOG_TAIL_BYTES;
    const length = Math.min(stat.size, maxBytes);
    const fd = fs.openSync(logPath, 'r');
    try {
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, Math.max(0, stat.size - length));
      const text = buffer.toString('utf8');
      if (tailLines) return text.split(/\r?\n/).slice(-tailLines).join('\n');
      return text;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function persistState() {
  try {
    const config = getMacosConfig();
    fs.mkdirSync(config.logsDir, { recursive: true });
    fs.writeFileSync(config.statePath, `${JSON.stringify({
      version: STATE_VERSION, activeRun, lastRun,
    }, null, 2)}\n`, 'utf8');
  } catch {
    // State persistence is diagnostic-only; job tracking in memory still works.
  }
}

function ensureStateLoaded() {
  if (stateLoaded) return;
  stateLoaded = true;
  try {
    const config = getMacosConfig();
    const persisted = readJsonIfExists(config.statePath);
    if (!persisted || persisted.version !== STATE_VERSION) return;
    if (persisted.activeRun && isPidAlive(persisted.activeRun.pid)) {
      activeRun = { ...persisted.activeRun, running: true };
    } else if (persisted.activeRun) {
      lastRun = {
        ...persisted.activeRun,
        running: false,
        finishedAt: persisted.activeRun.finishedAt || new Date().toISOString(),
        exitCode: null,
        signal: 'lost',
      };
    } else {
      lastRun = persisted.lastRun || null;
    }
  } catch {
    // A malformed/missing state file starts a clean process-local history.
  }
}

function refreshActiveRun() {
  ensureStateLoaded();
  if (activeRun && !isPidAlive(activeRun.pid)) {
    lastRun = {
      ...activeRun, running: false, finishedAt: activeRun.finishedAt || new Date().toISOString(),
      exitCode: null, signal: 'lost',
    };
    activeRun = null;
    persistState();
  }
}

function publicRun(run, { tailLog = false, tailLines = null } = {}) {
  if (!run) return null;
  const result = { ...run };
  if (tailLog || tailLines) result.logTail = readLogTail(run.logPath, { tailLines });
  return result;
}

function normalizeSubpaths(input) {
  if (input === undefined) return [];
  if (!Array.isArray(input)) throw new Error('subpaths must be an array of repo-relative path prefixes.');
  return input.map((raw, index) => {
    if (typeof raw !== 'string' || !raw.trim()) throw new Error(`subpaths[${index}] must be a non-empty string.`);
    const normalized = raw.trim().replaceAll('\\', '/').replace(/^\.\//, '');
    if (path.posix.isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized) || normalized.split('/').includes('..')) {
      throw new Error(`subpaths[${index}] must be repo-relative and must not contain parent traversal.`);
    }
    return normalized;
  });
}

function assertKnownKeys(body, allowed, subject) {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) throw new Error(`Invalid request: unsupported ${subject} option ${key}.`);
  }
}

/** Validate and normalize POST /api/actions/macos/run-extract body. */
export function validateMacosExtractRequest(input = {}) {
  if (input === null) input = {};
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error('Request body must be an object.');
  assertKnownKeys(input, ['includeTests', 'includeGenerated', 'subpaths', 'limitFiles'], 'macOS extraction');
  const includeTests = input.includeTests ?? false;
  const includeGenerated = input.includeGenerated ?? false;
  if (typeof includeTests !== 'boolean') throw new Error('includeTests must be a boolean.');
  if (typeof includeGenerated !== 'boolean') throw new Error('includeGenerated must be a boolean.');
  const subpaths = normalizeSubpaths(input.subpaths);
  const limitFiles = input.limitFiles ?? null;
  if (limitFiles !== null && (!Number.isInteger(limitFiles) || limitFiles < 1 || limitFiles > MAX_EXTRACT_LIMIT_FILES)) {
    throw new Error(`limitFiles must be an integer between 1 and ${MAX_EXTRACT_LIMIT_FILES}.`);
  }
  return { includeTests, includeGenerated, subpaths, limitFiles };
}

/** Validate and normalize POST /api/actions/macos/import body. */
export function validateMacosImportRequest(input = {}) {
  if (input === null) input = {};
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error('Request body must be an object.');
  assertKnownKeys(input, ['batchSize'], 'macOS import');
  const batchSize = input.batchSize ?? 100000;
  if (!Number.isInteger(batchSize) || batchSize < MIN_IMPORT_BATCH_SIZE || batchSize > MAX_IMPORT_BATCH_SIZE) {
    throw new Error(`batchSize must be an integer between ${MIN_IMPORT_BATCH_SIZE} and ${MAX_IMPORT_BATCH_SIZE}.`);
  }
  return { batchSize };
}

/** Pure argument builder, exported for tests and API introspection. */
export function buildMacosExtractArgs(input = {}) {
  const config = getMacosConfig();
  const options = validateMacosExtractRequest(input);
  const args = [
    '--max-old-space-size=3584', '--expose-gc', '--import', 'tsx', config.extractorPath,
    '--source', config.sourceRoot, '--data-root', config.dataRoot,
  ];
  if (options.includeTests) args.push('--include-tests');
  if (options.includeGenerated) args.push('--include-generated');
  for (const subpath of options.subpaths) args.push('--subpath', subpath);
  if (options.limitFiles !== null) args.push('--limit-files', String(options.limitFiles));
  return { command: process.execPath, args, options };
}

function catalogExists(config) {
  return fs.existsSync(config.databasePath)
    && fs.existsSync(path.join(config.parquetDir, 'nodes.parquet'))
    && fs.existsSync(path.join(config.parquetDir, 'relationships.parquet'))
    && fs.existsSync(config.summaryPath);
}

function startManagedRun({ operation, label, command, args, env = {}, config, request = {} }) {
  ensureStateLoaded();
  refreshActiveRun();
  if (activeRun) {
    return {
      ok: false, running: true,
      error: `A macOS operation is already running (${activeRun.operation}).`,
      activeRun: publicRun(activeRun),
    };
  }
  fs.mkdirSync(config.orchestratorLogsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const logPath = path.join(config.orchestratorLogsDir, `${label}-${stamp}.log`);
  const logFd = fs.openSync(logPath, 'a');
  let child;
  try {
    child = spawn(command, args, {
      cwd: config.root,
      env: { ...process.env, ...env },
      detached: process.platform !== 'win32',
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
    });
  } finally {
    fs.closeSync(logFd);
  }
  const run = {
    id: randomUUID(), operation, label,
    pid: child.pid ?? null,
    startedAt: new Date().toISOString(), finishedAt: null,
    running: true, exitCode: null, signal: null, error: null,
    command, args, request, logPath,
    sourceRoot: config.sourceRoot, dataRoot: config.dataRoot, database: config.database,
  };
  activeRun = run;
  lastRun = null;
  const finalize = (exitCode, signal, error = null) => {
    if (!activeRun || activeRun.id !== run.id) return;
    lastRun = {
      ...run, running: false, finishedAt: new Date().toISOString(),
      exitCode: Number.isInteger(exitCode) ? exitCode : null,
      signal: signal || null, error: error ? String(error) : null,
    };
    activeRun = null;
    persistState();
  };
  child.once('error', error => finalize(null, null, error));
  child.once('exit', (code, signal) => finalize(code, signal));
  child.unref();
  persistState();
  return { ok: true, running: true, run: publicRun(run) };
}

/** Start full Swift extraction as a managed background process. */
export function startMacosExtract(input = {}) {
  const config = getMacosConfig();
  if (!fs.existsSync(config.sourceRoot) || !fs.statSync(config.sourceRoot).isDirectory()) {
    return { ok: false, notFound: true, error: `macOS source checkout not found: ${config.sourceRoot}` };
  }
  if (!fs.existsSync(config.extractorPath)) {
    return { ok: false, notFound: true, error: `macOS Swift extractor not found: ${config.extractorPath}` };
  }
  const built = buildMacosExtractArgs(input);
  return startManagedRun({
    operation: 'swift-extract', label: 'macos-extract',
    command: built.command, args: built.args, request: built.options, config,
  });
}

/** Import the already extracted macOS catalog into the isolated Neo4j DB. */
export function startMacosImport(input = {}) {
  const config = getMacosConfig();
  if (!fs.existsSync(config.importerWrapperPath)) {
    return { ok: false, notFound: true, error: `macOS Neo4j importer wrapper not found: ${config.importerWrapperPath}` };
  }
  if (!catalogExists(config)) {
    return { ok: false, notFound: true, error: `macOS catalog is missing under ${config.cacheDir}; run macOS extraction first.` };
  }
  const { batchSize } = validateMacosImportRequest(input);
  const args = [
    config.importerWrapperPath, 'import',
    '--data-root', config.dataRoot, '--batch-size', String(batchSize),
  ];
  return startManagedRun({
    operation: 'swift-import', label: 'macos-import',
    command: process.execPath, args,
    env: { GRAPH_MACOS_NEO4J_DATABASE: config.database },
    request: { batchSize }, config,
  });
}

/** Stop the active macOS extraction/import process tree. */
export function stopMacosOperation() {
  ensureStateLoaded();
  refreshActiveRun();
  if (!activeRun) {
    return {
      ok: true, running: false, stopped: false,
      message: 'No active macOS extraction or import is running.',
      lastRun: publicRun(lastRun),
    };
  }
  const run = activeRun;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(run.pid), '/T', '/F'], { windowsHide: true, timeout: 15000 });
  } else {
    try { process.kill(-run.pid, 'SIGTERM'); } catch { try { process.kill(run.pid, 'SIGTERM'); } catch {} }
  }
  lastRun = {
    ...run, running: false, finishedAt: new Date().toISOString(),
    exitCode: null, signal: 'stopped',
  };
  activeRun = null;
  persistState();
  return {
    ok: true, running: false, stopped: true, stoppedPids: [run.pid],
    lastRun: publicRun(lastRun, { tailLog: true }),
  };
}

function persistedSummary(config) {
  return readJsonIfExists(config.summaryPath);
}

function persistedValidation(config) {
  return readJsonIfExists(config.validationPath);
}

function artifactStatus(config) {
  return {
    duckdb: fileInfo(config.databasePath),
    nodesParquet: fileInfo(path.join(config.parquetDir, 'nodes.parquet')),
    relationshipsParquet: fileInfo(path.join(config.parquetDir, 'relationships.parquet')),
    provenanceParquet: fileInfo(path.join(config.parquetDir, 'provenance.parquet')),
    summary: fileInfo(config.summaryPath),
    validation: fileInfo(config.validationPath),
  };
}

/** Read-only description of configured macOS extraction and available artifacts. */
export function getMacosExtractionPlan() {
  const config = getMacosConfig();
  ensureStateLoaded();
  return {
    ok: true,
    extractor: 'graphkoda-swift-full/0.1',
    sourceRoot: config.sourceRoot,
    dataRoot: config.dataRoot,
    database: config.database,
    language: 'swift',
    defaultScope: {
      includeTests: false, includeGenerated: false, subpaths: [], limitFiles: null,
      covers: 'All production Swift under Telegram-Mac, packages (including packages/Loom) and initialized submodules/telegram-ios.',
      excludes: ['.loom documents', 'Objective-C/C++/Rust native submodules', 'Tests and Generated by default'],
    },
    endpoints: {
      status: '/api/macos/extract/status',
      run: '/api/actions/macos/run-extract',
      stop: '/api/actions/macos/stop',
      neo4jStatus: '/api/macos/neo4j/status',
      import: '/api/actions/macos/import',
    },
    limits: {
      maxExtractLimitFiles: MAX_EXTRACT_LIMIT_FILES,
      minImportBatchSize: MIN_IMPORT_BATCH_SIZE,
      maxImportBatchSize: MAX_IMPORT_BATCH_SIZE,
      defaultImportBatchSize: 100000,
    },
    referenceFullRun: {
      files: 10844, sourceBytes: 173855317,
      nodes: 3556586, relationships: 7434611,
      callCallsResolved: 289161, callConstructors: 68996,
      neo4jNodes: 3556588, neo4jRelationships: 7434611,
      extractionSeconds: 921.141, importSeconds: 1521.862,
      validationOk: true,
    },
    artifacts: artifactStatus(config),
    lastSummary: persistedSummary(config),
    validation: persistedValidation(config),
    running: Boolean(activeRun),
  };
}

/** Read-only status of the managed macOS operation and persisted extraction results. */
export function getMacosExtractionStatus({ tailLog = false, tailLines = null } = {}) {
  const config = getMacosConfig();
  ensureStateLoaded();
  refreshActiveRun();
  const normalizedTailLines = tailLines === null || tailLines === undefined
    ? null : Number.parseInt(tailLines, 10);
  return {
    ok: true,
    running: Boolean(activeRun),
    activeRun: publicRun(activeRun, { tailLog, tailLines: normalizedTailLines }),
    lastRun: publicRun(lastRun, { tailLog, tailLines: normalizedTailLines }),
    sourceRoot: config.sourceRoot,
    dataRoot: config.dataRoot,
    database: config.database,
    artifacts: artifactStatus(config),
    summary: persistedSummary(config),
    validation: persistedValidation(config),
  };
}

function neo4jNumber(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return value;
  if (typeof value?.toNumber === 'function') return value.toNumber();
  const parsed = Number(value.toString?.() ?? value);
  return Number.isFinite(parsed) ? parsed : null;
}

function temporalString(value) {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? value : String(value);
}

/** Read counts/provenance from the isolated macOS Neo4j database only. */
export async function getMacosNeo4jStatus(driver) {
  const config = getMacosConfig();
  if (['neo4j', 'system'].includes(config.database)) {
    throw new Error('Refusing to inspect the web/system Neo4j database through the macOS status endpoint.');
  }
  let session;
  try {
    session = driver.session({ database: config.database, defaultAccessMode: neo4j.session.READ });
    const nodesResult = await session.run('MATCH (n) RETURN count(n) AS nodes');
    const relationshipsResult = await session.run('MATCH ()-[r]->() RETURN count(r) AS relationships');
    const provenanceResult = await session.run(
      'MATCH (p:ExtractionProvenance) RETURN p.id AS id, p.source_revision AS sourceRevision, p.source_dirty_fingerprint AS sourceDirtyFingerprint, p.extracted_at AS extractedAt ORDER BY p.extracted_at DESC LIMIT 5',
    );
    const runsResult = await session.run(
      'MATCH (r:GraphImportRun) RETURN r.counts_json AS countsJson, r.elapsed_seconds AS elapsedSeconds, r.completed_at AS completedAt, r.provenance_ids AS provenanceIds ORDER BY r.completed_at DESC LIMIT 1',
    );
    let lastImport = null;
    const run = runsResult.records[0];
    if (run) {
      let counts = null;
      try { counts = JSON.parse(run.get('countsJson')); } catch {}
      lastImport = {
        counts,
        elapsedSeconds: neo4jNumber(run.get('elapsedSeconds')),
        completedAt: temporalString(run.get('completedAt')),
        provenanceIds: run.get('provenanceIds') || [],
      };
    }
    return {
      ok: true,
      database: config.database,
      exists: true, online: true,
      totalNodes: neo4jNumber(nodesResult.records[0]?.get('nodes')),
      totalRelationships: neo4jNumber(relationshipsResult.records[0]?.get('relationships')),
      provenance: provenanceResult.records.map(record => ({
        id: record.get('id'), sourceRevision: record.get('sourceRevision'),
        sourceDirtyFingerprint: record.get('sourceDirtyFingerprint'),
        extractedAt: temporalString(record.get('extractedAt')),
      })),
      lastImport,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const missing = error?.code === 'Neo.ClientError.Database.DatabaseNotFound' || /database.*not found|does not exist/i.test(message);
    return {
      ok: !missing ? false : true,
      database: config.database,
      exists: false, online: false,
      error: message,
    };
  } finally {
    try { await session?.close(); } catch {}
  }
}

/** Test seam: reset process-local job tracking (does not kill a running child). */
export function __resetMacosStateForTests() {
  activeRun = null;
  lastRun = null;
  stateLoaded = true;
}
