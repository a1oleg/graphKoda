import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '../..')
const EXTRACTOR = 'graphKoda.dsh.agentExecution.v0'

function parseArgs(argv) {
  const result = {}
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--repo' && argv[index + 1]) result.repoPath = argv[++index]
    else if (argv[index] === '--stages' && argv[index + 1]) result.stagesPath = argv[++index]
    else if (argv[index] === '--supergraph' && argv[index + 1]) result.supergraphPath = argv[++index]
    else if (argv[index] === '--out' && argv[index + 1]) result.outPath = argv[++index]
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

function mappingRelativeToGraphKoda(mappingPath) {
  const relative = path.relative(ROOT, path.resolve(mappingPath))
  return normalizeSlashes(relative.startsWith('..') ? path.resolve(mappingPath) : relative)
}

function normalizeSlashes(value) {
  return String(value || '').replace(/\\/g, '/')
}

function slug(value) {
  return String(value || 'unknown').replace(/[^A-Za-z0-9._/@:#-]+/g, '-')
}

function lineOf(sourceFile, node) {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
}

function normalizeText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim()
}

function nodeLayer(kind) {
  if (kind === 'dsh.agentLoop') return 'control_flow'
  if (kind === 'dsh.agentCall') return 'call_dependency'
  if (kind === 'dsh.event' || kind === 'dsh.tracePoint') return 'verification_evidence'
  if (kind === 'dsh.tool') return 'architecture'
  return 'architecture'
}

function edgeLayer(kind) {
  if (kind === 'CALLS' || kind === 'RESOLVES_TO') return 'call_dependency'
  if (kind === 'CONTAINS_LOOP') return 'control_flow'
  if (kind === 'FLOWS_TO' || kind === 'BRANCH' || kind === 'LOOP_BACK') return 'control_flow'
  if (kind === 'OBSERVES_EVENT' || kind === 'APPENDS_EVENT' || kind === 'HOOKS_EVENT' || kind === 'LISTENS_EVENT') return 'event_protocol'
  if (kind === 'HAS_TRACE_POINT' || kind === 'DECLARED_IN') return 'verification_evidence'
  return 'architecture'
}

class Builder {
  constructor(repoPath) {
    this.repoPath = repoPath
    this.nodes = new Map()
    this.edges = new Map()
    this.diagnostics = []
    this.stats = {
      stages: 0,
      tracePoints: 0,
      symbols: 0,
      calls: 0,
      loops: 0,
      events: 0,
      tools: 0,
      transitions: 0,
    }
  }

  addNode(id, kind, name, properties = {}, options = {}) {
    const existing = this.nodes.get(id)
    const evidence = options.evidence || null
    if (existing) {
      if (evidence) existing.evidence.push(evidence)
      return existing
    }
    const node = {
      id,
      layer: options.layer || nodeLayer(kind),
      kind,
      name: name ?? id,
      properties,
      provenance: options.provenance || 'INFERRED',
      status: options.status || 'EXTRACTED',
      schemaVersion: '0.1',
      anchors: evidence ? [{ kind: 'FILE', repositoryPath: evidence.repositoryPath }] : [],
      evidence: evidence ? [evidence] : [],
    }
    this.nodes.set(id, node)
    if (kind === 'dsh.stage') this.stats.stages += 1
    else if (kind === 'dsh.tracePoint') this.stats.tracePoints += 1
    else if (kind === 'dsh.agentFunction') this.stats.symbols += 1
    else if (kind === 'dsh.agentCall') this.stats.calls += 1
    else if (kind === 'dsh.agentLoop') this.stats.loops += 1
    else if (kind === 'dsh.event') this.stats.events += 1
    else if (kind === 'dsh.tool') this.stats.tools += 1
    return node
  }

  importNode(sourceNode) {
    if (this.nodes.has(sourceNode.id)) return this.nodes.get(sourceNode.id)
    const node = {
      id: sourceNode.id,
      layer: sourceNode.layer || nodeLayer(sourceNode.kind),
      kind: sourceNode.kind,
      name: sourceNode.name || sourceNode.id,
      properties: sourceNode.properties ? { ...sourceNode.properties } : {},
      provenance: sourceNode.provenance || 'INFERRED',
      status: sourceNode.status || 'EXTRACTED',
      schemaVersion: sourceNode.schemaVersion || '0.1',
      anchors: Array.isArray(sourceNode.anchors) ? sourceNode.anchors.map(anchor => ({ ...anchor })) : [],
      evidence: Array.isArray(sourceNode.evidence) ? sourceNode.evidence.map(item => ({ ...item })) : [],
    }
    this.nodes.set(node.id, node)
    if (node.kind === 'dsh.tool') this.stats.tools += 1
    return node
  }

  addEdge(kind, from, to, properties = {}, evidence = null) {
    if (!from || !to) return
    const id = `edge:${kind}:${from}->${to}`
    const existing = this.edges.get(id)
    if (existing) {
      if (evidence) existing.evidence.push(evidence)
      return existing
    }
    const edge = {
      id,
      layer: edgeLayer(kind),
      kind,
      from,
      to,
      properties,
      provenance: 'INFERRED',
      status: 'EXTRACTED',
      schemaVersion: '0.1',
      evidence: evidence ? [evidence] : [],
    }
    this.edges.set(id, edge)
    if (kind === 'FLOWS_TO' || kind === 'BRANCH' || kind === 'LOOP_BACK') this.stats.transitions += 1
    return edge
  }

  finish(repository, mappingPath, mapping) {
    const ids = new Set(this.nodes.keys())
    const dangling = [...this.edges.values()].filter(edge => !ids.has(edge.from) || !ids.has(edge.to)).map(edge => edge.id)
    return {
      schemaVersion: '0.1',
      extractor: EXTRACTOR,
      generatedAt: new Date().toISOString(),
      repository,
      semanticMapping: {
        id: mapping.id,
        file: mappingRelativeToGraphKoda(mappingPath),
        stageCount: mapping.stages.length,
        transitionCount: mapping.transitions.length,
      },
      stats: {
        nodes: this.nodes.size,
        edges: this.edges.size,
        ...this.stats,
      },
      nodes: [...this.nodes.values()],
      edges: [...this.edges.values()],
      validation: {
        danglingEdges: dangling,
        danglingEdgeCount: dangling.length,
      },
      diagnostics: this.diagnostics,
    }
  }
}

function walk(node, visit) {
  visit(node)
  ts.forEachChild(node, child => walk(child, visit))
}

function collectSymbols(sourceFile, filePath, relPath) {
  const symbols = []
  function visit(node, className = null) {
    if (ts.isClassDeclaration(node) && node.name) {
      for (const member of node.members) {
        if (!ts.isMethodDeclaration(member) || !member.name) continue
        const name = member.name.getText(sourceFile)
        symbols.push({
          name: `${node.name.text}.${name}`,
          className: node.name.text,
          file: relPath,
          absolutePath: filePath,
          node: member,
          line: lineOf(sourceFile, member),
          async: Boolean(member.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword)),
          kind: 'method',
        })
      }
      return
    }
    if (ts.isFunctionDeclaration(node) && node.name) {
      symbols.push({
        name: node.name.text,
        className: null,
        file: relPath,
        absolutePath: filePath,
        node,
        line: lineOf(sourceFile, node),
        async: Boolean(node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.AsyncKeyword)),
        kind: 'function',
      })
      return
    }
    ts.forEachChild(node, child => visit(child, className))
  }
  visit(sourceFile)
  return symbols
}

