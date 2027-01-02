import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '../..')

function parseArgs(argv) {
  const result = {}
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--graph' && argv[index + 1]) result.graph = argv[++index]
  }
  return result
}

function defaultGraphPath() {
  let dataRoot = path.join(ROOT, '..', 'graphKoda-data')
  try {
    const local = JSON.parse(fs.readFileSync(path.join(ROOT, 'graphKoda.local.json'), 'utf8'))
    if (local.dataRoot) dataRoot = local.dataRoot
  } catch {
    // default beside the tool checkout
  }
  return path.join(dataRoot, 'deepseek-harness', 'dsh-agent-graph.json')
}

const args = parseArgs(process.argv.slice(2))
const graphPath = path.resolve(args.graph || defaultGraphPath())
const graph = JSON.parse(fs.readFileSync(graphPath, 'utf8'))
const nodes = new Map(graph.nodes.map(node => [node.id, node]))
const edges = graph.edges
const node = id => {
  const value = nodes.get(id)
  assert.ok(value, `missing node ${id}`)
  return value
}
const hasEdge = (kind, from, to) => edges.some(edge => edge.kind === kind && edge.from === from && edge.to === to)
const outgoing = (kind, from) => edges.filter(edge => edge.kind === kind && edge.from === from).map(edge => nodes.get(edge.to)).filter(Boolean)

assert.equal(graph.extractor, 'graphKoda.dsh.agentExecution.v0')
assert.equal(graph.validation.danglingEdgeCount, 0, 'dangling edges')
assert.equal(edges.filter(edge => !nodes.has(edge.from) || !nodes.has(edge.to)).length, 0)
assert.equal(graph.diagnostics.length, 0, 'all semantic anchors resolve')

const stages = [...nodes.values()].filter(item => item.kind === 'dsh.stage')
assert.equal(stages.length, 11)
assert.ok(node('mapping:dsh-agent-stages').properties.stageCount === 11)
assert.ok(graph.nodes.every(item => item.kind !== 'dsh.stage' || item.properties.semantic === true))
assert.ok(hasEdge('DECLARED_IN', 'stage:agent.llm.request', 'mapping:dsh-agent-stages'))

const llmAnchors = outgoing('IMPLEMENTED_BY', 'stage:agent.llm.request')
assert.ok(llmAnchors.some(item => item.kind === 'dsh.agentFunction' && item.name === 'ReactLoopAgent.prepareRequest'))
assert.ok(llmAnchors.some(item => item.kind === 'dsh.agentCall' && item.properties.callee.includes('llm.stream')))
const toolAnchors = outgoing('IMPLEMENTED_BY', 'stage:agent.tool.batch')
assert.ok(toolAnchors.some(item => item.kind === 'dsh.agentCall' && item.properties.callee.includes('tools.execute')))
assert.ok(toolAnchors.some(item => item.kind === 'dsh.agentFunction' && item.name === 'ToolsService.execute'))
assert.ok(hasEdge('USES_TOOL', 'stage:agent.tool.read-code', 'tool:@deepseek-ai/dsh-tool-fs:read'))
assert.ok(outgoing('IMPLEMENTED_BY', 'stage:agent.tool.read-code').some(item => item.name === 'applyReadTool'))
assert.ok(outgoing('IMPLEMENTED_BY', 'stage:agent.assistant.message')
  .some(item => item.kind === 'dsh.agentCall' && item.properties.callee.includes('session.append') && item.properties.firstArg === 'assistant/message'))

const loops = [...nodes.values()].filter(item => item.kind === 'dsh.agentLoop')
assert.ok(loops.some(item => item.properties.containingSymbol === 'ReactLoopAgent.turn' && item.properties.loopKind === 'while'))
assert.ok(loops.some(item => item.properties.containingSymbol === 'ReactLoopAgent.step' && item.properties.loopKind === 'while'))
assert.ok(loops.some(item => item.properties.containingSymbol === 'ReactLoopAgent.step' && item.properties.loopKind === 'for-await-of'))

const traceRead = node('trace:read-code')
assert.equal(traceRead.properties.strategy, 'dsh-tool')
assert.deepEqual(traceRead.properties.toolNames, ['read'])
assert.ok(hasEdge('OBSERVES_EVENT', 'trace:read-code', 'event:tool/call'))
assert.ok(hasEdge('OBSERVES_TOOL', 'trace:read-code', 'tool:@deepseek-ai/dsh-tool-fs:read'))
assert.ok(hasEdge('HAS_TRACE_POINT', 'stage:agent.tool.batch', 'trace:tools-execute'))
assert.ok(hasEdge('OBSERVES_EVENT', 'trace:tools-execute', 'event:tools/execute'))
assert.ok(hasEdge('HAS_TRACE_POINT', 'stage:agent.llm.request', 'trace:request.header'))
assert.ok(hasEdge('HAS_TRACE_POINT', 'stage:agent.turn', 'trace:turn.start'))

assert.ok(hasEdge('LOOP_BACK', 'stage:agent.retry', 'stage:agent.llm.request'))
assert.ok(hasEdge('LOOP_BACK', 'stage:agent.step.end', 'stage:agent.pre-step'))
assert.ok(hasEdge('BRANCH', 'stage:agent.assistant.message', 'stage:agent.tool.batch'))

console.log(JSON.stringify({
  ok: true,
  graph: graphPath,
  validated: {
    nodes: nodes.size,
    edges: edges.length,
    stages: stages.length,
    tracePoints: [...nodes.values()].filter(item => item.kind === 'dsh.tracePoint').length,
    loops: loops.length,
    functions: [...nodes.values()].filter(item => item.kind === 'dsh.agentFunction').length,
    calls: [...nodes.values()].filter(item => item.kind === 'dsh.agentCall').length,
    transitions: edges.filter(edge => ['FLOWS_TO', 'BRANCH', 'LOOP_BACK'].includes(edge.kind)).length,
  },
}, null, 2))
