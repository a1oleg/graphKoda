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
    else if (argv[index] === '--sequence-out' && argv[index + 1]) result.sequenceOut = argv[++index]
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

function freeEdge(cellId, from, to, value, cellStyle, points = []) {
  const waypoints = points.length
    ? `<Array as="points">${points.map(point => `<mxPoint x="${point.x}" y="${point.y}" />`).join('')}</Array>`
    : ''
  return `<mxCell id="${escapeXml(cellId)}" value="${escapeXml(value)}" style="${cellStyle}" edge="1" parent="1"><mxGeometry relative="1" as="geometry"><mxPoint x="${from.x}" y="${from.y}" as="sourcePoint" /><mxPoint x="${to.x}" y="${to.y}" as="targetPoint" />${waypoints}</mxGeometry></mxCell>`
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

function renderSequence(graph) {
  const { nodeById } = buildIndex(graph)
  const cells = []
  const stage = id => nodeById.get(id)?.properties?.label || id
  const participants = [
    ['inbox', 'Inbox', 'user messages'],
    ['loop', 'AgentLoop', 'ReactLoopAgent'],
    ['session', 'Session log', 'session.append'],
    ['prompt', 'SystemPrompt', 'systemPrompt.assemble'],
    ['llm', 'LLM', 'llm.stream'],
    ['tools', 'Tools pipeline', 'tools.execute'],
    ['fs', 'FS tools', 'read · write · edit'],
    ['shell', 'Shell tools', 'bash · pwsh'],
  ]
  const startX = 40
  const colWidth = 150
  const gap = 36
  const centerX = new Map()
  participants.forEach(([key], index) => {
    const x = startX + index * (colWidth + gap)
    centerX.set(key, x + colWidth / 2)
  })
  const headerY = 90
  const headerHeight = 54
  const firstMessageY = 190
  const step = 54
  const lastMessageY = firstMessageY + 21 * step
  const lifelineBottom = lastMessageY + 70
  const pageWidth = Math.max(1580, startX * 2 + participants.length * colWidth + (participants.length - 1) * gap)
  const pageHeight = lifelineBottom + 90

  cells.push(vertex('s-title', 'DSH agent execution — sequence view', titleStyle(22), 40, 20, 1500, 40))
  cells.push(vertex(
    's-subtitle',
    'Actual turn/step flow from dsh-agent-graph.json, annotated with semantic stage IDs from agent-stages.json. Dashed arrows are returns / streamed / recorded responses; self-loops show the retry and next-step loops.',
    subtitleStyle(),
    40, 62, 1500, 30,
  ))

  for (const [key, label, sublabel] of participants) {
    const headers = participants.map(([k]) => k)
    const index = headers.indexOf(key)
    const x = startX + index * (colWidth + gap)
    const fill = key === 'llm' ? '#fff7ed' : key === 'tools' ? '#f3e8ff' : key === 'session' ? '#ecfdf5' : '#eef2ff'
    const stroke = key === 'llm' ? '#f59e0b' : key === 'tools' ? '#8b5cf6' : key === 'session' ? '#10b981' : '#6366f1'
    cells.push(vertex(
      `s-participant-${key}`,
      `${label}\n${sublabel}`,
      style(fill, stroke, { fontSize: 10.5, fontStyle: 1, spacing: 6 }),
      x, headerY, colWidth, headerHeight,
    ))
    cells.push(freeEdge(
      `s-lifeline-${key}`,
      { x: centerX.get(key), y: headerY + headerHeight + 6 },
      { x: centerX.get(key), y: lifelineBottom },
      '',
      'endArrow=none;startArrow=none;html=1;dashed=1;dashPattern=6 4;strokeColor=#94a3b8;strokeWidth=1;',
    ))
  }

  const colors = {
    input: '#6366f1',
    llm: '#ea580c',
    tools: '#8b5cf6',
    session: '#059669',
    prompt: '#0284c7',
    loop: '#db2777',
  }
  let messageIndex = 0
  function message(y, fromKey, toKey, label, { color = '#475569', dashed = false } = {}) {
    const x1 = centerX.get(fromKey)
    const x2 = centerX.get(toKey)
    const arrow = `${edgeStyle(color, 9, dashed)}startArrow=none;endArrow=block;endFill=1;verticalAlign=bottom;labelBackgroundColor=#ffffff;`
    const id = `s-msg-${messageIndex++}`
    cells.push(freeEdge(id, { x: x1, y }, { x: x2, y }, label, arrow))
  }
  function selfLoop(y, key, label, color) {
    const x = centerX.get(key)
    const styleValue = `${edgeStyle(color, 9)}startArrow=none;endArrow=block;endFill=1;verticalAlign=bottom;labelBackgroundColor=#ffffff;`
    cells.push(freeEdge(
      `s-self-${messageIndex++}`,
      { x, y },
      { x, y: y + 28 },
      label,
      styleValue,
      [{ x: x + 42, y }, { x: x + 42, y: y + 28 }],
    ))
  }

  let y = firstMessageY
  message(y, 'loop', 'session', `turn/start\n${stage('stage:agent.turn')}`, { color: colors.session }); y += step
  message(y, 'inbox', 'loop', `claim messages\n${stage('stage:agent.pre-step')}`, { color: colors.input }); y += step
  message(y, 'loop', 'prompt', `assemble(context, toolStep)\n${stage('stage:agent.pre-step')}`, { color: colors.prompt }); y += step
  message(y, 'prompt', 'loop', 'prompt + tool schemas', { color: colors.prompt, dashed: true }); y += step
  message(y, 'loop', 'session', `system/message · user/message\n${stage('stage:agent.pre-step')}`, { color: colors.session }); y += step
  message(y, 'loop', 'llm', `llm.stream(request)\n${stage('stage:agent.llm.request')}`, { color: colors.llm }); y += step
  message(y, 'llm', 'loop', `assistant/stream frames\n${stage('stage:agent.llm.request')}`, { color: colors.llm, dashed: true }); y += step
  message(y, 'llm', 'loop', `request-finish (reason, usage)\n${stage('stage:agent.llm.request')}`, { color: colors.llm, dashed: true }); y += step
  selfLoop(y, 'loop', `retry next attempt\n${stage('stage:agent.retry')}`, colors.loop); y += step
  message(y, 'loop', 'session', `assistant/message\n${stage('stage:agent.assistant.message')}`, { color: colors.session }); y += step
  message(y, 'loop', 'tools', `tools.execute(batch)\n${stage('stage:agent.tool.batch')}`, { color: colors.tools }); y += step
  message(y, 'tools', 'session', `tool/call · tool/result\n${stage('stage:agent.tool.batch')}`, { color: colors.session }); y += step
  message(y, 'tools', 'fs', `read(path, offset, limit)\n${stage('stage:agent.tool.read-code')}`, { color: colors.tools }); y += step
  message(y, 'fs', 'tools', 'file content', { color: colors.tools, dashed: true }); y += step
  message(y, 'tools', 'fs', `write · edit · apply_patch\n${stage('stage:agent.tool.mutate-code')}`, { color: colors.tools }); y += step
  message(y, 'fs', 'tools', 'result', { color: colors.tools, dashed: true }); y += step
  message(y, 'tools', 'shell', `bash · pwsh\n${stage('stage:agent.tool.shell')}`, { color: colors.tools }); y += step
  message(y, 'shell', 'tools', 'result', { color: colors.tools, dashed: true }); y += step
  message(y, 'tools', 'loop', 'ToolBatchResult', { color: colors.tools, dashed: true }); y += step
  message(y, 'loop', 'session', `step/end\n${stage('stage:agent.step.end')}`, { color: colors.session }); y += step
  selfLoop(y, 'loop', `next step\nLOOP_BACK`, colors.loop); y += step
  message(y, 'loop', 'session', `turn/end\n${stage('stage:agent.turn.end')}`, { color: colors.session }); y += step

  cells.push(vertex(
    's-footer',
    'Trace points: turn/start · agent/pre-step · system/message · request/header · request/context · agent/assistant-stream · agent/request-finish\nassistant/message · tools/pre-execute · tools/execute · tools/post-execute · tools/result · tool/call · tool/result · step/end · turn/end · agent-stages.json → dsh.tracePoint',
    subtitleStyle(),
    40, lifelineBottom + 18, pageWidth - 80, 44,
  ))
  return page({ id: 'dsh-agent-sequence', name: '4 · Sequence view', width: pageWidth, height: pageHeight, cells })
}

const args = parseArgs(process.argv.slice(2))
const graphPath = path.resolve(args.graph || path.join(defaultDataRoot(), 'deepseek-harness', 'dsh-agent-graph.json'))
const outPath = path.resolve(args.out || path.join(ROOT, 'graph', 'draw', 'DSH-Agent-Execution.drawio'))
const sequenceOutPath = path.resolve(args.sequenceOut || path.join(ROOT, 'graph', 'draw', 'DSH-Agent-Sequence.drawio'))
const graph = JSON.parse(fs.readFileSync(graphPath, 'utf8'))
const sequencePage = renderSequence(graph)
const pages = [
  renderStageFlow(graph),
  renderAnchors(graph),
  renderTracePoints(graph),
  sequencePage,
]
const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<mxfile host="app.diagrams.net" agent="graphKoda DSH agent execution renderer" version="24.7.17" modified="${new Date().toISOString()}">${pages.join('')}</mxfile>\n`
const sequenceXml = `<?xml version="1.0" encoding="UTF-8"?>\n<mxfile host="app.diagrams.net" agent="graphKoda DSH agent execution renderer" version="24.7.17" modified="${new Date().toISOString()}">${sequencePage}</mxfile>\n`
fs.mkdirSync(path.dirname(outPath), { recursive: true })
fs.writeFileSync(outPath, xml, 'utf8')
fs.mkdirSync(path.dirname(sequenceOutPath), { recursive: true })
fs.writeFileSync(sequenceOutPath, sequenceXml, 'utf8')
console.log(JSON.stringify({
  ok: true,
  graph: graphPath,
  out: outPath,
  sequenceOut: sequenceOutPath,
  pages: pages.length,
}, null, 2))