function collectCallsAndLoops(sourceFile, symbol, filePath, relPath) {
  const calls = []
  const loops = []
  const symbolNode = symbol.node
  const body = symbolNode.body
  if (!body) return { calls, loops }

  function visit(node, isRoot = false) {
    if (!isRoot && (ts.isClassDeclaration(node) || ts.isClassExpression(node))) return
    if (!isRoot && (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node))) {
      // Arrow callbacks carry important calls (assistant settlement, stream
      // helpers); named nested functions are separate code and are skipped.
      if (ts.isFunctionDeclaration(node)) return
    }
    if (ts.isCallExpression(node)) {
      const callee = normalizeText(node.expression.getText(sourceFile))
      const firstArg = node.arguments[0]
        && (ts.isStringLiteral(node.arguments[0]) || ts.isNoSubstitutionTemplateLiteral(node.arguments[0]))
        ? node.arguments[0].text
        : null
      calls.push({
        callee,
        firstArg,
        line: lineOf(sourceFile, node),
        start: node.getStart(sourceFile),
        end: node.getEnd(),
        awaited: Boolean(node.parent && ts.isAwaitExpression(node.parent)),
      })
    }
    if (ts.isWhileStatement(node) || ts.isDoStatement(node) || ts.isForStatement(node)
      || ts.isForOfStatement(node) || ts.isForInStatement(node)) {
      let kind = 'unknown'
      if (ts.isWhileStatement(node)) kind = 'while'
      else if (ts.isDoStatement(node)) kind = 'do-while'
      else if (ts.isForStatement(node)) kind = 'for'
      else if (ts.isForInStatement(node)) kind = 'for-in'
      else if (ts.isForOfStatement(node)) kind = node.awaitModifier ? 'for-await-of' : 'for-of'
      const condition = 'expression' in node && node.expression
        ? normalizeText(node.expression.getText(sourceFile))
        : null
      loops.push({
        loopKind: kind,
        line: lineOf(sourceFile, node),
        start: node.getStart(sourceFile),
        end: node.getEnd(),
        condition,
      })
    }
    ts.forEachChild(node, child => visit(child, false))
  }
  visit(body, true)
  return { calls, loops }
}

