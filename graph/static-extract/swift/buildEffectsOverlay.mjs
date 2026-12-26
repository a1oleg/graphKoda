#!/usr/bin/env node
/** Emit Call-node effects (await/try) as an incremental property overlay. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSwiftParser, listSwiftFiles } from './indexer.mjs';
import { stableIdFor } from './syntax.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOOL_ROOT = path.resolve(HERE, '../../..');
const DEFAULT_SOURCE = path.resolve(TOOL_ROOT, '..', 'telegram-macos');
const DEFAULT_OUTPUT = path.resolve(TOOL_ROOT, '..', 'graphKoda-data', 'telegram-macos', 'logs', 'swift-effects-overlay.jsonl');
function option(argv, name, fallback) {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
}
const argv = process.argv.slice(2);
const sourceRoot = path.resolve(option(argv, '--source', DEFAULT_SOURCE));
const output = path.resolve(option(argv, '--output', DEFAULT_OUTPUT));
const files = listSwiftFiles(sourceRoot, { includeTests: false, includeGenerated: false, subpaths: [], limitFiles: null });
fs.mkdirSync(path.dirname(output), { recursive: true });
const out = fs.openSync(output, 'w');
const parser = await createSwiftParser();
const startedAt = Date.now();
const stats = { files: 0, callsWithEffects: 0, await: 0, try: 0, tryOptional: 0, tryForce: 0 };
function callEffects(node) {
  const effects = {};
  let current = node.parent;
  while (current && (current.type === 'try_expression' || current.type === 'await_expression')) {
    if (current.type === 'await_expression') effects.callHasAwait = true;
    if (current.type === 'try_expression') {
      effects.callTryKind = /^\s*try!/.test(current.text) ? 'force'
        : (/^\s*try\?/.test(current.text) ? 'optional' : 'try');
    }
    current = current.parent;
  }
  return effects;
}
try {
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    let tree;
    try {
      tree = parser.parse(fs.readFileSync(path.join(sourceRoot, file), 'utf8'));
      for (const node of tree.rootNode.descendantsOfType('call_expression')) {
        const props = callEffects(node);
        if (Object.keys(props).length === 0) continue;
        fs.writeSync(out, `${JSON.stringify({ id: stableIdFor(file, node), props })}\n`);
        stats.callsWithEffects += 1;
        if (props.callHasAwait) stats.await += 1;
        if (props.callTryKind === 'try') stats.try += 1;
        else if (props.callTryKind === 'optional') stats.tryOptional += 1;
        else if (props.callTryKind === 'force') stats.tryForce += 1;
      }
      stats.files += 1;
    } finally {
      if (tree && typeof tree.delete === 'function') tree.delete();
    }
    if ((index + 1) % 250 === 0) {
      if (global.gc) global.gc();
      await new Promise(resolve => setImmediate(resolve));
      if (global.gc) global.gc();
      console.error(`[swift:effects] files=${index + 1}/${files.length} calls=${stats.callsWithEffects} elapsedSec=${((Date.now() - startedAt) / 1000).toFixed(1)}`);
    }
  }
} finally {
  fs.closeSync(out);
}
stats.elapsedMs = Date.now() - startedAt;
fs.writeFileSync(`${output}.stats.json`, `${JSON.stringify(stats, null, 2)}\n`);
console.log(JSON.stringify({ ...stats, output }));
