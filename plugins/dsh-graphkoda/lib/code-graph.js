import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const INDEX_VERSION = 1
const MAX_FILES = 6000
const MAX_FILE_BYTES = 400000
const EXCLUDED_DIRECTORIES = new Set([
  '.git', 'node_modules', '.venv', 'venv', 'dist', 'build', 'coverage', '.cache',
  '.next', '.turbo', '.tools', 'target', '.idea', '.vscode-test',
])
const SOURCE_EXTENSIONS = new Set([
  '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs',
  '.py', '.go', '.rs', '.swift', '.kt', '.kts', '.java', '.cs',
  '.c', '.cc', '.cpp', '.h', '.hpp', '.rb', '.php', '.graphql',
])

function hash(value) {
  return createHash('sha256').update(value).digest('hex')
}

function git(repoPath, args, allowFail = false) {
  const result = spawnSync('git', args, {
    cwd: repoPath,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  })
  const status = result.status ?? 1
  if (status !== 0 && !allowFail) {
    throw new Error(`git ${args.join(' ')} failed: ${(result.stderr || result.stdout || '').trim()}`)
  }
  return { status, stdout: (result.stdout || '').trim(), stderr: (result.stderr || '').trim() }
}

export function gitRepositoryInfo(repoPath) {
  const root = git(repoPath, ['rev-parse', '--show-toplevel']).stdout
  const head = git(root, ['rev-parse', 'HEAD'], true).stdout || null
  const branch = git(root, ['branch', '--show-current'], true).stdout || null
  const status = git(root, ['status', '--porcelain'], true).stdout
  const gitDirRaw = git(root, ['rev-parse', '--git-dir']).stdout
  const gitDir = path.resolve(root, gitDirRaw)
  return { root, head, branch, status, gitDir }
}

function languageOf(extension) {
  const map = {
    '.ts': 'typescript', '.tsx': 'typescript', '.mts': 'typescript', '.cts': 'typescript',
    '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
    '.py': 'python', '.go': 'go', '.rs': 'rust', '.swift': 'swift',
    '.kt': 'kotlin', '.kts': 'kotlin', '.java': 'java', '.cs': 'csharp',
    '.c': 'c', '.cc': 'cpp', '.cpp': 'cpp', '.h': 'c', '.hpp': 'cpp',
    '.rb': 'ruby', '.php': 'php', '.graphql': 'graphql',
  }
  return map[extension] || 'text'
}