function classifyEventCall(call) {
  if (!call.firstArg) return null
  if (/(^|\.)session\.append$/.test(call.callee) || call.callee.includes('session.append')) {
    return { channel: 'session', edgeKind: 'APPENDS_EVENT' }
  }
  if (/dispatch\.(emit|waterfall|serial|parallel|bail)$/.test(call.callee)) {
    return { channel: 'hook', edgeKind: 'HOOKS_EVENT' }
  }
  if (/(^|\.)ctx\.on$/.test(call.callee) || /\.on$/.test(call.callee) && call.callee.includes('ctx')) {
    return { channel: 'listener', edgeKind: 'LISTENS_EVENT' }
  }
  return null
}

function resolveLoopAnchor(loops, anchor) {
  const matching = loops.filter(loop =>
    loop.file === anchor.file
    && loop.enclosing === anchor.enclosing
    && (!anchor.loopKind || loop.loopKind === anchor.loopKind)
    && (!anchor.conditionIncludes || String(loop.condition || '').includes(anchor.conditionIncludes)))
  if (anchor.ordinal !== undefined) return matching[Number(anchor.ordinal) - 1] || null
  return matching[0] || null
}

export function extractDshAgentGraph({
  repoPath,
  stagesPath = path.join(__dirname, 'agent-stages.json'),
  supergraphPath = path.join(defaultDataRoot(), 'deepseek-harness', 'dsh-supergraph.json'),
  outPath = path.join(defaultDataRoot(), 'deepseek-harness', 'dsh-agent-graph.json'),
} = {}) {
  const repoRoot = path.resolve(repoPath || '')
  if (!repoRoot || !fs.existsSync(path.join(repoRoot, 'package.json'))) {
    throw new Error(`Not a DSH repository: ${repoRoot}`)
  }
  const mapping = JSON.parse(fs.readFileSync(path.resolve(stagesPath), 'utf8'))
  const mappingPath = path.resolve(stagesPath)
  const builder = new Builder(repoRoot)
  const mappingFile = mappingRelativeToGraphKoda(mappingPath)

  const files = [...new Set([
    ...mapping.entryFiles,
    ...mapping.stages.flatMap(stage => (stage.anchors || []).filter(anchor => anchor.file).map(anchor => anchor.file)),
  ])]
  const sources = new Map()
  for (const relPath of files) {
    const absolute = path.resolve(repoRoot, relPath)
    if (!fs.existsSync(absolute)) {
      builder.diagnostics.push({ kind: 'missing-source-file', path: relPath })
      continue
    }
    const text = fs.readFileSync(absolute, 'utf8')
    const sourceFile = ts.createSourceFile(absolute, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
    const symbols = collectSymbols(sourceFile, absolute, relPath)
    const symbolRecords = []
    for (const symbol of symbols) {
      const symbolId = `fn:${slug(relPath)}:${slug(symbol.name)}`
      builder.addNode(symbolId, 'dsh.agentFunction', symbol.name, {
        symbol: symbol.name,
        className: symbol.className,
        file: relPath,
        line: symbol.line,
        async: symbol.async,
        symbolKind: symbol.kind,
      }, { evidence: { repositoryPath: relPath, line: symbol.line }, provenance: 'INFERRED', status: 'EXTRACTED' })
      const { calls, loops } = collectCallsAndLoops(sourceFile, symbol, absolute, relPath)
      const callsByKey = new Map()
      const callRecords = []
      for (const call of calls.sort((a, b) => a.start - b.start)) {
        const calleeKey = slug(call.callee).slice(0, 70)
        const ordinal = (callsByKey.get(calleeKey) || 0) + 1
        callsByKey.set(calleeKey, ordinal)
        const callId = `call:${slug(relPath)}:${slug(symbol.name)}:${calleeKey}:${ordinal}`
        const callNode = builder.addNode(callId, 'dsh.agentCall', call.callee, {
          callee: call.callee,
          firstArg: call.firstArg,
          enclosing: symbol.name,
          file: relPath,
          line: call.line,
          awaited: call.awaited,
        }, { evidence: { repositoryPath: relPath, line: call.line }, provenance: 'INFERRED', status: 'EXTRACTED' })
        builder.addEdge('CALLS', symbolId, callId, {}, { repositoryPath: relPath, line: call.line })
        const event = classifyEventCall(call)
        if (event) {
          const eventId = `event:${slug(call.firstArg)}`
          const eventNode = builder.addNode(eventId, 'dsh.event', call.firstArg, {
            name: call.firstArg,
            channels: [event.channel],
          }, { evidence: { repositoryPath: relPath, line: call.line }, provenance: 'INFERRED', status: 'EXTRACTED' })
          if (!eventNode.properties.channels.includes(event.channel)) eventNode.properties.channels.push(event.channel)
          builder.addEdge(event.edgeKind, callId, eventId, {}, { repositoryPath: relPath, line: call.line })
        }
        if (call.callee.startsWith('this.')) {
          const methodName = call.callee.slice(5).split(/[.(\s]/)[0]
          const targetName = `${symbol.className}.${methodName}`
          if (symbol.className && symbols.some(candidate => candidate.name === targetName)) {
            builder.addEdge('RESOLVES_TO', callId, `fn:${slug(relPath)}:${slug(targetName)}`, {}, { repositoryPath: relPath, line: call.line })
          }
        }
        if (!call.callee.includes('.') && symbols.some(candidate => candidate.name === call.callee)) {
          builder.addEdge('RESOLVES_TO', callId, `fn:${slug(relPath)}:${slug(call.callee)}`, {}, { repositoryPath: relPath, line: call.line })
        }
        callRecords.push({ id: callId, ...call, node: callNode })
      }
      const loopByKind = new Map()
      const loopRecords = []
      for (const loop of loops.sort((a, b) => a.start - b.start)) {
        const ordinal = (loopByKind.get(loop.loopKind) || 0) + 1
        loopByKind.set(loop.loopKind, ordinal)
        const loopId = `loop:${slug(relPath)}:${slug(symbol.name)}:${slug(loop.loopKind)}:${ordinal}`
        builder.addNode(loopId, 'dsh.agentLoop', `${symbol.name} · ${loop.loopKind}`, {
          containingSymbol: symbol.name,
          className: symbol.className,
          file: relPath,
          line: loop.line,
          loopKind: loop.loopKind,
          condition: loop.condition,
        }, { evidence: { repositoryPath: relPath, line: loop.line }, provenance: 'INFERRED', status: 'EXTRACTED' })
        builder.addEdge('CONTAINS_LOOP', symbolId, loopId, {}, { repositoryPath: relPath, line: loop.line })
        for (const call of callRecords) {
          if (call.start >= loop.start && call.end <= loop.end) {
            builder.addEdge('CONTAINS_CALL', loopId, call.id, {}, { repositoryPath: relPath, line: loop.line })
          }
        }
        loopRecords.push({ id: loopId, ...loop, file: relPath, enclosing: symbol.name })
      }
      symbolRecords.push({ id: symbolId, symbol, calls: callRecords, loops: loopRecords })
    }
    sources.set(relPath, { sourceFile, symbols, symbolRecords })
  }

  const supergraph = (() => {
    try {
      return fs.existsSync(supergraphPath) ? JSON.parse(fs.readFileSync(supergraphPath, 'utf8')) : null
    } catch (error) {
      builder.diagnostics.push({ kind: 'supergraph-read-error', path: supergraphPath, message: error.message })
      return null
    }
  })()
  if (!supergraph) builder.diagnostics.push({ kind: 'supergraph-missing', path: supergraphPath })
  const supergraphNodes = new Map((supergraph?.nodes || []).map(node => [node.id, node]))
  const supergraphTools = (supergraph?.nodes || []).filter(node => node.kind === 'dsh.tool')

  const mappingNodeId = `mapping:${slug(mapping.id)}`
  builder.addNode(mappingNodeId, 'dsh.semanticMapping', path.basename(mappingPath), {
    mappingId: mapping.id,
    file: mappingFile,
    schemaVersion: mapping.schemaVersion,
    stageCount: mapping.stages.length,
    transitionCount: mapping.transitions.length,
  }, { evidence: { repositoryPath: mappingFile }, provenance: 'ASSERTED', status: 'DECLARED' })

  const stageIds = new Set(mapping.stages.map(stage => stage.id))
  function resolveSymbol(anchor) {
    return [...sources.values()]
      .flatMap(source => source.symbolRecords)
      .find(record => record.symbol.file === anchor.file && record.symbol.name === anchor.symbol) || null
  }
  function resolveCall(anchor) {
    const matches = []
    for (const source of sources.values()) {
      for (const record of source.symbolRecords) {
        for (const call of record.calls) {
          if (call.callee === undefined) continue
          if (record.symbol.file !== anchor.file) continue
          if (anchor.enclosing && record.symbol.name !== anchor.enclosing) continue
          if (anchor.calleeIncludes && !call.callee.includes(anchor.calleeIncludes)) continue
          if (anchor.firstArg && call.firstArg !== anchor.firstArg) continue
          matches.push({ call, record })
        }
      }
    }
    return matches
  }
  function resolveLoop(anchor) {
    const loops = [...sources.values()].flatMap(source => source.symbolRecords.flatMap(record => record.loops))
    return resolveLoopAnchor(loops, anchor)
  }
  function ensureTool(anchor) {
    const tool = supergraphTools.find(node =>
      node.name === anchor.name
      && (!anchor.package || node.properties?.packageName === anchor.package))
    if (!tool) return null
    builder.importNode(tool)
    return builder.nodes.get(tool.id)
  }

  for (const stage of mapping.stages) {
    const stageNode = builder.addNode(stage.id, 'dsh.stage', stage.label || stage.id, {
      stageId: stage.id,
      label: stage.label || stage.id,
      description: stage.description || null,
      stageKind: stage.stageKind || 'operation',
      order: stage.order ?? null,
      semantic: true,
      mappingFile,
    }, { evidence: { repositoryPath: mappingFile }, provenance: 'ASSERTED', status: 'DECLARED' })
    builder.addEdge('DECLARED_IN', stage.id, mappingNodeId, {}, { repositoryPath: mappingFile })
    for (const anchor of stage.anchors || []) {
      if (anchor.kind === 'symbol') {
        const resolved = resolveSymbol(anchor)
        if (resolved) builder.addEdge('IMPLEMENTED_BY', stage.id, resolved.id, { anchorKind: 'symbol' }, { repositoryPath: anchor.file })
        else builder.diagnostics.push({ kind: 'unresolved-symbol-anchor', stageId: stage.id, anchor })
      } else if (anchor.kind === 'call') {
        const matches = resolveCall(anchor)
        if (matches.length === 0) builder.diagnostics.push({ kind: 'unresolved-call-anchor', stageId: stage.id, anchor })
        for (const match of matches) {
          builder.addEdge('IMPLEMENTED_BY', stage.id, match.call.id, {
            anchorKind: 'call',
            callee: match.call.callee,
            firstArg: match.call.firstArg,
          }, { repositoryPath: anchor.file, line: match.call.line })
        }
      } else if (anchor.kind === 'loop') {
        const resolved = resolveLoop(anchor)
        if (resolved) builder.addEdge('IMPLEMENTED_BY', stage.id, resolved.id, { anchorKind: 'loop', loopKind: resolved.loopKind }, { repositoryPath: anchor.file, line: resolved.line })
        else builder.diagnostics.push({ kind: 'unresolved-loop-anchor', stageId: stage.id, anchor })
      } else if (anchor.kind === 'tool') {
        const tool = ensureTool(anchor)
        if (tool) builder.addEdge('USES_TOOL', stage.id, tool.id, { toolName: anchor.name, packageName: anchor.package }, { repositoryPath: mappingFile })
        else builder.diagnostics.push({ kind: 'unresolved-tool-anchor', stageId: stage.id, anchor })
      }
    }
    for (const tracePoint of stage.tracePoints || []) {
      const traceId = tracePoint.id.startsWith('trace:') ? tracePoint.id : `trace:${tracePoint.id}`
      const eventNames = tracePoint.events || (tracePoint.event ? [tracePoint.event] : [])
      builder.addNode(traceId, 'dsh.tracePoint', traceId, {
        stageId: stage.id,
        strategy: tracePoint.strategy || 'dsh-event',
        event: tracePoint.event || null,
        events: eventNames,
        toolNames: tracePoint.toolNames || [],
        payload: tracePoint.payload || [],
        note: tracePoint.note || null,
        logger: true,
      }, { evidence: { repositoryPath: mappingFile }, provenance: 'ASSERTED', status: 'DECLARED' })
      builder.addEdge('HAS_TRACE_POINT', stage.id, traceId, {}, { repositoryPath: mappingFile })
      builder.addEdge('DECLARED_IN', traceId, mappingNodeId, {}, { repositoryPath: mappingFile })
      for (const name of eventNames) {
        const eventId = `event:${slug(name)}`
        builder.addNode(eventId, 'dsh.event', name, { name, channels: [] }, { evidence: { repositoryPath: mappingFile }, provenance: 'ASSERTED', status: 'DECLARED' })
        builder.addEdge('OBSERVES_EVENT', traceId, eventId, {}, { repositoryPath: mappingFile })
      }
      for (const toolName of tracePoint.toolNames || []) {
        for (const tool of builder.nodes.values()) {
          if (tool.kind === 'dsh.tool' && tool.name === toolName) {
            builder.addEdge('OBSERVES_TOOL', traceId, tool.id, { toolName }, { repositoryPath: mappingFile })
          }
        }
      }
    }
  }

  for (const transition of mapping.transitions || []) {
    if (!stageIds.has(transition.from) || !stageIds.has(transition.to)) {
      builder.diagnostics.push({ kind: 'transition-endpoint-missing', transition })
      continue
    }
    builder.addEdge(transition.kind || 'FLOWS_TO', transition.from, transition.to, {
      label: transition.label || null,
    }, { repositoryPath: mappingFile })
  }

  const result = builder.finish({
    path: normalizeSlashes(repoRoot),
    name: path.basename(repoRoot),
  }, mappingPath, mapping)
  const absoluteOut = path.resolve(outPath)
  fs.mkdirSync(path.dirname(absoluteOut), { recursive: true })
  fs.writeFileSync(absoluteOut, JSON.stringify(result, null, 2), 'utf8')
  return result
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const cli = parseArgs(process.argv.slice(2))
  if (!cli.repoPath) {
    console.error('Usage: node graph/dsh-extract/extractDshAgentGraph.mjs --repo <dsh-repo> [--stages <agent-stages.json>] [--supergraph <dsh-supergraph.json>] [--out <file.json>]')
    process.exit(1)
  }
  const outPath = cli.outPath || path.join(defaultDataRoot(), path.basename(path.resolve(cli.repoPath)), 'dsh-agent-graph.json')
  const stagesPath = cli.stagesPath || path.join(__dirname, 'agent-stages.json')
  const supergraphPath = cli.supergraphPath || path.join(defaultDataRoot(), path.basename(path.resolve(cli.repoPath)), 'dsh-supergraph.json')
  const started = Date.now()
  const graph = extractDshAgentGraph({ repoPath: cli.repoPath, stagesPath, supergraphPath, outPath })
  console.log(JSON.stringify({
    ok: true,
    outPath: path.resolve(outPath),
    stagesPath: path.resolve(stagesPath),
    durationMs: Date.now() - started,
    stats: graph.stats,
    diagnostics: graph.diagnostics.length,
    validation: graph.validation,
  }, null, 2))
  if (graph.diagnostics.length) {
    for (const diagnostic of graph.diagnostics.slice(0, 30)) console.error(JSON.stringify(diagnostic))
  }
}
