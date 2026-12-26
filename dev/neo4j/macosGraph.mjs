#!/usr/bin/env node
/**
 * Safe macOS graph database wrapper around graphKoda's existing importer.
 *
 * It only ever targets a dedicated database (default: telegram-macos). The
 * Telegram web database `neo4j` is deliberately rejected by name.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { config } from 'dotenv';
import neo4j from 'neo4j-driver';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
config({ path: path.join(root, 'graph', '.env'), quiet: true });

const database = process.env.GRAPH_MACOS_NEO4J_DATABASE || 'telegram-macos';
const uri = process.env.NEO4J_URI || 'neo4j://127.0.0.1:7687';
const username = process.env.NEO4J_USER || process.env.NEO4J_USERNAME || 'neo4j';
const password = process.env.NEO4J_PASSWORD;
const defaultDataRoot = path.resolve(root, '..', 'graphKoda-data', 'telegram-macos');

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (!password) fail('NEO4J_PASSWORD is missing in graph/.env');
if (!database || ['neo4j', 'system'].includes(database)) {
  fail(`Refusing to touch the web/system Neo4j database. Got: ${database}. Use an isolated name like telegram-macos.`);
}
if (!/^[A-Za-z][A-Za-z0-9.-]*$/.test(database)) fail(`Invalid Neo4j database name: ${database}`);

const num = value => (typeof value === 'number' ? value : Number(value?.toString?.() ?? value));

function args() {
  const result = { _: [] };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--data-root') result.dataRoot = path.resolve(argv[++i]);
    else if (arg === '--batch-size') result.batchSize = Number(argv[++i]);
    else result._.push(arg);
  }
  result._ = result._.filter(Boolean);
  result.dataRoot ??= defaultDataRoot;
  result.batchSize ??= 100000;
  return result;
}

function makeDriver() {
  return neo4j.driver(uri, neo4j.auth.basic(username, password), { connectionTimeout: 15000 });
}

async function serverDatabases(driver) {
  const session = driver.session({ database: 'system', defaultAccessMode: neo4j.session.READ });
  try {
    const result = await session.run('SHOW DATABASES YIELD name, currentStatus, default, home');
    return result.records.map(record => ({
      name: record.get('name'), currentStatus: record.get('currentStatus'),
      default: record.get('default'), home: record.get('home'),
    }));
  } finally {
    await session.close();
  }
}

async function ensureDatabase(driver) {
  let list = await serverDatabases(driver);
  let entry = list.find(item => item.name === database);
  if (!entry) {
    console.error(`[macos-neo4j] creating database ${database}`);
    const session = driver.session({ database: 'system' });
    try {
      await session.run(`CREATE DATABASE \`${database}\``);
    } finally {
      await session.close();
    }
  }
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    list = await serverDatabases(driver);
    entry = list.find(item => item.name === database);
    if (entry?.currentStatus === 'online') return entry;
    if (entry?.currentStatus === 'offline') throw new Error(`Database ${database} is offline; inspect Neo4j logs before importing.`);
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error(`Database ${database} did not become online in time.`);
}

async function graphStatus(driver) {
  const list = await serverDatabases(driver);
  const entry = list.find(item => item.name === database);
  if (!entry) return { database, uri, exists: false, databases: list };
  if (entry.currentStatus !== 'online') return { database, uri, exists: true, status: entry.currentStatus };
  const result = { database, uri, exists: true, status: entry.currentStatus };
  const session = driver.session({ database, defaultAccessMode: neo4j.session.READ });
  try {
    const nodeCount = await session.run('MATCH (n) RETURN count(n) AS nodes');
    const relationshipCount = await session.run('MATCH ()-[r]->() RETURN count(r) AS relationships');
    result.nodes = num(nodeCount.records[0]?.get('nodes'));
    result.relationships = num(relationshipCount.records[0]?.get('relationships'));
    const labels = await session.run('MATCH (n) UNWIND labels(n) AS label RETURN label, count(*) AS count ORDER BY count DESC LIMIT 25');
    result.topLabels = labels.records.map(record => ({ label: record.get('label'), count: num(record.get('count')) }));
    const rels = await session.run('MATCH ()-[r]->() RETURN type(r) AS type, count(*) AS count ORDER BY count DESC LIMIT 25');
    result.topRelationshipTypes = rels.records.map(record => ({ type: record.get('type'), count: num(record.get('count')) }));
    const runs = await session.run('MATCH (run:GraphImportRun) RETURN properties(run) AS run ORDER BY run.completed_at DESC LIMIT 3');
    result.lastImports = runs.records.map(record => record.get('run'));
  } finally {
    await session.close();
  }
  return result;
}

function pythonExecutable() {
  const candidates = process.platform === 'win32'
    ? [path.join(root, '.venv', 'Scripts', 'python.exe'), 'python']
    : [path.join(root, '.venv', 'bin', 'python3'), path.join(root, '.venv', 'bin', 'python'), 'python3', 'python'];
  for (const candidate of candidates) {
    if (candidate.includes(path.sep) && !fs.existsSync(candidate)) continue;
    const test = spawnSync(candidate, ['--version'], { encoding: 'utf8', windowsHide: true });
    if (test.status === 0) return candidate;
  }
  throw new Error('No Python executable found for graphKoda importer.');
}

async function importCatalog(options) {
  const cacheDir = path.join(options.dataRoot, 'cache');
  const stagingPath = path.join(cacheDir, 'function-flow.duckdb');
  const parquetDir = path.join(cacheDir, 'function-flow-parquet');
  if (!fs.existsSync(stagingPath) || !fs.existsSync(path.join(parquetDir, 'nodes.parquet')) || !fs.existsSync(path.join(parquetDir, 'relationships.parquet'))) {
    fail(`MacOS catalog is missing under ${cacheDir}. Run the Swift extractor first.`);
  }
  const driver = makeDriver();
  try {
    const entry = await ensureDatabase(driver);
    console.error(`[macos-neo4j] importing into database=${database} status=${entry.currentStatus} source=${options.dataRoot}`);
    const python = pythonExecutable();
    const importer = path.join(root, 'graph', 'static-extract', 'py', 'fromPreGraphToNeo4j.py');
    const result = spawnSync(python, [
      importer, 'func', '--catalog-only',
      '--staging-path', stagingPath, '--parquet-dir', parquetDir,
      '--batch-size', String(options.batchSize),
    ], {
      cwd: root,
      env: { ...process.env, NEO4J_DATABASE: database },
      stdio: 'inherit',
      windowsHide: true,
    });
    if (result.error) throw result.error;
    if (result.status !== 0) process.exit(result.status ?? 1);
    console.log(JSON.stringify({ ok: true, database, status: await graphStatus(driver) }, null, 2));
  } finally {
    await driver.close();
  }
}

async function main() {
  const options = args();
  const command = options._[0] || 'status';
  if (command === 'help' || command === '--help') {
    console.log(`Usage: node dev/neo4j/macosGraph.mjs <command> [--data-root DIR] [--batch-size N]\n\nCommands:\n  status   Show isolated macOS database status/counts\n  ensure   Create database ${database} if missing and wait until online\n  import   Import the existing Swift catalog into ${database} (clears only this database)\n\nEnvironment override: GRAPH_MACOS_NEO4J_DATABASE (web/system names are rejected).`);
    return;
  }
  const driver = makeDriver();
  try {
    if (command === 'status') {
      console.log(JSON.stringify(await graphStatus(driver), null, 2));
    } else if (command === 'ensure') {
      console.log(JSON.stringify(await ensureDatabase(driver), null, 2));
    } else if (command === 'import') {
      await importCatalog(options);
    } else {
      fail(`Unknown command: ${command}`);
    }
  } finally {
    await driver.close();
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  process.exit(1);
});