function findBalancedJson(text, start) {
  let depth = 0
  let inString = false
  let escaped = false
  for (let index = start; index < text.length; index += 1) {
    const character = text[index]
    if (inString) {
      if (escaped) escaped = false
      else if (character === '\\') escaped = true
      else if (character === '"') inString = false
      continue
    }
    if (character === '"') inString = true
    else if (character === '{') depth += 1
    else if (character === '}') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

function lineAt(text, index) {
  let line = 1
  for (let cursor = 0; cursor < index && cursor < text.length; cursor += 1) {
    if (text[cursor] === '\n') line += 1
  }
  return line
}

function isInsideComment(text, index) {
  let state = 'code'
  for (let cursor = 0; cursor < index; cursor += 1) {
    const character = text[cursor]
    const next = text[cursor + 1]
    if (state === 'line') {
      if (character === '\n') state = 'code'
      continue
    }
    if (state === 'block') {
      if (character === '*' && next === '/') {
        state = 'code'
        cursor += 1
      }
      continue
    }
    if (state === 'single' || state === 'double' || state === 'template') {
      if (character === '\\') {
        cursor += 1
      } else if (
        (state === 'single' && character === "'")
        || (state === 'double' && character === '"')
        || (state === 'template' && character === '`')
      ) {
        state = 'code'
      }
      continue
    }
    if (character === '/' && next === '/') {
      state = 'line'
      cursor += 1
    } else if (character === '/' && next === '*') {
      state = 'block'
      cursor += 1
    } else if (character === "'") {
      state = 'single'
    } else if (character === '"') {
      state = 'double'
    } else if (character === '`') {
      state = 'template'
    } else if (character === '#' && (cursor === 0 || text[cursor - 1] === '\n' || /\s/.test(text[cursor - 1]))) {
      state = 'line'
    }
  }
  return state === 'line' || state === 'block'
}

function findMarkers(content, relativePath) {
  const candidates = []
  let from = 0
  while (from < content.length) {
    const markerIndex = content.indexOf('@graphkoda', from)
    if (markerIndex === -1) break
    if (!isInsideComment(content, markerIndex)) {
      from = markerIndex + 10
      continue
    }
    const braceIndex = content.indexOf('{', markerIndex)
    if (braceIndex === -1 || braceIndex - markerIndex > 400) {
      candidates.push({ error: 'marker is not followed by a JSON object', line: lineAt(content, markerIndex) })
      from = markerIndex + 10
      continue
    }
    const end = findBalancedJson(content, braceIndex)
    if (end === -1) {
      candidates.push({ error: 'marker JSON object is not closed', line: lineAt(content, markerIndex) })
      from = markerIndex + 10
      continue
    }
    const raw = content.slice(braceIndex, end + 1)
    try {
      candidates.push({ payload: JSON.parse(raw), line: lineAt(content, markerIndex) })
    } catch (error) {
      candidates.push({ error: `marker JSON parse failed: ${error.message}`, line: lineAt(content, markerIndex) })
    }
    from = end + 1
  }
  return candidates
}

function extractSymbols(content, language) {
  const patterns = []
  if (language === 'javascript' || language === 'typescript') {
    patterns.push(
      /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/gm,
      /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/gm,
      /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\()/gm,
    )
  } else if (language === 'python') {
    patterns.push(/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/gm, /^\s*class\s+([A-Za-z_]\w*)/gm)
  } else if (language === 'swift') {
    patterns.push(/\bfunc\s+([A-Za-z_]\w*)/g, /\b(?:class|struct|enum|protocol|actor)\s+([A-Za-z_]\w*)/g)
  } else if (language === 'go') {
    patterns.push(/\bfunc\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/g, /\btype\s+([A-Za-z_]\w*)\s+(?:struct|interface)/g)
  } else if (language === 'rust') {
    patterns.push(/\b(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/g, /\b(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/g)
  } else if (language === 'kotlin') {
    patterns.push(/\bfun\s+([A-Za-z_]\w*)/g, /\b(?:class|object|interface)\s+([A-Za-z_]\w*)/g)
  } else if (language === 'java' || language === 'csharp') {
    patterns.push(/\b(?:class|interface|enum|record)\s+([A-Za-z_]\w*)/g, /\b(?:public|private|protected|static|async|\s)+[\w<>\[\],]+\s+([A-Za-z_]\w*)\s*\(/g)
  }
  const symbols = []
  const seen = new Set()
  for (const pattern of patterns) {
    let match
    while ((match = pattern.exec(content)) !== null) {
      const name = match[1]
      if (!name || seen.has(name)) continue
      seen.add(name)
      symbols.push({
        name,
        line: lineAt(content, match.index),
        kind: /class|struct|enum|protocol|actor|interface|trait|object|record/.test(match[0]) ? 'type' : 'function',
      })
    }
  }
  return symbols
}

function walkSourceFiles(root, relative = '') {
  const output = []
  let entries
  try {
    entries = fs.readdirSync(path.join(root, relative), { withFileTypes: true })
  } catch {
    return output
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    const rel = relative ? `${relative}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      if (EXCLUDED_DIRECTORIES.has(entry.name)) continue
      output.push(...walkSourceFiles(root, rel))
    } else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      output.push(rel)
    }
    if (output.length >= MAX_FILES) break
  }
  return output
}

function buildIndex(repoPath, info, force) {
  const startedAt = Date.now()
  const cacheDirectory = path.join(info.gitDir, 'graphkoda')
  const cacheFile = path.join(cacheDirectory, 'index.json')
  const fingerprint = hash(`${info.head || ''}|${info.status}|${INDEX_VERSION}`)
  if (!force) {
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
      if (cached.version === INDEX_VERSION && cached.fingerprint === fingerprint) {
        return { ...cached, freshness: 'FRESH', cached: true }
      }
    } catch {
      // Cache absent or unreadable: rebuild below.
    }
  }

  const nodes = new Map()
  const edges = new Map()
  const parseErrors = []
  const invalidMarkers = []
  const duplicateNodeIds = []
  const duplicateEdgeIds = []
  const unresolvedAnchors = []
  let markerCount = 0

  const addNode = (node, origin) => {
    if (nodes.has(node.id)) {
      duplicateNodeIds.push({ id: node.id, origin, existing: nodes.get(node.id).origin })
      return
    }
    nodes.set(node.id, node)
  }
  const addEdge = (edge) => {
    if (edges.has(edge.id)) {
      duplicateEdgeIds.push(edge.id)
      return
    }
    edges.set(edge.id, edge)
  }

  const files = walkSourceFiles(info.root)
  for (const relativePath of files) {
    const absolutePath = path.join(info.root, relativePath)
    let stat
    try {
      stat = fs.statSync(absolutePath)
    } catch {
      continue
    }
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue
    let content
    try {
      content = fs.readFileSync(absolutePath, 'utf8')
    } catch {
      continue
    }
    const language = languageOf(path.extname(relativePath).toLowerCase())
    const fileId = `file:${relativePath}`
    addNode({
      id: fileId,
      kind: 'file',
      layer: 'syntax',
      name: path.basename(relativePath),
      path: relativePath,
      language,
      origin: 'extractor',
    }, 'extractor')

    for (const symbol of extractSymbols(content, language)) {
      const symbolId = `symbol:${relativePath}#${symbol.name}`
      addNode({
        id: symbolId,
        kind: symbol.kind,
        layer: 'syntax',
        name: symbol.name,
        path: relativePath,
        language,
        line: symbol.line,
        origin: 'extractor',
      }, 'extractor')
      addEdge({
        id: `contains:${fileId}->${symbolId}`,
        layer: 'syntax',
        kind: 'CONTAINS',
        from: fileId,
        to: symbolId,
      })
    }

    for (const candidate of findMarkers(content, relativePath)) {
      if (candidate.error) {
        parseErrors.push({ path: relativePath, line: candidate.line, message: candidate.error })
        continue
      }
      const payload = candidate.payload
      if (!payload || typeof payload !== 'object' || !Array.isArray(payload.nodes) || !Array.isArray(payload.edges)) {
        invalidMarkers.push({ path: relativePath, line: candidate.line, message: 'payload must contain nodes[] and edges[]' })
        continue
      }
      if (typeof payload.schemaVersion !== 'string') {
        invalidMarkers.push({ path: relativePath, line: candidate.line, message: 'payload must contain schemaVersion' })
      }
      markerCount += 1
      for (const declaration of payload.nodes) {
        if (!declaration || typeof declaration.id !== 'string' || !declaration.layer || !declaration.kind) {
          invalidMarkers.push({ path: relativePath, line: candidate.line, message: 'node declaration requires id, layer and kind' })
          continue
        }
        if (!Array.isArray(declaration.anchors)) {
          invalidMarkers.push({ path: relativePath, line: candidate.line, message: `node ${declaration.id} requires anchors[]` })
        }
        const node = {
          id: declaration.id,
          kind: declaration.kind,
          layer: declaration.layer,
          name: declaration.name,
          properties: declaration.properties,
          anchors: Array.isArray(declaration.anchors) ? declaration.anchors : [],
          provenance: declaration.provenance || 'ASSERTED',
          status: declaration.status || 'DECLARED',
          schemaVersion: declaration.schemaVersion || payload.schemaVersion,
          sourcePath: relativePath,
          sourceLine: candidate.line,
          origin: 'marker',
        }
        addNode(node, relativePath)
        for (const anchor of node.anchors) {
          if (!anchor || typeof anchor.repositoryPath !== 'string') continue
          const anchorPath = anchor.repositoryPath.replace(/\\/g, '/').replace(/^\.\//, '')
          const targetFileId = `file:${anchorPath}`
          let targetId = nodes.has(targetFileId) ? targetFileId : null
          if (anchor.symbol) {
            const candidateSymbol = `symbol:${anchorPath}#${anchor.symbol}`
            if (nodes.has(candidateSymbol)) targetId = candidateSymbol
          }
          if (!targetId) {
            unresolvedAnchors.push({
              nodeId: declaration.id,
              repositoryPath: anchor.repositoryPath,
              symbol: anchor.symbol,
              sourcePath: relativePath,
              line: candidate.line,
            })
            continue
          }
          addEdge({
            id: `anchor:${declaration.id}->${targetId}`,
            layer: 'syntax',
            kind: 'ANCHORED_TO',
            from: declaration.id,
            to: targetId,
          })
        }
      }
      for (const declaration of payload.edges) {
        if (!declaration || typeof declaration.id !== 'string' || !declaration.from || !declaration.to || !declaration.layer || !declaration.kind) {
          invalidMarkers.push({ path: relativePath, line: candidate.line, message: 'edge declaration requires id, layer, kind, from and to' })
          continue
        }
        addEdge({
          id: declaration.id,
          layer: declaration.layer,
          kind: declaration.kind,
          from: declaration.from,
          to: declaration.to,
          properties: declaration.properties,
          provenance: declaration.provenance || 'ASSERTED',
          schemaVersion: declaration.schemaVersion || payload.schemaVersion,
          sourcePath: relativePath,
          sourceLine: candidate.line,
        })
      }
    }
  }

  const index = {
    version: INDEX_VERSION,
    repoRoot: info.root,
    head: info.head,
    branch: info.branch,
    status: info.status,
    fingerprint,
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    truncated: files.length >= MAX_FILES,
    fileCount: files.length,
    markerCount,
    nodes: [...nodes.values()],
    edges: [...edges.values()],
    parseErrors,
    invalidMarkers,
    duplicateNodeIds,
    duplicateEdgeIds,
    unresolvedAnchors,
  }
  try {
    fs.mkdirSync(cacheDirectory, { recursive: true })
    fs.writeFileSync(cacheFile, JSON.stringify(index), 'utf8')
  } catch {
    // Indexing still works without a cache.
  }
  return { ...index, freshness: 'FRESH', cached: false }
}

export function getCodeGraph(repoPath, options = {}) {
  const info = gitRepositoryInfo(repoPath)
  return { info, index: buildIndex(info.root, info, Boolean(options.force)) }
}

function normalizeQuery(value) {
  return String(value || '').trim().toLowerCase()
}

export function searchCodeGraph(index, input = {}) {
  const query = normalizeQuery(input.query)
  const layers = new Set((input.layers || []).map(String))
  const kinds = new Set((input.kinds || []).map(String))
  const limit = Math.max(1, Math.min(100, Number(input.limit) || 20))
  const hits = []
  for (const node of index.nodes) {
    if (layers.size && !layers.has(node.layer)) continue
    if (kinds.size && !kinds.has(node.kind)) continue
    const fields = [node.id, node.name, node.path, node.sourcePath, node.kind, node.layer, JSON.stringify(node.properties || {})]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    if (query && !fields.includes(query)) continue
    let score = 1
    if (node.name && normalizeQuery(node.name) === query) score = 8
    else if (node.id.toLowerCase().includes(query)) score = 5
    else if (node.kind === 'file' && node.path && node.path.toLowerCase().includes(query)) score = 4
    else if (node.origin === 'marker') score = 3
    hits.push({
      id: node.id,
      entityType: node.origin === 'marker' ? 'graph-node' : 'syntax-node',
      kind: node.kind,
      layer: node.layer,
      name: node.name || node.path || node.id,
      path: node.path || node.sourcePath,
      line: node.line || node.sourceLine,
      score,
    })
  }
  hits.sort((a, b) => b.score - a.score || String(a.name).localeCompare(String(b.name)))
  return { query: input.query || '', total: hits.length, hits: hits.slice(0, limit), truncated: hits.length > limit }
}

export function computeGraphSlice(index, changedFiles, limitNodes = 80) {
  const changed = new Set(changedFiles.map(file => file.replace(/\\/g, '/')))
  const selected = new Map()
  for (const node of index.nodes) {
    const nodePath = node.path || node.sourcePath
    if ((nodePath && changed.has(nodePath)) || (node.origin === 'marker' && !changed.size)) {
      selected.set(node.id, node)
    }
    if (selected.size >= limitNodes) break
  }
  if (selected.size === 0) {
    for (const node of index.nodes) {
      if (node.origin === 'marker' || node.kind === 'file') selected.set(node.id, node)
      if (selected.size >= Math.min(limitNodes, 30)) break
    }
  }
  const edges = index.edges.filter(edge => selected.has(edge.from) && selected.has(edge.to)).slice(0, limitNodes * 2)
  return { nodes: [...selected.values()], edges, truncated: selected.size >= limitNodes }
}

export function changedFilesFor(contextInfo, cwdOrRoot) {
  const gitInfo = gitRepositoryInfo(cwdOrRoot)
  const status = git(gitInfo.root, ['status', '--porcelain', '-uall'], true).stdout.split('\n').filter(Boolean)
  const files = new Set()
  for (const line of status) {
    const raw = line.slice(3).trim()
    const renamed = raw.split(' -> ')
    for (const item of renamed) {
      if (item) files.add(item.replace(/^"|"$/g, ''))
    }
  }
  const last = git(gitInfo.root, ['show', '--name-only', '--format=', 'HEAD'], true).stdout
  for (const file of last.split('\n')) {
    if (file.trim()) files.add(file.trim())
  }
  return [...files]
}
