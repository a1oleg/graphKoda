#!/usr/bin/env node
/**
 * Incremental CFG/dataflow overlay generator for the Swift graph.
 *
 * It parses the Swift source with the same tree-sitter parser as extract.mjs,
 * computes structural CFG/expression-flow edges with cfg.mjs and writes a
 * JSONL overlay. It does not rebuild the main catalog or touch Neo4j; the
 * patch step applies the overlay to DuckDB/Neo4j without a full reimport.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSwiftParser, listSwiftFiles } from './indexer.mjs';
import { buildSwiftCfg } from './cfg.mjs';
import { buildSwiftValueFlow } from './valueflow.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOL_ROOT = path.resolve(HERE, '../../..');
const DEFAULT_SOURCE = path.resolve(TOOL_ROOT, '..', 'telegram-macos');
const DEFAULT_OUTPUT = path.resolve(TOOL_ROOT, '..', 'graphKoda-data', 'telegram-macos', 'logs', 'swift-cfg-overlay.jsonl');
const DEFAULT_TYPE_MEMBER_INDEX = path.resolve(TOOL_ROOT, '..', 'graphKoda-data', 'telegram-macos', 'logs', 'swift-type-member-index.json');

function option(argv, name, fallback) {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
}

const argv = process.argv.slice(2);
const sourceRoot = path.resolve(option(argv, '--source', DEFAULT_SOURCE));
const output = path.resolve(option(argv, '--output', DEFAULT_OUTPUT));
const limit = Number(option(argv, '--limit-files', '0')) || null;
const valueflowOnly = argv.includes('--valueflow-only');
const cfgOnly = argv.includes('--cfg-only');
const typeMemberIndexPath = path.resolve(option(argv, '--type-member-index', DEFAULT_TYPE_MEMBER_INDEX));
let typeMemberIndex = null;
if (fs.existsSync(typeMemberIndexPath)) {
  const rawIndex = JSON.parse(fs.readFileSync(typeMemberIndexPath, 'utf8'));
  const members = new Map();
  const byPropertyId = new Map();
  for (const [typeName, properties] of Object.entries(rawIndex.typeMembers || {})) {
    const memberMap = new Map();
    for (const [memberName, info] of Object.entries(properties || {})) {
      memberMap.set(memberName, info);
      byPropertyId.set(info.id, info);
    }
    members.set(typeName, memberMap);
  }
  typeMemberIndex = { members, byPropertyId };
}
const files = listSwiftFiles(sourceRoot, {
  includeTests: false, includeGenerated: false, subpaths: [], limitFiles: limit,
});
fs.mkdirSync(path.dirname(output), { recursive: true });
const out = fs.openSync(output, 'w');
const parser = await createSwiftParser();
const startedAt = Date.now();
const stats = { files: 0, edges: 0, byType: {}, missingEndpoints: 0, errors: [] };
try {
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    let tree;
    try {
      const source = fs.readFileSync(path.join(sourceRoot, file), 'utf8');
      tree = parser.parse(source);
      const edges = cfgOnly
        ? buildSwiftCfg({ file, tree })
        : (valueflowOnly
          ? buildSwiftValueFlow({ file, tree, typeMemberIndex })
          : [...buildSwiftCfg({ file, tree }), ...buildSwiftValueFlow({ file, tree, typeMemberIndex })]);
      for (const edge of edges) {
        fs.writeSync(out, `${JSON.stringify(edge)}\n`);
        stats.edges += 1;
        stats.byType[edge.type] = (stats.byType[edge.type] || 0) + 1;
      }
      stats.files += 1;
    } catch (error) {
      stats.errors.push({ file, error: String(error?.message || error) });
    } finally {
      if (tree && typeof tree.delete === 'function') tree.delete();
    }
    if ((index + 1) % 100 === 0) {
      if (global.gc) global.gc();
      await new Promise(resolve => setImmediate(resolve));
      if (global.gc) global.gc();
    }
    if ((index + 1) % 500 === 0 || index + 1 === files.length) {
      console.error(`[swift:cfg-overlay] files=${index + 1}/${files.length} edges=${stats.edges} elapsedSec=${((Date.now() - startedAt) / 1000).toFixed(1)}`);
    }
  }
} finally {
  fs.closeSync(out);
}
stats.elapsedMs = Date.now() - startedAt;
const statsPath = `${output}.stats.json`;
fs.writeFileSync(statsPath, `${JSON.stringify(stats, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({ ...stats, output, statsPath }));
