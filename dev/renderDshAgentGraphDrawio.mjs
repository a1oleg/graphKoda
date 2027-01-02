#!/usr/bin/env node
// Render the extracted DSH agent execution graph: semantic stages, their code
// anchors/loops, and the trace points where loggers can be attached.

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')

function parseArgs(argv) {
  const result = {}
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--graph' && argv[index + 1]) result.graph = argv[++index]
    else if (argv[index] === '--out' && argv[index + 1]) result.out = argv[++index]
  }
  return result
}

function defaultDataRoot() {
  let dataRoot = path.join(ROOT, '..', 'graphKoda-data')
  try {
    const local = JSON.parse(fs.readFileSync(path.join(ROOT, 'graphKoda.local.json'), 'utf8'))
    if (local.dataRoot) dataRoot = local.dataRoot
  } catch {
    // default beside the tool checkout
  }
  return dataRoot
}

function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/\n/g, '&#xa;')
}

function style(fill, stroke, options = {}) {
  const {
    fontSize = 11,
    align = 'center',
    verticalAlign = 'middle',
    spacing = 8,
    fontStyle = 0,
    strokeWidth = 1.3,
  } = options
  return `rounded=1;whiteSpace=wrap;html=1;fillColor=${fill};strokeColor=${stroke};strokeWidth=${strokeWidth};fontColor=#172033;fontSize=${fontSize};fontStyle=${fontStyle};align=${align};verticalAlign=${verticalAlign};spacing=${spacing};`
}

function titleStyle(size = 22) {
  return `text;html=1;strokeColor=none;fillColor=none;align=left;verticalAlign=middle;whiteSpace=wrap;rounded=0;fontSize=${size};fontStyle=1;fontColor=#0f172a;spacing=0;`
}

function subtitleStyle() {
  return 'text;html=1;strokeColor=none;fillColor=none;align=left;verticalAlign=middle;whiteSpace=wrap;rounded=0;fontSize=11;fontColor=#475569;spacing=0;'
}

function vertex(cellId, value, cellStyle, x, y, width, height) {
  return `<mxCell id="${escapeXml(cellId)}" value="${escapeXml(value)}" style="${cellStyle}" vertex="1" parent="1"><mxGeometry x="${x}" y="${y}" width="${width}" height="${height}" as="geometry" /></mxCell>`
}

function edge(cellId, source, target, value, cellStyle, points = []) {
  const waypoints = points.length
    ? `<Array as="points">${points.map(point => `<mxPoint x="${point.x}" y="${point.y}" />`).join('')}</Array>`
    : ''
  return `<mxCell id="${escapeXml(cellId)}" value="${escapeXml(value)}" style="${cellStyle}" edge="1" parent="1" source="${escapeXml(source)}" target="${escapeXml(target)}"><mxGeometry relative="1" as="geometry">${waypoints}</mxGeometry></mxCell>`
}

function edgeStyle(color = '#64748b', fontSize = 8.5, dashed = false) {
  return `edgeStyle=orthogonalEdgeStyle;rounded=0;html=1;endArrow=block;endFill=1;strokeColor=${color};strokeWidth=1.2;fontSize=${fontSize};fontColor=${color};labelBackgroundColor=#ffffff;jumpStyle=arc;jumpSize=6;${dashed ? 'dashed=1;' : ''}`
}

function page({ id, name, width, height, cells }) {
  return `<diagram id="${escapeXml(id)}" name="${escapeXml(name)}"><mxGraphModel dx="${width}" dy="${height}" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="${width}" pageHeight="${height}" math="0" shadow="0"><root><mxCell id="0" /><mxCell id="1" parent="0" />${cells.join('')}</root></mxGraphModel></diagram>`
}

