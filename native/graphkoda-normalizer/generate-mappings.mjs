// Regenerate the Rust property maps from the TypeScript extractor source.
// Run from the repository root: node native/graphkoda-normalizer/generate-mappings.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const source = fs.readFileSync(path.join(root, 'graph/static-extract/ts/fromASTtoPreGraphFlow.ts'), 'utf8');

function pairs(name) {
  const start = source.indexOf(`const ${name}`);
  if (start < 0) throw new Error(`Missing ${name}`);
  const open = source.indexOf('{', start);
  let depth = 0;
  let end = -1;
  for (let index = open; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    else if (source[index] === '}') {
      depth -= 1;
      if (!depth) {
        end = index;
        break;
      }
    }
  }
  if (end < 0) throw new Error(`Unclosed ${name}`);
  const rows = [];
  const pattern = /([A-Za-z_$][\w$]*)\s*:\s*'([^']*)'/g;
  let match;
  while ((match = pattern.exec(source.slice(open + 1, end)))) rows.push([match[1], match[2]]);
  return rows;
}

const maps = {
  node: pairs('NODE_PROPERTY_MAP'),
  resource: pairs('RESOURCE_PROPERTY_MAP'),
  edge: pairs('EDGE_PROPERTY_ENTRIES'),
  resourceEdge: pairs('RESOURCE_EDGE_PROPERTY_ENTRIES'),
};

function rustConstant(name, rows) {
  const entries = rows.map(([sourceKey, targetKey]) => (
    `    (${JSON.stringify(sourceKey)}, ${JSON.stringify(targetKey)}),`
  )).join('\n');
  return `pub const ${name}: &[(&str, &str)] = &[\n${entries}\n];\n`;
}

const generated = [
  '// Generated from graph/static-extract/ts/fromASTtoPreGraphFlow.ts. Do not edit by hand.',
  '',
  rustConstant('NODE_PROPERTIES', maps.node),
  rustConstant('RESOURCE_PROPERTIES', maps.resource),
  rustConstant('EDGE_PROPERTIES', maps.edge),
  rustConstant('RESOURCE_EDGE_PROPERTIES', maps.resourceEdge),
].join('\n');

for (const target of [
  'native/graphkoda-normalizer/src/mappings.rs',
  'native/graphkoda-normalizer-napi/src/mappings.rs',
]) {
  fs.writeFileSync(path.join(root, target), generated);
}

console.log(JSON.stringify(Object.fromEntries(Object.entries(maps).map(([name, rows]) => [name, rows.length]))));
