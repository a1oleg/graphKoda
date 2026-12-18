#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { config } from 'dotenv';
import neo4j from 'neo4j-driver';

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const envPath = path.join(root, 'graph', '.env');
config({ path: envPath });

const image = process.env.TELEGRAM_NEO4J_IMAGE || 'neo4j:2026.10-enterprise';
const volume = 'graphkoda-telegram-neo4j-data';
const container = 'graphkoda-telegram-neo4j';
const composeFile = path.join(root, 'docker-compose.neo4j.yml');
const uri = process.env.NEO4J_URI || 'neo4j://127.0.0.1:7687';
const username = process.env.NEO4J_USER || process.env.NEO4J_USERNAME || 'neo4j';
const password = process.env.NEO4J_PASSWORD;
const database = process.env.NEO4J_DATABASE || process.env.NEO4J_DB || 'neo4j';

function usage() {
  console.log(`Usage:
  node dev/neo4j/telegramGraph.mjs bootstrap [--dump PATH]
  node dev/neo4j/telegramGraph.mjs up
  node dev/neo4j/telegramGraph.mjs down
  node dev/neo4j/telegramGraph.mjs status
  node dev/neo4j/telegramGraph.mjs reload --dump PATH
  node dev/neo4j/telegramGraph.mjs logs`);
}

function argument(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function docker(args, { inherit = false, allowFailure = false } = {}) {
  const result = spawnSync('docker', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: inherit ? 'inherit' : 'pipe',
    windowsHide: true,
  });
  if (result.status !== 0 && !allowFailure) {
    throw new Error(`docker ${args.join(' ')} failed: ${(result.stderr || result.stdout || '').trim()}`);
  }
  return result;
}

function compose(args, options = {}) {
  return docker(['compose', '--env-file', envPath, '-f', composeFile, ...args], {
    inherit: true,
    ...options,
  });
}

function imageExists() {
  return docker(['image', 'inspect', image], { allowFailure: true }).status === 0;
}

function volumeExists() {
  return docker(['volume', 'inspect', volume], { allowFailure: true }).status === 0;
}

function ensureImage() {
  if (imageExists()) return;
  console.log(`[telegram-neo4j] pulling ${image}`);
  docker(['pull', image], { inherit: true });
}

function ensureVolume() {
  if (!volumeExists()) docker(['volume', 'create', volume], { inherit: true });
}

function loadDump(dumpArgument) {
  if (!dumpArgument) throw new Error('--dump PATH is required when the persistent volume has no database.');
  const dumpPath = path.resolve(root, dumpArgument);
  if (!fs.existsSync(dumpPath) || !fs.statSync(dumpPath).isFile()) {
    throw new Error(`Neo4j dump not found: ${dumpPath}`);
  }
  ensureImage();
  ensureVolume();
  const hostDump = dumpPath.replaceAll('\\', '/');
  console.log(`[telegram-neo4j] loading ${dumpPath} into persistent volume ${volume}`);
  docker([
    'run', '--rm',
    '-e', 'NEO4J_ACCEPT_LICENSE_AGREEMENT=yes',
    '--entrypoint', 'neo4j-admin',
    '-v', `${hostDump}:/backups/neo4j.dump:ro`,
    '-v', `${volume}:/data`,
    image,
    'database', 'load', 'neo4j', '--from-path=/backups', '--overwrite-destination=true',
  ], { inherit: true });
}

async function waitReady(timeoutMs = 120000) {
  if (!password) throw new Error('NEO4J_PASSWORD is required in graph/.env.');
  const driver = neo4j.driver(uri, neo4j.auth.basic(username, password));
  const deadline = Date.now() + timeoutMs;
  let lastError = '';
  try {
    while (Date.now() < deadline) {
      let session;
      try {
        session = driver.session({ database });
        await session.run('RETURN 1 AS ready');
        return;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      } finally {
        await session?.close();
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
    throw new Error(`Neo4j did not become ready within ${timeoutMs} ms: ${lastError}`);
  } finally {
    await driver.close();
  }
}

async function graphCounts() {
  if (!password) return null;
  const driver = neo4j.driver(uri, neo4j.auth.basic(username, password));
  const session = driver.session({ database, defaultAccessMode: neo4j.session.READ });
  try {
    const result = await session.run(`
      MATCH (n)
      WITH count(n) AS nodes
      MATCH ()-[r]->()
      RETURN nodes, count(r) AS relationships
    `);
    const record = result.records[0];
    return {
      nodes: Number(record.get('nodes')?.toString?.() || record.get('nodes')),
      relationships: Number(record.get('relationships')?.toString?.() || record.get('relationships')),
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  } finally {
    await session.close();
    await driver.close();
  }
}

function startContainer() {
  ensureImage();
  compose(['up', '-d']);
}

async function bootstrap() {
  const dump = argument('--dump');
  let loadedBeforeStart = false;
  if (!volumeExists()) {
    if (!dump) {
      throw new Error('Persistent volume is missing. Run bootstrap with --dump PATH once.');
    }
    ensureImage();
    ensureVolume();
    loadDump(dump);
    loadedBeforeStart = true;
  }
  startContainer();
  await waitReady();
  if (!loadedBeforeStart && dump) {
    const counts = await graphCounts();
    if (counts?.nodes === 0) {
      console.log('[telegram-neo4j] volume is empty; loading dump into the persistent volume');
      compose(['down']);
      loadDump(dump);
      startContainer();
      await waitReady();
    }
  }
  const counts = await graphCounts();
  console.log(JSON.stringify({ ok: true, uri, volume, container, counts }, null, 2));
}

async function up() {
  if (!volumeExists()) {
    throw new Error('Persistent volume is missing. Run bootstrap with --dump PATH once.');
  }
  startContainer();
  await waitReady();
  console.log(JSON.stringify({ ok: true, uri, volume, container }, null, 2));
}

function down() {
  compose(['down']);
  console.log(JSON.stringify({ ok: true, stopped: container, volumePreserved: volume }, null, 2));
}

async function status() {
  const inspect = docker(['inspect', '--format', '{{json .State}}', container], { allowFailure: true });
  const state = inspect.status === 0 ? JSON.parse(inspect.stdout || '{}') : null;
  const counts = await graphCounts();
  console.log(JSON.stringify({
    ok: true,
    uri,
    image,
    container,
    state,
    volume: { name: volume, exists: volumeExists() },
    counts,
  }, null, 2));
}

async function reload() {
  const dump = argument('--dump');
  if (!dump) throw new Error('--dump PATH is required for reload.');
  ensureImage();
  ensureVolume();
  compose(['down']);
  loadDump(dump);
  startContainer();
  await waitReady();
  const counts = await graphCounts();
  console.log(JSON.stringify({ ok: true, reloaded: dump, uri, volume, counts }, null, 2));
}

const command = process.argv[2];
if (!command || command === 'help' || command === '--help') {
  usage();
} else if (command === 'bootstrap') {
  await bootstrap();
} else if (command === 'up') {
  await up();
} else if (command === 'down') {
  down();
} else if (command === 'status') {
  await status();
} else if (command === 'reload') {
  await reload();
} else if (command === 'logs') {
  compose(['logs', '--tail', '80', 'neo4j-telegram'], { inherit: true });
} else {
  usage();
  process.exitCode = 1;
}
