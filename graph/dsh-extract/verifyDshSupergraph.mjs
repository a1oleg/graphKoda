import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(__dirname, '../..')

function parseArgs(argv) {
  const result = {}
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--graph' && argv[index + 1]) {
      result.graph = argv[++index]
    }
  }
  return result
}

function defaultGraphPath() {
  let dataRoot = path.join(root, '..', 'graphKoda-data')
  try {
    const local = JSON.parse(fs.readFileSync(path.join(root, 'graphKoda.local.json'), 'utf8'))
    if (local.dataRoot) dataRoot = local.dataRoot
  } catch {
    // default beside the tool checkout
  }
  return path.join(dataRoot, 'deepseek-harness', 'dsh-supergraph.json')
}

const args = parseArgs(process.argv.slice(2))
const graphPath = path.resolve(args.graph || defaultGraphPath())
const graph = JSON.parse(fs.readFileSync(graphPath, 'utf8'))
const nodes = new Map(graph.nodes.map(node => [node.id, node]))
const edges = graph.edges

assert.equal(graph.extractor, 'graphKoda.dsh.supergraph.v0')
assert.ok(nodes.size > 1000, 'expected a populated supergraph')
assert.equal(edges.filter(edge => !nodes.has(edge.from) || !nodes.has(edge.to)).length, 0, 'dangling edges')
assert.equal(graph.validation.danglingEdgeCount, 0)

const node = id => {
  const value = nodes.get(id)
  assert.ok(value, `missing node ${id}`)
  return value
}
const hasEdge = (kind, from, to) => edges.some(edge => edge.kind === kind && edge.from === from && edge.to === to)

assert.ok(node('bundle:@deepseek-ai/dsh-web-app').properties.patchFiles.includes('presets/standard.patch.yml'))
assert.ok(node('preset:standard').properties.bundlePackages.includes('@deepseek-ai/dsh-web-app'))
assert.ok(node('preset:standard').properties.bundlePackages.includes('@deepseek-ai/dsh-sdk-preset'))

const standardRows = edges
  .filter(edge => edge.kind === 'CONTAINS_ROW' && edge.from === 'preset:standard')
  .map(edge => node(edge.to))
const toolFsRow = standardRows.find(row => row.properties.rowId === 'tool-fs')
assert.ok(toolFsRow, 'standard preset must contain the tool-fs row')
assert.equal(toolFsRow.properties.packageName, '@deepseek-ai/dsh-tool-fs')
assert.ok(hasEdge('TARGETS_PACKAGE', toolFsRow.id, 'pkg:@deepseek-ai/dsh-tool-fs'))
assert.ok(hasEdge('RESOLVES_TO_FILE', toolFsRow.id, 'file:packages/fs/tool-fs/src/index.ts'))

const toolFsTools = [...nodes.values()]
  .filter(item => item.kind === 'dsh.tool' && item.properties.packageName === '@deepseek-ai/dsh-tool-fs')
  .map(item => item.name)
for (const expected of ['read', 'write', 'edit', 'apply_patch', 'read_image']) {
  assert.ok(toolFsTools.includes(expected), `tool-fs missing ${expected}`)
}

const personaSections = [...nodes.values()]
  .filter(item => item.kind === 'dsh.promptSection' && item.properties.packageName === '@deepseek-ai/dsh-persona')
  .map(item => item.name)
assert.ok(personaSections.includes('deployment:persona-prefix'))
assert.ok(personaSections.includes('deployment:persona-suffix'))

assert.ok(hasEdge('PROVIDES_SERVICE', 'pkg:@deepseek-ai/dsh-tools', 'service:tools'))
assert.ok(hasEdge('REQUIRES_SERVICE', 'file:packages/fs/tool-fs/src/index.ts', 'service:tools'))

const overrides = edges.filter(edge => edge.kind === 'OVERRIDES_ROW_KEY')
assert.ok(overrides.length > 0, 'expected profile/bundle override rows')
const nested = edges.filter(edge => edge.kind === 'CONTAINS_CHILD_ROW')
assert.ok(nested.length > 0, 'expected nested group/preset rows')

console.log(JSON.stringify({
  ok: true,
  graph: graphPath,
  validated: {
    nodes: nodes.size,
    edges: edges.length,
    standardRows: standardRows.length,
    toolFsTools,
    personaSections,
    overrides: overrides.length,
    nestedRows: nested.length,
  },
}, null, 2))
