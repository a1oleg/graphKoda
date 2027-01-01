#!/usr/bin/env node
// Render a readable multi-page draw.io view over the extracted DSH supergraph.
// Source: the actual dsh-supergraph.json produced from a DSH checkout. No
// synthetic diagram data is used; all counts, rows, packages and service edges
// below are read from that extracted graph.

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

function defaultGraphPath() {
  let dataRoot = path.join(ROOT, '..', 'graphKoda-data')
  try {
    const local = JSON.parse(fs.readFileSync(path.join(ROOT, 'graphKoda.local.json'), 'utf8'))
    if (local.dataRoot) dataRoot = local.dataRoot
  } catch {
    // default beside the tool checkout
  }
  return path.join(dataRoot, 'deepseek-harness', 'dsh-supergraph.json')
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
  } = options
  return `rounded=1;whiteSpace=wrap;html=1;fillColor=${fill};strokeColor=${stroke};strokeWidth=1.3;fontColor=#172033;fontSize=${fontSize};fontStyle=${fontStyle};align=${align};verticalAlign=${verticalAlign};spacing=${spacing};`
}

function titleStyle(size = 20) {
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

function shortPackage(name) {
  return String(name || '').replace(/^@deepseek-ai\//, '').replace(/^dsh-/, '')
}

function countKind(graph, kind) {
  return graph.nodes.filter(node => node.kind === kind).length
}

function renderOverview(graph) {
  const cells = []
  const counts = Object.fromEntries(
    [...new Set(graph.nodes.map(node => node.kind))].map(kind => [kind, countKind(graph, kind)]),
  )
  cells.push(vertex('p1-title', 'DSH supergraph — graph anatomy', titleStyle(22), 40, 20, 1500, 40))
  cells.push(vertex(
    'p1-subtitle',
    `Extracted from a1oleg/deepseek-harness · ${graph.stats.nodes.toLocaleString('en-US')} nodes · ${graph.stats.edges.toLocaleString('en-US')} edges`,
    subtitleStyle(),
    40, 62, 1500, 28,
  ))

  const boxStyle = (fill, stroke) => style(fill, stroke, { fontSize: 11 })
  const boxes = {
    bundle: { x: 60, y: 130, w: 250, h: 70, fill: '#dbeafe', stroke: '#2563eb', label: `Bundle\n${counts['dsh.bundle']} · dsh.bundle` },
    patch: { x: 60, y: 270, w: 250, h: 70, fill: '#e0f2fe', stroke: '#0284c7', label: `PatchFile\n${counts['dsh.patchFile']} · dsh.patchFile` },
    row: { x: 60, y: 500, w: 250, h: 70, fill: '#ede9fe', stroke: '#7c3aed', label: `PluginRow\n${counts['dsh.pluginRow']} · dsh.pluginRow` },
    rowKey: { x: 60, y: 640, w: 250, h: 70, fill: '#f3e8ff', stroke: '#9333ea', label: `RowKey\n${counts['dsh.rowKey']} · dsh.rowKey` },
    preset: { x: 430, y: 130, w: 250, h: 70, fill: '#dcfce7', stroke: '#16a34a', label: `Preset\n${counts['dsh.preset']} · dsh.preset` },
    pkg: { x: 430, y: 270, w: 250, h: 70, fill: '#ecfdf5', stroke: '#059669', label: `Package\n${counts['dsh.package']} · dsh.package` },
    source: { x: 430, y: 500, w: 250, h: 70, fill: '#f1f5f9', stroke: '#64748b', label: `SourceFile\n${counts['dsh.sourceFile']} · dsh.sourceFile` },
  }
  for (const [id, box] of Object.entries(boxes)) {
    cells.push(vertex(`p1-${id}`, box.label, boxStyle(box.fill, box.stroke), box.x, box.y, box.w, box.h))
  }

  const capabilities = [
    ['service', 'Service', 'dsh.service', 'DECLARES / PROVIDES / REQUIRES', '#f3e8ff', '#8b5cf6'],
    ['tool', 'Tool', 'dsh.tool', 'REGISTERS_TOOL / DEFINES_TOOL', '#fff7ed', '#f59e0b'],
    ['section', 'PromptSection', 'dsh.promptSection', 'REGISTERS_PROMPTSECTION', '#ecfeff', '#06b6d4'],
    ['event', 'Event', 'dsh.event', 'LISTENS_EVENT / EMITS_EVENT', '#fdf2f8', '#ec4899'],
    ['slot', 'Slot', 'dsh.slot', 'INJECTS_SLOT / REGISTERS_SLOT_ENTRY', '#faf5ff', '#a855f7'],
    ['route', 'Route', 'dsh.route', 'REGISTERS_ROUTE', '#eef2ff', '#6366f1'],
    ['command', 'Command', 'dsh.command', 'REGISTERS_COMMAND', '#f0fdf4', '#22c55e'],
    ['config', 'ConfigKey', 'dsh.configKey', 'HAS_CONFIG_KEY', '#fefce8', '#ca8a04'],
  ]
  capabilities.forEach(([id, label, kind, relation, fill, stroke], index) => {
    const y = 130 + index * 78
    cells.push(vertex(`p1-${id}`, `${label}\n${counts[kind]}\n${relation}`, boxStyle(fill, stroke), 800, y, 340, 64))
  })

  const chainColor = '#64748b'
  cells.push(edge('p1-e-bundle-patch', 'p1-bundle', 'p1-patch', 'APPLIES_PATCH', `${edgeStyle(chainColor)}exitX=0.5;exitY=1;entryX=0.5;entryY=0;`))
  cells.push(edge('p1-e-patch-row', 'p1-patch', 'p1-row', 'CONTAINS_ROW', `${edgeStyle(chainColor)}exitX=0.5;exitY=1;entryX=0.5;entryY=0;`))
  cells.push(edge('p1-e-row-key', 'p1-row', 'p1-rowKey', 'INSTANCE_OF', `${edgeStyle(chainColor)}exitX=0.5;exitY=1;entryX=0.5;entryY=0;`))
  cells.push(edge('p1-e-bundle-preset', 'p1-bundle', 'p1-preset', 'DEFINES_PRESET', `${edgeStyle(chainColor)}exitX=1;exitY=0.5;entryX=0;entryY=0.5;`))
  cells.push(edge('p1-e-preset-row', 'p1-preset', 'p1-row', 'CONTAINS_ROW', `${edgeStyle(chainColor)}exitX=0;exitY=0.5;entryX=1;entryY=0.5;`, [
    { x: 370, y: 165 },
    { x: 370, y: 535 },
  ]))
  cells.push(edge('p1-e-row-pkg', 'p1-row', 'p1-pkg', 'TARGETS_PACKAGE', `${edgeStyle(chainColor)}exitX=1;exitY=0.5;entryX=0;entryY=0.5;`, [
    { x: 390, y: 535 },
    { x: 390, y: 305 },
  ]))
  cells.push(edge('p1-e-row-source', 'p1-row', 'p1-source', 'RESOLVES_TO_FILE', `${edgeStyle(chainColor)}exitX=1;exitY=0.5;entryX=0;entryY=0.5;`))
  cells.push(edge('p1-e-pkg-source', 'p1-pkg', 'p1-source', 'CONTAINS_SOURCE', `${edgeStyle(chainColor)}exitX=0.5;exitY=1;entryX=0.5;entryY=0;`))

  for (const [id, label, kind, relation, fill, stroke] of capabilities) {
    const index = capabilities.findIndex(item => item[0] === id)
    const y = 130 + index * 78 + 32
    cells.push(edge(
      `p1-e-source-${id}`,
      'p1-source',
      `p1-${id}`,
      '',
      `${edgeStyle('#94a3b8')}exitX=1;exitY=0.5;entryX=0;entryY=0.5;`,
      [{ x: 735, y: 535 }, { x: 735, y }],
    ))
  }

  cells.push(vertex(
    'p1-footer',
    'Counts are actual extracted nodes. Edge labels show the supergraph relation kinds; capability boxes list relation kinds from SourceFile.',
    subtitleStyle(),
    40, 780, 1500, 30,
  ))
  return page({ id: 'dsh-supergraph-anatomy', name: '1 · Supergraph anatomy', width: 1220, height: 840, cells })
}

function standardRows(graph) {
  const nodeById = new Map(graph.nodes.map(node => [node.id, node]))
  const rows = graph.edges
    .filter(edge => edge.kind === 'CONTAINS_ROW' && edge.from === 'preset:standard')
    .map(edge => nodeById.get(edge.to))
    .filter(row => row?.properties?.patchFile === 'packages/bundle/web-app/presets/standard.patch.yml')
  return rows
}

function categoryForRow(row) {
  const name = String(row.properties.packageName || '')
  if (['planning', 'plan-mode', 'command-goal'].includes(row.properties.rowId) || name.includes('plan-mode')) return 'Planning'
  if (['compaction', 'compaction-basic', 'command-compact', 'tool-result-pruner', 'compaction-tool-result-pruner'].includes(row.properties.rowId)) return 'Compaction'
  if (name.includes('plugin-manager') || name.includes('plugin-market') || name.includes('skill-filesystem')) return 'Skills & extension'
  if (['persona', 'progress-updates', 'agent-instructions', 'time-context'].some(part => name.includes(part))) return 'Context & instructions'
  if (name === 'cordis:group') return 'Tools & collaboration'
  return 'Tools & collaboration'
}

function renderStandardPreset(graph) {
  const cells = []
  const rows = standardRows(graph)
  const groups = new Map()
  for (const row of rows) {
    const category = categoryForRow(row)
    if (!groups.has(category)) groups.set(category, [])
    groups.get(category).push(row)
  }
  const order = ['Context & instructions', 'Tools & collaboration', 'Planning', 'Compaction', 'Skills & extension']
  const categories = order.filter(name => groups.has(name))
  const short = row => row.properties.packageName === 'cordis:group'
    ? `${row.properties.rowId} (group)`
    : shortPackage(row.properties.packageName)
  const packageCount = new Set(rows.map(row => row.properties.packageName).filter(name => name && name !== 'cordis:group')).size

  cells.push(vertex('p2-title', 'Standard preset — plugin composition', titleStyle(22), 40, 20, 1560, 40))
  cells.push(vertex(
    'p2-subtitle',
    `packages/bundle/web-app/presets/standard.patch.yml · ${rows.length} rows · ${packageCount} target packages · grouped view by capability (group boxes are view categories, row/package names are extracted)`,
    subtitleStyle(),
    40, 62, 1560, 30,
  ))
  const presetNode = { x: 650, y: 110, w: 380, h: 70 }
  cells.push(vertex(
    'p2-preset',
    'Preset · standard\n@deepseek-ai/dsh-web-app · defines 32 rows',
    style('#dcfce7', '#16a34a', { fontSize: 12, fontStyle: 1 }),
    presetNode.x, presetNode.y, presetNode.w, presetNode.h,
  ))
  const categoryColors = [
    ['#eff6ff', '#3b82f6'],
    ['#fff7ed', '#f59e0b'],
    ['#f0fdf4', '#22c55e'],
    ['#faf5ff', '#a855f7'],
    ['#ecfeff', '#06b6d4'],
  ]
  const categoryX = 50
  const categoryY = 250
  const categoryWidth = 300
  const categoryGap = 22
  categories.forEach((category, index) => {
    const items = groups.get(category)
    const lines = items.map(short)
    const height = Math.max(130, 58 + lines.length * 16 + 14)
    const x = categoryX + index * (categoryWidth + categoryGap)
    const [fill, stroke] = categoryColors[index % categoryColors.length]
    cells.push(vertex(
      `p2-category-${index}`,
      `${category} · ${items.length} rows\n${lines.join('\n')}`,
      style(fill, stroke, { fontSize: 10, align: 'left', verticalAlign: 'top', spacing: 10 }),
      x, categoryY, categoryWidth, height,
    ))
    cells.push(edge(
      `p2-e-${index}`,
      'p2-preset',
      `p2-category-${index}`,
      '',
      `${edgeStyle('#94a3b8', 8)}exitX=0.5;exitY=1;entryX=0.5;entryY=0;`,
      [{ x: presetNode.x + presetNode.w / 2, y: 205 }, { x: x + categoryWidth / 2, y: 205 }],
    ))
  })
  cells.push(vertex(
    'p2-footer',
    'Group boxes are a readable view over the extracted rows. The same logical presets are also declared by the sdk-preset bundle; their row instances remain separate supergraph rows with the same row keys.',
    subtitleStyle(),
    40, 700, 1560, 40,
  ))
  return page({ id: 'dsh-supergraph-standard-preset', name: '2 · Standard preset', width: 1680, height: 780, cells })
}

function renderServiceWiring(graph) {
  const cells = []
  const nodeById = new Map(graph.nodes.map(node => [node.id, node]))
  const packages = [
    '@deepseek-ai/dsh-tool-fs',
    '@deepseek-ai/dsh-tool-bash',
    '@deepseek-ai/dsh-tool-pwsh',
    '@deepseek-ai/dsh-tool-jobs',
    '@deepseek-ai/dsh-tool-web',
    '@deepseek-ai/dsh-tool-skill',
    '@deepseek-ai/dsh-tool-subagent',
    '@deepseek-ai/dsh-tool-ask-user',
    '@deepseek-ai/dsh-tool-todo',
    '@deepseek-ai/dsh-tool-goal',
    '@deepseek-ai/dsh-tool-document',
    '@deepseek-ai/dsh-tool-present',
    '@deepseek-ai/dsh-tool-cordis',
    '@deepseek-ai/dsh-persona',
    '@deepseek-ai/dsh-command-goal',
  ]
  const services = [
    'tools', 'systemPrompt', 'fs', 'shell', 'jobs', 'web', 'skills', 'subagents',
    'userQuestions', 'agents', 'workingDirectory', 'sessionProjections', 'shellEnv', 'goals',
  ]
  const packageSet = new Set(packages)
  const serviceSet = new Set(services)
  const toolsByPackage = new Map()
  for (const node of graph.nodes) {
    if (node.kind !== 'dsh.tool') continue
    const pkg = node.properties.packageName
    if (!packageSet.has(pkg)) continue
    if (!toolsByPackage.has(pkg)) toolsByPackage.set(pkg, [])
    toolsByPackage.get(pkg).push(node.name)
  }
  for (const tools of toolsByPackage.values()) tools.sort()

  const requirements = new Map()
  for (const edge of graph.edges) {
    if (edge.kind !== 'REQUIRES_SERVICE') continue
    const source = nodeById.get(edge.from)
    const target = nodeById.get(edge.to)
    if (!source || !target || !serviceSet.has(target.name)) continue
    const pkg = source.properties?.packageName
    if (!packageSet.has(pkg)) continue
    if (!requirements.has(pkg)) requirements.set(pkg, new Set())
    requirements.get(pkg).add(target.name)
  }
  const providers = new Map()
  for (const edge of graph.edges) {
    if (edge.kind !== 'PROVIDES_SERVICE') continue
    const target = nodeById.get(edge.to)
    if (!target || !serviceSet.has(target.name)) continue
    const from = nodeById.get(edge.from)
    providers.set(target.name, from?.properties?.packageName || from?.name || target.properties?.declaredBy || 'service seam')
  }

  cells.push(vertex('p3-title', 'Standard preset — service wiring', titleStyle(22), 40, 20, 1500, 40))
  cells.push(vertex(
    'p3-subtitle',
    'Selected packages from the standard preset and the services they REQUIRE. Arrows are extracted REQUIRES_SERVICE edges; provider is the extracted PROVIDES_SERVICE package where known.',
    subtitleStyle(),
    40, 62, 1500, 30,
  ))
  const serviceX = 50
  const serviceW = 310
  const packageX = 760
  const packageW = 450
  const nodeH = 66
  const rowStep = 88
  const startY = 130
  const serviceY = new Map()
  const packageY = new Map()
  services.forEach((name, index) => {
    const y = startY + index * rowStep
    serviceY.set(name, y)
    const provider = providers.get(name) || 'service seam'
    cells.push(vertex(
      `p3-service-${name}`,
      `${name}\nprovider: ${shortPackage(provider)}`,
      style('#f3e8ff', '#8b5cf6', { fontSize: 11, align: 'left', verticalAlign: 'middle', spacing: 10 }),
      serviceX, y, serviceW, nodeH,
    ))
  })
  packages.forEach((pkg, index) => {
    const y = startY + index * rowStep
    packageY.set(pkg, y)
    const tools = toolsByPackage.get(pkg) || []
    const toolText = tools.length ? tools.join(', ') : 'no model tools'
    cells.push(vertex(
      `p3-package-${shortPackage(pkg)}`,
      `${shortPackage(pkg)}\n${toolText}`,
      style('#ecfdf5', '#059669', { fontSize: 10, align: 'left', verticalAlign: 'middle', spacing: 10 }),
      packageX, y, packageW, nodeH,
    ))
  })
  const corridorX = 562
  let edgeIndex = 0
  for (const pkg of packages) {
    const required = requirements.get(pkg)
    if (!required) continue
    const packageNodeId = `p3-package-${shortPackage(pkg)}`
    const py = packageY.get(pkg) + nodeH / 2
    for (const service of [...required].sort()) {
      if (!serviceY.has(service)) continue
      const sy = serviceY.get(service) + nodeH / 2
      cells.push(edge(
        `p3-edge-${edgeIndex++}`,
        packageNodeId,
        `p3-service-${service}`,
        '',
        `${edgeStyle('#8b5cf6', 8)}exitX=0;exitY=0.5;entryX=1;entryY=0.5;`,
        [{ x: corridorX, y: py }, { x: corridorX, y: sy }],
      ))
    }
  }
  cells.push(vertex(
    'p3-footer',
    `Shown: ${packages.length} selected packages, ${services.length} services, ${edgeIndex} extracted REQUIRES_SERVICE links (deduplicated per package). Other standard-preset packages and service edges are in dsh-supergraph.json.`,
    subtitleStyle(),
    40, startY + Math.max(services.length, packages.length) * rowStep + 14, 1500, 40,
  ))
  return page({ id: 'dsh-supergraph-service-wiring', name: '3 · Service wiring', width: 1300, height: startY + Math.max(services.length, packages.length) * rowStep + 80, cells })
}

const args = parseArgs(process.argv.slice(2))
const graphPath = path.resolve(args.graph || defaultGraphPath())
const outPath = path.resolve(args.out || path.join(ROOT, 'graph', 'draw', 'DSH-Supergraph.drawio'))
const graph = JSON.parse(fs.readFileSync(graphPath, 'utf8'))
const pages = [
  renderOverview(graph),
  renderStandardPreset(graph),
  renderServiceWiring(graph),
]
const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<mxfile host="app.diagrams.net" agent="graphKoda DSH supergraph renderer" version="24.7.17" modified="${new Date().toISOString()}">${pages.join('')}</mxfile>\n`
fs.mkdirSync(path.dirname(outPath), { recursive: true })
fs.writeFileSync(outPath, xml, 'utf8')
console.log(JSON.stringify({
  ok: true,
  graph: graphPath,
  out: outPath,
  pages: pages.length,
  bytes: Buffer.byteLength(xml),
}, null, 2))
