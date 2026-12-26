#!/usr/bin/env node
/**
 * Full Swift function-flow extractor for the Telegram macOS checkout.
 *
 * Usage (from graphKoda root):
 *   node --import tsx graph/static-extract/swift/extract.mjs
 *
 * It performs two passes over the selected Swift sources:
 *   1. declaration index (types, callables, properties, aliases, imports);
 *   2. graph emission into a fresh graphKoda DuckDB/Parquet staging catalog.
 *
 * The default scope is all production Swift under C:/GitHub/telegram-macos
 * (superproject + initialized Loom and telegram-ios submodules), excluding
 * Tests and Generated paths. Use --include-tests/--include-generated for the
 * widest scope.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { FunctionFlowDuckdbStage } from '../ts/functionFlowDuckdbStage.ts';
import { captureExtractionProvenance, verifyExtractionInputs } from '../../../dev/extractionProvenance.mjs';
import { createSwiftParser, listSwiftFiles, buildSwiftIndex } from './indexer.mjs';
import { SwiftGraphEmitter } from './emitter.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOL_ROOT = path.resolve(HERE, '../../..');
const DEFAULT_SOURCE = path.resolve(TOOL_ROOT, '..', 'telegram-macos');
const DEFAULT_DATA_ROOT = path.resolve(TOOL_ROOT, '..', 'graphKoda-data', 'telegram-macos');
const EXTRACTOR_VERSION = 'graphkoda-swift-full/0.1';

function usage() {
  return [
    'Usage: node --import tsx graph/static-extract/swift/extract.mjs [options]',
    '',
    'Options:',
    '  --source <dir>          Telegram macOS checkout (default: ../telegram-macos)',
    '  --data-root <dir>       Isolated macOS data root (default: ../graphKoda-data/telegram-macos)',
    '  --include-tests         Include Swift files under Tests/tests and *Tests.swift',
    '  --include-generated     Include Generated/generated paths',
    '  --subpath <rel>         Restrict to a repo-relative path prefix (repeatable)',
    '  --limit-files <n>       Debug cap on the number of selected files',
    '  --skip-stage            Parse + emit in memory only; do not touch DuckDB/Parquet',
    '  --out-summary <file>    Summary JSON path (default: <data-root>/logs/swift-extraction-summary.json)',
    '  --help                  Show this help',
  ].join('\n');
}

function parseArgs(argv) {
  const opts = {
    source: DEFAULT_SOURCE, dataRoot: DEFAULT_DATA_ROOT, includeTests: false,
    includeGenerated: false, subpaths: [], limitFiles: null, skipStage: false,
    outSummary: null,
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
      case '--source': opts.source = need(); break;
      case '--data-root': opts.dataRoot = need(); break;
      case '--include-tests': opts.includeTests = true; break;
      case '--include-generated': opts.includeGenerated = true; break;
      case '--subpath': opts.subpaths.push(need().replaceAll('\\', '/')); break;
      case '--limit-files': opts.limitFiles = Number(need()); break;
      case '--skip-stage': opts.skipStage = true; break;
      case '--out-summary': opts.outSummary = need(); break;
      default: throw new Error(`Unknown argument: ${arg}\n\n${usage()}`);
    }
  }
  if (opts.limitFiles !== null && (!Number.isInteger(opts.limitFiles) || opts.limitFiles < 1)) throw new Error('--limit-files must be a positive integer');
  opts.source = path.resolve(opts.source);
  opts.dataRoot = path.resolve(opts.dataRoot);
  return opts;
}

function git(dir, args) {
  try {
    return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

function submoduleRevisions(sourceRoot) {
  const text = git(sourceRoot, ['submodule', 'status']);
  if (!text) return [];
  return text.split(/\r?\n/).filter(Boolean).map(line => {
    const match = /^([ +-])([0-9a-f]{40,64})\s+(.+?)(?:\s+\(.*\))?$/.exec(line);
    return match ? { state: match[1] === '-' ? 'uninitialized' : (match[1] === '+' ? 'different-commit' : 'initialized'), commit: match[2], path: match[3] } : { raw: line };
  });
}

function provenanceFor(opts, files, fileScopeBytes) {
  const provenance = captureExtractionProvenance({ toolRoot: TOOL_ROOT, sourceRoot: opts.source });
  provenance.swift_extractor = EXTRACTOR_VERSION;
  provenance.swift_scope = {
    includeTests: opts.includeTests, includeGenerated: opts.includeGenerated,
    subpaths: opts.subpaths, limitFiles: opts.limitFiles,
    filesSelected: files.length, sourceBytes: fileScopeBytes,
    initializedSubmodules: submoduleRevisions(opts.source).filter(item => item.state === 'initialized'),
  };
  return provenance;
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(opts.source) || !fs.statSync(opts.source).isDirectory()) {
    throw new Error(`Source checkout does not exist: ${opts.source}`);
  }
  const cacheDir = path.join(opts.dataRoot, 'cache');
  const databasePath = path.join(cacheDir, 'function-flow.duckdb');
  const parquetDir = path.join(cacheDir, 'function-flow-parquet');
  const summaryPath = path.resolve(opts.outSummary || path.join(opts.dataRoot, 'logs', 'swift-extraction-summary.json'));
  const startedAt = Date.now();
  console.error(`[swift:extract] source=${opts.source} dataRoot=${opts.dataRoot}`);
  console.error(`[swift:extract] scanning Swift files includeTests=${opts.includeTests} includeGenerated=${opts.includeGenerated}${opts.subpaths.length ? ` subpaths=${opts.subpaths.join(',')}` : ''}`);
  const files = listSwiftFiles(opts.source, {
    includeTests: opts.includeTests, includeGenerated: opts.includeGenerated,
    subpaths: opts.subpaths, limitFiles: opts.limitFiles,
  });
  if (files.length === 0) throw new Error('No Swift source files selected.');
  let sourceBytes = 0;
  for (const file of files) sourceBytes += fs.statSync(path.join(opts.source, file)).size;
  console.error(`[swift:extract] selected files=${files.length} bytes=${sourceBytes}`);

  const parser = await createSwiftParser();
  const index = await buildSwiftIndex(opts.source, files, { parser });
  console.error(`[swift:index] done ${JSON.stringify(index.metrics)}`);
  if (global.gc) global.gc();
  await new Promise(resolve => setImmediate(resolve));
  if (global.gc) global.gc();
  const provenance = provenanceFor(opts, files, sourceBytes);
  console.error(`[swift:provenance] id=${provenance.id} sourceRevision=${provenance.source_revision} dirty=${provenance.source_dirty_fingerprint ?? 'clean'}`);
  if (global.gc) global.gc();
  await new Promise(resolve => setImmediate(resolve));
  if (global.gc) global.gc();

  let stage = null;
  if (!opts.skipStage) {
    stage = await FunctionFlowDuckdbStage.create(databasePath, parquetDir, undefined, provenance);
    console.error(`[swift:stage] initialized duckdb=${databasePath} parquet=${parquetDir}`);
  }
  const emitter = new SwiftGraphEmitter({ index, stage, sourceRoot: opts.source, provenance });
  let stageCounts = null;
  try {
    const emitStarted = Date.now();
    for (let fileNumber = 0; fileNumber < files.length; fileNumber += 1) {
      const file = files[fileNumber];
      const source = fs.readFileSync(path.join(opts.source, file), 'utf8');
      let tree;
      try {
        tree = parser.parse(source);
      } catch (error) {
        console.error(`[swift:emit] parse failed file=${file} error=${String(error)}`);
        continue;
      }
      try {
        emitter.processFile(file, source, tree);
      } finally {
        if (typeof tree.delete === 'function') tree.delete();
      }
      if ((fileNumber + 1) % 100 === 0) {
        if (global.gc) global.gc();
        // Yield so N-API finalizers actually release the native TSTree objects.
        await new Promise(resolve => setImmediate(resolve));
        if (global.gc) global.gc();
      }
      if ((fileNumber + 1) % 500 === 0 || fileNumber + 1 === files.length) {
        console.error(`[swift:emit] files=${fileNumber + 1}/${files.length} nodes=${emitter.stats.nodes} rels=${emitter.stats.relationships} calls=${emitter.stats.calls} elapsedSec=${((Date.now() - emitStarted) / 1000).toFixed(1)}`);
      }
    }
    verifyExtractionInputs(provenance, { toolRoot: TOOL_ROOT, sourceRoot: opts.source });
    if (stage) {
      console.error('[swift:stage] finalizing DuckDB + Parquet');
      stageCounts = await stage.finalize();
      console.error(`[swift:stage] finalized ${JSON.stringify(stageCounts)}`);
      stage = null;
    }
  } finally {
    if (stage) stage.close();
  }

  const topUnresolved = Object.entries(emitter.stats.unresolvedCallNames)
    .sort((a, b) => b[1] - a[1]).slice(0, 100);
  const { unresolvedCallNames, ...emitterSummary } = emitter.stats;
  const summary = {
    ok: true,
    extractor: EXTRACTOR_VERSION,
    startedAt: new Date(startedAt).toISOString(),
    completedAt: new Date().toISOString(),
    timings: {
      indexMs: index.metrics.elapsedMs,
      totalMs: Date.now() - startedAt,
    },
    scope: {
      source: opts.source, dataRoot: opts.dataRoot,
      includeTests: opts.includeTests, includeGenerated: opts.includeGenerated,
      subpaths: opts.subpaths, limitFiles: opts.limitFiles,
      files: files.length, sourceBytes,
    },
    artifacts: stageCounts ? {
      duckdb: databasePath, parquetDir, summary: summaryPath,
    } : null,
    provenance,
    index: index.metrics,
    indexErrorCount: index.errors.length,
    indexErrorsSample: index.errors.slice(0, 80),
    stage: stageCounts,
    emitter: {
      ...emitterSummary,
      topUnresolvedCallNames: topUnresolved,
    },
    notes: [
      'Syntax-level heuristic resolver; no Swift compiler/type checker.',
      'Only Swift sources are covered; .loom documents, ObjC/C++/Rust/C++ native submodules are outside this extractor.',
      'Tests and Generated paths are excluded by default; use --include-tests/--include-generated to widen scope.',
      'Existing Telegram web DuckDB/Neo4j assets are not touched; all writes go to --data-root.',
    ],
  };
  writeJson(summaryPath, summary);
  console.log(JSON.stringify({
    ok: true, summary: summaryPath,
    files: files.length, sourceBytes, stage: stageCounts,
    nodesByKind: emitter.stats.nodesByKind,
    relationshipsByType: emitter.stats.relationshipsByType,
    callResolution: emitter.stats.callResolution,
    callResolutionReasons: emitter.stats.callResolutionReasons,
    topUnresolvedCallNames: topUnresolved.slice(0, 20),
    timings: summary.timings,
  }, null, 2));
}

main().then(() => process.exit(0)).catch(error => {
  console.error(error instanceof Error ? error.stack || error.message : String(error));
  process.exit(1);
});
