import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const CHECK_DEFINITIONS = [
  {
    id: 'markers.parse',
    ruleId: 'markers.parse',
    version: '1.0',
    name: 'Marker payloads parse and validate',
    description: 'Every @graphkoda marker contains valid JSON with nodes[] and edges[] and required declaration fields.',
    severity: 'ERROR',
    scopeLayers: ['syntax', 'semantic'],
    triggers: ['POST_COMMIT', 'ON_DEMAND'],
    deterministic: true,
    parametersSchema: null,
  },
  {
    id: 'graph.integrity',
    ruleId: 'graph.integrity',
    version: '1.0',
    name: 'Code graph integrity',
    description: 'Graph node and edge ids are unique, edge endpoints exist, and marker anchors resolve to indexed source.',
    severity: 'ERROR',
    scopeLayers: ['syntax', 'semantic'],
    triggers: ['POST_COMMIT', 'ON_DEMAND'],
    deterministic: true,
    parametersSchema: null,
  },
  {
    id: 'workspace.clean',
    ruleId: 'workspace.clean',
    version: '1.0',
    name: 'Working tree has no uncommitted changes',
    description: 'Reports a warning when the working tree differs from HEAD; useful before trusting a committed snapshot.',
    severity: 'WARNING',
    scopeLayers: ['syntax'],
    triggers: ['ON_DEMAND'],
    deterministic: true,
    parametersSchema: null,
  },
]

function issueFor(ruleId, severity, message, details = {}) {
  return {
    ruleId,
    severity,
    outcome: 'FAILED',
    message,
    nodeIds: details.nodeIds || [],
    edgeIds: details.edgeIds || [],
    anchors: details.anchors || [],
    evidence: details.evidence || undefined,
  }
}

function evaluateMarkersParse(index) {
  const issues = []
  for (const error of index.parseErrors || []) {
    issues.push(issueFor('markers.parse', 'ERROR', error.message, {
      evidence: { path: error.path, line: error.line },
    }))
  }
  for (const error of index.invalidMarkers || []) {
    issues.push(issueFor('markers.parse', 'ERROR', error.message, {
      evidence: { path: error.path, line: error.line },
    }))
  }
  return issues
}

function evaluateGraphIntegrity(index) {
  const issues = []
  const nodeIds = new Set(index.nodes.map(node => node.id))
  for (const duplicate of index.duplicateNodeIds || []) {
    issues.push(issueFor('graph.integrity', 'ERROR', `duplicate node id "${duplicate.id}"`, {
      nodeIds: [duplicate.id],
      evidence: duplicate,
    }))
  }
  for (const duplicate of index.duplicateEdgeIds || []) {
    issues.push(issueFor('graph.integrity', 'ERROR', `duplicate edge id "${duplicate}"`, {
      edgeIds: [duplicate],
    }))
  }
  for (const edge of index.edges) {
    if (!nodeIds.has(edge.from) || !nodeIds.has(edge.to)) {
      issues.push(issueFor('graph.integrity', 'ERROR', `edge "${edge.id}" has a missing endpoint`, {
        edgeIds: [edge.id],
        nodeIds: [edge.from, edge.to].filter(id => !nodeIds.has(id)),
        evidence: { from: edge.from, to: edge.to, sourcePath: edge.sourcePath },
      }))
    }
  }
  for (const anchor of index.unresolvedAnchors || []) {
    issues.push(issueFor('graph.integrity', 'ERROR', `anchor of "${anchor.nodeId}" does not resolve`, {
      nodeIds: [anchor.nodeId],
      anchors: [
        {
          kind: anchor.symbol ? 'SYMBOL' : 'FILE',
          repositoryPath: anchor.repositoryPath,
          symbol: anchor.symbol,
        },
      ],
      evidence: anchor,
    }))
  }
  return issues
}

function evaluateWorkspaceClean(index) {
  const lines = String(index.status || '').split('\n').filter(Boolean)
  if (lines.length === 0) return []
  return [issueFor('workspace.clean', 'WARNING', `working tree has ${lines.length} uncommitted change(s)`, {
    evidence: { status: lines },
  })]
}

function capped(issues, limit = 100) {
  return {
    issues: issues.slice(0, limit),
    omittedCount: Math.max(0, issues.length - limit),
  }
}

export function runChecks(repoPath, gitDir, index, options = {}) {
  const required = new Set(options.requiredChecks || ['markers.parse', 'graph.integrity'])
  const requested = Array.isArray(options.checkIds) && options.checkIds.length > 0
    ? new Set(options.checkIds)
    : required
  const selected = CHECK_DEFINITIONS.filter(definition => requested.has(definition.id))
  const startedAt = new Date().toISOString()
  const runId = `chk-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
  const checks = []
  const issues = []
  for (const definition of selected) {
    let rawIssues
    if (definition.id === 'markers.parse') rawIssues = evaluateMarkersParse(index)
    else if (definition.id === 'graph.integrity') rawIssues = evaluateGraphIntegrity(index)
    else if (definition.id === 'workspace.clean') rawIssues = evaluateWorkspaceClean(index)
    else rawIssues = [issueFor(definition.id, 'FATAL', 'check implementation is not available')]
    const { issues: kept, omittedCount } = capped(rawIssues)
    const failed = rawIssues.some(issue => issue.severity === 'ERROR' || issue.severity === 'FATAL')
    checks.push({
      checkId: definition.id,
      ruleId: definition.ruleId,
      version: definition.version,
      required: required.has(definition.id),
      outcome: failed ? 'FAILED' : 'PASSED',
      issueCount: rawIssues.length,
      omittedCount,
    })
    issues.push(...kept)
  }
  const outcome = checks.some(check => check.outcome === 'FAILED') ? 'FAILED' : 'PASSED'
  const report = {
    id: `urn:graphkoda:${path.basename(repoPath)}:validation:${runId}`,
    runId,
    snapshotId: `git:${gitDir}`,
    head: index.head,
    fingerprint: index.fingerprint,
    outcome,
    requiredChecks: [...required],
    checks,
    issues,
    startedAt,
    completedAt: new Date().toISOString(),
  }
  const directory = path.join(gitDir, 'graphkoda', 'checks')
  try {
    fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(path.join(directory, `${runId}.json`), JSON.stringify(report, null, 2), 'utf8')
    fs.writeFileSync(path.join(directory, 'last.json'), JSON.stringify(report, null, 2), 'utf8')
  } catch {
    // The report is still returned when the cache directory is not writable.
  }
  return report
}

export function checkCatalog(requiredChecks = ['markers.parse', 'graph.integrity']) {
  const required = new Set(requiredChecks)
  return CHECK_DEFINITIONS.map(definition => ({
    ...definition,
    required: required.has(definition.id),
  }))
}

export function latestCheckReport(gitDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(gitDir, 'graphkoda', 'checks', 'last.json'), 'utf8'))
  } catch {
    return null
  }
}