function short(value) {
  return String(value || '').replace(/^@deepseek-ai\//, '').replace(/^dsh-/, '')
}

function stageStyle() {
  return style('#f5f3ff', '#7c3aed', { fontSize: 10, spacing: 8, strokeWidth: 2 })
}

function stageLabel(stage, traceNames) {
  const traces = traceNames.length
    ? `logger: ${traceNames.slice(0, 2).join(', ')}${traceNames.length > 2 ? ' …' : ''}`
    : 'logger: —'
  return `◆ SEMANTIC STAGE · ${stage.properties.stageKind}\n${stage.properties.label}\n${traces}`
}

function buildIndex(graph) {
  const nodeById = new Map(graph.nodes.map(node => [node.id, node]))
  const edges = graph.edges
  const hasEdge = (kind, from, to) => edges.some(edge => edge.kind === kind && edge.from === from && edge.to === to)
  return { nodeById, edges, hasEdge }
}

function renderStageFlow(graph) {
  const { nodeById, edges } = buildIndex(graph)
  const cells = []
  const stages = graph.nodes.filter(node => node.kind === 'dsh.stage').sort((a, b) => (a.properties.order || 0) - (b.properties.order || 0))
  const traceByStage = new Map()
  for (const edge of edges.filter(item => item.kind === 'HAS_TRACE_POINT')) {
    const trace = nodeById.get(edge.to)
    if (!trace) continue
    if (!traceByStage.has(edge.from)) traceByStage.set(edge.from, [])
    const names = trace.properties.events?.length ? trace.properties.events : [trace.properties.event].filter(Boolean)
    for (const name of names) traceByStage.get(edge.from).push(name)
  }
  cells.push(vertex('a1-title', 'DSH agent execution — semantic stage flow', titleStyle(22), 40, 20, 1500, 40))
  cells.push(vertex(
    'a1-subtitle',
    'Semantic overlay from graph/dsh-extract/agent-stages.json on the extracted ReactLoopAgent execution graph. Stage boxes are asserted semantic nodes; arrows show semantic FLOWS_TO / BRANCH / LOOP_BACK transitions.',
    subtitleStyle(),
    40, 62, 1500, 34,
  ))

  const layout = {
    'stage:agent.turn': [520, 130, 320, 72],
    'stage:agent.pre-step': [520, 260, 320, 72],
    'stage:agent.llm.request': [520, 390, 320, 72],
    'stage:agent.assistant.message': [520, 520, 320, 72],
    'stage:agent.tool.batch': [520, 650, 320, 72],
    'stage:agent.step.end': [520, 880, 320, 72],
    'stage:agent.turn.end': [520, 1010, 320, 72],
    'stage:agent.retry': [140, 390, 300, 72],
    'stage:agent.tool.read-code': [980, 600, 320, 66],
    'stage:agent.tool.mutate-code': [980, 690, 320, 66],
    'stage:agent.tool.shell': [980, 780, 320, 66],
  }
  for (const stage of stages) {
    const [x, y, width, height] = layout[stage.id] || [40, 1000, 320, 72]
    const traces = traceByStage.get(stage.id) || []
    cells.push(vertex(`a1-${stage.id}`, stageLabel(stage, traces), stageStyle(), x, y, width, height))
  }

  const edgeColor = '#64748b'
  const addStageEdge = (from, to, kind, label, points = [], styleExtra = '') => {
    const fromStage = graph.nodes.find(node => node.id === from)
    if (!fromStage || !nodeById.has(to)) return
    const cellId = `a1-e-${from}-${to}-${kind}`
    cells.push(edge(cellId, `a1-${from}`, `a1-${to}`, label, `${edgeStyle(kind === 'LOOP_BACK' ? '#db2777' : kind === 'BRANCH' ? '#d97706' : edgeColor, 8.5)}${styleExtra}`, points))
  }
  addStageEdge('stage:agent.turn', 'stage:agent.pre-step', 'FLOWS_TO', 'next step', [], 'exitX=0.5;exitY=1;entryX=0.5;entryY=0;')
  addStageEdge('stage:agent.pre-step', 'stage:agent.llm.request', 'FLOWS_TO', 'request prepared', [], 'exitX=0.5;exitY=1;entryX=0.5;entryY=0;')
  addStageEdge('stage:agent.llm.request', 'stage:agent.assistant.message', 'FLOWS_TO', 'response ready', [], 'exitX=0.5;exitY=1;entryX=0.5;entryY=0;')
  addStageEdge('stage:agent.assistant.message', 'stage:agent.tool.batch', 'BRANCH', 'tool calls', [], 'exitX=0.5;exitY=1;entryX=0.5;entryY=0;')
  addStageEdge('stage:agent.step.end', 'stage:agent.turn.end', 'FLOWS_TO', 'turn complete', [], 'exitX=0.5;exitY=1;entryX=0.5;entryY=0;')
  addStageEdge('stage:agent.llm.request', 'stage:agent.retry', 'BRANCH', 'retry', [], 'exitX=0;exitY=0.5;entryX=1;entryY=0.5;')
  addStageEdge('stage:agent.retry', 'stage:agent.llm.request', 'LOOP_BACK', 'next attempt', [
    { x: 290, y: 350 },
    { x: 680, y: 350 },
  ], 'exitX=0.5;exitY=0;entryX=0.5;entryY=0;')
  addStageEdge('stage:agent.assistant.message', 'stage:agent.step.end', 'BRANCH', 'no tool calls', [
    { x: 480, y: 556 },
    { x: 480, y: 916 },
  ], 'exitX=0;exitY=0.5;entryX=0;entryY=0.5;')
  addStageEdge('stage:agent.step.end', 'stage:agent.pre-step', 'LOOP_BACK', 'next step', [
    { x: 40, y: 916 },
    { x: 40, y: 296 },
  ], 'exitX=0;exitY=0.5;entryX=0;entryY=0.5;')
  addStageEdge('stage:agent.turn.end', 'stage:agent.turn', 'LOOP_BACK', 'next turn', [
    { x: 880, y: 1046 },
    { x: 880, y: 166 },
  ], 'exitX=1;exitY=0.5;entryX=1;entryY=0.5;')
  addStageEdge('stage:agent.tool.batch', 'stage:agent.tool.read-code', 'BRANCH', 'read', [
    { x: 900, y: 686 },
    { x: 900, y: 633 },
  ], 'exitX=1;exitY=0.5;entryX=0;entryY=0.5;')
  addStageEdge('stage:agent.tool.batch', 'stage:agent.tool.mutate-code', 'BRANCH', 'write/edit', [
    { x: 900, y: 686 },
    { x: 900, y: 723 },
  ], 'exitX=1;exitY=0.5;entryX=0;entryY=0.5;')
  addStageEdge('stage:agent.tool.batch', 'stage:agent.tool.shell', 'BRANCH', 'bash/pwsh', [
    { x: 900, y: 686 },
    { x: 900, y: 813 },
  ], 'exitX=1;exitY=0.5;entryX=0;entryY=0.5;')
  for (const [id, sourceCenterY] of [
    ['stage:agent.tool.read-code', 633],
    ['stage:agent.tool.mutate-code', 723],
    ['stage:agent.tool.shell', 813],
  ]) {
    addStageEdge(id, 'stage:agent.step.end', 'FLOWS_TO', 'result recorded', [
      { x: 1340, y: sourceCenterY },
      { x: 1340, y: 1000 },
      { x: 680, y: 1000 },
    ], 'exitX=1;exitY=0.5;entryX=0.5;entryY=1;')
  }
  cells.push(vertex(
    'a1-mapping',
    'semantic mapping\nagent-stages.json\n11 stages · 16 transitions\nasserted / on graph',
    style('#ede9fe', '#6d28d9', { fontSize: 10, align: 'left', verticalAlign: 'middle', spacing: 10 }),
    40, 1080, 360, 80,
  ))
  cells.push(vertex(
    'a1-legend',
    'Purple = semantic stage overlay. Pink arrows = loop-back. Amber arrows = branches. Logger/trace points are attached in page 3; code anchors and loops are on page 2.',
    subtitleStyle(),
    40, 1180, 1500, 30,
  ))
  return page({ id: 'dsh-agent-stage-flow', name: '1 · Agent stage flow', width: 1400, height: 1230, cells })
}

function anchorRows(graph) {
  const { nodeById, edges } = buildIndex(graph)
  const rows = []
  const stages = graph.nodes.filter(node => node.kind === 'dsh.stage').sort((a, b) => (a.properties.order || 0) - (b.properties.order || 0))
  for (const stage of stages) {
    const anchors = []
    for (const edge of edges.filter(item => item.from === stage.id && (item.kind === 'IMPLEMENTED_BY' || item.kind === 'USES_TOOL'))) {
      if (edge.kind === 'USES_TOOL' && stage.id === 'stage:agent.tool.batch') continue
      const target = nodeById.get(edge.to)
      if (target) anchors.push({ edge, target })
    }
    rows.push({ stage, anchors })
  }
  return { rows, nodeById, edges }
}

function anchorLabel(node) {
  if (node.kind === 'dsh.agentFunction') return `fn · ${node.name}\n${node.properties.file}`
  if (node.kind === 'dsh.agentCall') return `call · ${node.properties.callee}\n${node.properties.enclosing}`
  if (node.kind === 'dsh.agentLoop') return `loop · ${node.properties.loopKind}\n${node.properties.containingSymbol} · line ${node.properties.line}`
  if (node.kind === 'dsh.tool') return `tool · ${node.name}\n${short(node.properties.packageName)}`
  return `${node.kind} · ${node.name}`
}

function renderAnchors(graph) {
  const { rows, edges } = anchorRows(graph)
  const cells = []
  cells.push(vertex('a2-title', 'Semantic stages → code anchors & loops', titleStyle(22), 40, 20, 1500, 40))
  cells.push(vertex(
    'a2-subtitle',
    'Every semantic stage node is linked to actual extracted DSH functions, calls, loops and tools. Loop nodes are real control-flow constructs from ReactLoopAgent; calls are the exact LLM/tool/session call sites.',
    subtitleStyle(),
    40, 62, 1500, 34,
  ))
  const stageX = 40
  const stageW = 300
  const anchorX = 460
  const anchorW = 560
  const rowStep = 58
  let y = 130
  rows.forEach(({ stage, anchors }, rowIndex) => {
    const height = Math.max(64, anchors.length * rowStep - 10)
    cells.push(vertex(`a2-stage-${rowIndex}`, `◆ SEMANTIC\n${stage.properties.label}\n${stage.id}`, stageStyle(), stageX, y, stageW, height))
    const centerY = y + height / 2
    anchors.forEach((anchor, index) => {
      const ay = y + index * rowStep
      const anchorId = `a2-anchor-${rowIndex}-${index}`
      const kindStyle = anchor.target.kind === 'dsh.agentLoop'
        ? style('#fff7ed', '#ea580c', { fontSize: 9.5, align: 'left', verticalAlign: 'middle', spacing: 8 })
        : anchor.target.kind === 'dsh.tool'
          ? style('#ecfdf5', '#059669', { fontSize: 9.5, align: 'left', verticalAlign: 'middle', spacing: 8 })
          : anchor.target.kind === 'dsh.agentCall'
            ? style('#eff6ff', '#2563eb', { fontSize: 9.5, align: 'left', verticalAlign: 'middle', spacing: 8 })
            : style('#f8fafc', '#64748b', { fontSize: 9.5, align: 'left', verticalAlign: 'middle', spacing: 8 })
      cells.push(vertex(anchorId, anchorLabel(anchor.target), kindStyle, anchorX, ay, anchorW, 46))
      cells.push(edge(
        `a2-edge-${rowIndex}-${index}`,
        `a2-stage-${rowIndex}`,
        anchorId,
        anchor.edge.kind === 'USES_TOOL' ? 'USES_TOOL' : 'IMPLEMENTED_BY',
        `${edgeStyle('#7c3aed', 8)}exitX=1;exitY=0.5;entryX=0;entryY=0.5;`,
        [{ x: 400, y: centerY }, { x: 400, y: ay + 23 }],
      ))
    })
    y += height + 22
  })
  cells.push(vertex(
    'a2-legend',
    'Colors: purple = semantic stage; blue = function/call anchor; orange = real loop node; green = imported DSH tool node. The semantic layer is not baked into the source extractor: it is a separate agent-stages.json projection that resolves anchors against this graph.',
    subtitleStyle(),
    40, y + 8, 1350, 44,
  ))
  return page({ id: 'dsh-agent-code-anchors', name: '2 · Code anchors & loops', width: 1450, height: y + 110, cells })
}

function renderTracePoints(graph) {
  const { nodeById, edges } = buildIndex(graph)
  const cells = []
  const stages = graph.nodes.filter(node => node.kind === 'dsh.stage').sort((a, b) => (a.properties.order || 0) - (b.properties.order || 0))
  cells.push(vertex('a3-title', 'Trace points / logger placement', titleStyle(22), 40, 20, 1500, 40))
  cells.push(vertex(
    'a3-subtitle',
    'Each trace point is a logger hook on a semantic stage. DSH event/hook points can be subscribed by a DSH plugin; dsh-tool points observe tool/call + tool/result for the named tools. All points are declared in the separate agent-stages.json mapping.',
    subtitleStyle(),
    40, 62, 1500, 34,
  ))
  const stageX = 40
  const stageW = 300
  const traceX = 450
  const traceW = 620
  const rowStep = 58
  let y = 130
  stages.forEach((stage, stageIndex) => {
    const traces = edges
      .filter(edge => edge.kind === 'HAS_TRACE_POINT' && edge.from === stage.id)
      .map(edge => nodeById.get(edge.to))
      .filter(Boolean)
      .sort((a, b) => a.id.localeCompare(b.id))
    const height = Math.max(64, traces.length * rowStep - 10)
    cells.push(vertex(`a3-stage-${stageIndex}`, `◆ SEMANTIC\n${stage.properties.label}\n${stage.id}`, stageStyle(), stageX, y, stageW, height))
    const centerY = y + height / 2
    traces.forEach((trace, index) => {
      const ty = y + index * rowStep
      const traceId = `a3-trace-${stageIndex}-${index}`
      const events = trace.properties.events?.length ? trace.properties.events : [trace.properties.event].filter(Boolean)
      const toolNames = trace.properties.toolNames?.length ? ` · tools: ${trace.properties.toolNames.join(', ')}` : ''
      const label = `${trace.properties.strategy}${toolNames}\n${events.join(', ') || trace.id}`
      cells.push(vertex(
        traceId,
        label,
        style('#faf5ff', '#a855f7', { fontSize: 9.5, align: 'left', verticalAlign: 'middle', spacing: 8 }),
        traceX, ty, traceW, 46,
      ))
      cells.push(edge(
        `a3-edge-${stageIndex}-${index}`,
        `a3-stage-${stageIndex}`,
        traceId,
        'HAS_TRACE_POINT',
        `${edgeStyle('#a855f7', 8)}exitX=1;exitY=0.5;entryX=0;entryY=0.5;`,
        [{ x: 400, y: centerY }, { x: 400, y: ty + 23 }],
      ))
    })
    y += height + 22
  })
  cells.push(vertex(
    'a3-legend',
    'Logger placement is declared per semantic stage. The graph also records the emitted event nodes and code anchors; the extractor leaves provenance=ASSERTED on the semantic mapping and INFERRED on extracted code facts.',
    subtitleStyle(),
    40, y + 8, 1250, 40,
  ))
  return page({ id: 'dsh-agent-trace-points', name: '3 · Trace points', width: 1150, height: y + 110, cells })
}

const args = parseArgs(process.argv.slice(2))
const graphPath = path.resolve(args.graph || path.join(defaultDataRoot(), 'deepseek-harness', 'dsh-agent-graph.json'))
const outPath = path.resolve(args.out || path.join(ROOT, 'graph', 'draw', 'DSH-Agent-Execution.drawio'))
const graph = JSON.parse(fs.readFileSync(graphPath, 'utf8'))
const pages = [
  renderStageFlow(graph),
  renderAnchors(graph),
  renderTracePoints(graph),
]
const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<mxfile host="app.diagrams.net" agent="graphKoda DSH agent execution renderer" version="24.7.17" modified="${new Date().toISOString()}">${pages.join('')}</mxfile>\n`
fs.mkdirSync(path.dirname(outPath), { recursive: true })
fs.writeFileSync(outPath, xml, 'utf8')
console.log(JSON.stringify({
  ok: true,
  graph: graphPath,
  out: outPath,
  pages: pages.length,
  bytes: Buffer.byteLength(xml),
}, null, 2))
