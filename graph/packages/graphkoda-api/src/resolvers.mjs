import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { GraphQLError, Kind, valueFromASTUntyped } from 'graphql'
import { GitIntentStore } from '../../../../plugins/dsh-graphkoda/lib/git-intent-store.js'
import {
  getCodeGraph,
  searchCodeGraph,
  computeGraphSlice,
  changedFilesFor,
  gitRepositoryInfo,
} from '../../../../plugins/dsh-graphkoda/lib/code-graph.js'
import {
  CHECK_DEFINITIONS,
  checkCatalog,
  latestCheckReport,
  runChecks,
} from '../../../../plugins/dsh-graphkoda/lib/checks.js'

const PROVENANCE = new Set(['INFERRED', 'ASSERTED', 'OBSERVED', 'VERIFIED'])
const STATUS = new Set(['DECLARED', 'EXTRACTED', 'VERIFIED', 'UNVERIFIED', 'CONTRADICTED', 'STALE'])

function git(repoPath, args, allowFail = false) {
  const result = spawnSync('git', args, {
    cwd: repoPath,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  })
  const status = result.status ?? 1
  if (status !== 0 && !allowFail) {
    throw new GraphQLError(`git ${args.join(' ')} failed: ${(result.stderr || result.stdout || '').trim()}`)
  }
  return { status, stdout: (result.stdout || '').trim(), stderr: (result.stderr || '').trim() }
}

function taskIdFrom(value) {
  const text = String(value || '')
  const marker = ':task:'
  const index = text.lastIndexOf(marker)
  return index >= 0 ? text.slice(index + marker.length) : text
}

function externalRef(ref) {
  if (!ref) return null
  const providerId = ref.providerId || 'external'
  const entityType = ref.entityType || 'entity'
  const externalId = ref.externalId || 'unknown'
  return {
    id: ref.id || `ext:${providerId}:${entityType}:${externalId}`,
    providerId,
    entityType,
    externalId,
    uri: ref.uri ?? null,
    version: ref.version ?? null,
    contentHash: ref.contentHash ?? null,
    metadata: ref.metadata ?? null,
  }
}

function toGraphNode(node) {
  return {
    id: node.id,
    layer: node.layer || 'syntax',
    kind: node.kind || 'unknown',
    name: node.name || node.path || node.sourcePath || node.id,
    properties: node.properties ?? {
      path: node.path || node.sourcePath,
      language: node.language,
      line: node.line || node.sourceLine,
      origin: node.origin,
    },
    anchors: Array.isArray(node.anchors)
      ? node.anchors
      : node.path
        ? [{ kind: 'FILE', repositoryPath: node.path, language: node.language }]
        : [],
    provenance: PROVENANCE.has(node.provenance) ? node.provenance : 'INFERRED',
    status: STATUS.has(node.status) ? node.status : 'EXTRACTED',
    schemaVersion: node.schemaVersion || '0.1',
    createdAt: null,
    updatedAt: null,
  }
}

function toGraphEdge(edge) {
  return {
    ...edge,
    properties: edge.properties ?? null,
    provenance: PROVENANCE.has(edge.provenance) ? edge.provenance : 'INFERRED',
    status: STATUS.has(edge.status) ? edge.status : 'EXTRACTED',
    schemaVersion: edge.schemaVersion || '0.1',
  }
}

function placeholderNode(id) {
  return {
    id,
    layer: 'syntax',
    kind: 'unknown',
    name: id,
    properties: null,
    anchors: [],
    provenance: 'INFERRED',
    status: 'EXTRACTED',
    schemaVersion: '0.1',
    createdAt: null,
    updatedAt: null,
  }
}

function currentSnapshot(ctx, index) {
  const revision = index.head || 'WORKTREE'
  return {
    id: `snap:${ctx.projectId}:${revision}:${String(index.fingerprint || '').slice(0, 12)}`,
    repository: ctx.projectId,
    revision,
    schemaVersion: '0.1',
    createdAt: index.generatedAt,
    _index: index,
  }
}

function makeRepository(ctx) {
  const info = ctx.gitInfo
  const url = git(ctx.repoPath, ['remote', 'get-url', 'origin'], true).stdout || null
  return {
    id: `git:${ctx.projectId}:repo`,
    projectId: ctx.projectId,
    name: path.basename(ctx.repoPath),
    url,
    defaultBranch: info.branch || 'main',
    headOid: info.head || null,
  }
}

async function getCommit(ctx, oid) {
  if (!oid) return null
  if (ctx.commitCache.has(oid)) return ctx.commitCache.get(oid)
  const format = '%H%x00%an%x00%ae%x00%aI%x00%P%x00%s'
  const result = git(ctx.repoPath, ['show', '-s', `--format=${format}`, oid], true)
  if (result.status !== 0 || !result.stdout) return null
  const [hash, authorName, authorEmail, committedAt, parents, message] = result.stdout.split('\0')
  const commit = {
    id: `git:${ctx.projectId}:commit:${hash}`,
    oid: hash,
    message: message || '',
    author: { id: `git-author:${authorEmail || authorName || 'unknown'}`, kind: 'HUMAN', displayName: authorName || authorEmail || 'Unknown' },
    committedAt: committedAt || null,
    parentsOids: parents ? parents.split(' ').filter(Boolean) : [],
    _repository: makeRepository(ctx),
    _projectId: ctx.projectId,
  }
  ctx.commitCache.set(oid, commit)
  return commit
}

function assertProject(ctx, projectId) {
  if (projectId && projectId !== ctx.projectId) {
    throw new GraphQLError(`Unknown projectId "${projectId}"; this server serves "${ctx.projectId}"`, {
      extensions: { code: 'PROJECT_NOT_FOUND' },
    })
  }
}

function taskMetaOrThrow(ctx, value) {
  const taskId = taskIdFrom(value)
  const meta = ctx.store.getTask(taskId)
  if (!meta) throw new GraphQLError(`Task "${taskId}" not found`, { extensions: { code: 'TASK_NOT_FOUND' } })
  return meta
}

function eventToGraphql(event) {
  if (!event) return null
  return {
    ...event,
    sessionRef: externalRef(event.sessionRef),
    trackerRef: externalRef(event.trackerRef),
    contentRef: null,
  }
}

async function extractionRunFor(ctx, index) {
  return {
    id: `extract:${ctx.projectId}:${index.fingerprint}`,
    projectId: ctx.projectId,
    providerId: 'local-code-graph',
    repository: makeRepository(ctx),
    commit: index.head ? await ctx.getCommit(index.head) : null,
    revision: index.head || 'WORKTREE',
    baseCommit: null,
    status: 'SUCCEEDED',
    snapshot: currentSnapshot(ctx, index),
    baseSnapshot: null,
    delta: null,
    errors: [
      ...(index.parseErrors || []).map(error => `marker parse: ${error.path}:${error.line} ${error.message}`),
      ...(index.invalidMarkers || []).map(error => `marker invalid: ${error.path}:${error.line} ${error.message}`),
    ],
    startedAt: new Date(Date.parse(index.generatedAt) - (index.durationMs || 0)).toISOString(),
    completedAt: index.generatedAt,
  }
}

async function codeStateFor(ctx, index) {
  return {
    id: `code:${ctx.projectId}:${index.head || 'WORKTREE'}:${String(index.fingerprint || '').slice(0, 12)}`,
    projectId: ctx.projectId,
    repository: makeRepository(ctx),
    commit: index.head ? await ctx.getCommit(index.head) : null,
    workingTree: Boolean(String(index.status || '').trim()),
    snapshot: currentSnapshot(ctx, index),
    baseSnapshot: null,
    freshness: 'FRESH',
    extraction: await extractionRunFor(ctx, index),
    generatedAt: index.generatedAt,
  }
}

function definitionFor(ctx, id) {
  const required = new Set(ctx.cfg.requiredChecks)
  const source = checkCatalog(ctx.cfg.requiredChecks).find(definition => definition.id === id)
  if (!source) return null
  return {
    id: source.id,
    ruleId: source.ruleId,
    version: source.version,
    name: source.name,
    description: source.description,
    providerId: 'builtin-checks',
    severity: source.severity,
    deterministic: true,
    scopeLayers: source.scopeLayers,
    triggers: source.triggers,
    defaultRequired: required.has(source.id),
    parametersSchema: source.parametersSchema,
    implementation: null,
  }
}

function policyFor(ctx) {
  const catalog = checkCatalog(ctx.cfg.requiredChecks)
  const required = new Set(ctx.cfg.requiredChecks)
  return {
    id: `policy:${ctx.projectId}:default`,
    projectId: ctx.projectId,
    name: 'Default policy',
    description: 'Built-in MVP policy for this repository.',
    branchPattern: null,
    environment: null,
    required: catalog.filter(item => required.has(item.id)).map(item => ({
      checkId: item.id,
      version: item.version,
      required: true,
      severity: item.severity,
      config: null,
    })),
    optional: catalog.filter(item => !required.has(item.id)).map(item => ({
      checkId: item.id,
      version: item.version,
      required: false,
      severity: item.severity,
      config: null,
    })),
    onRequiredFailure: 'report',
  }
}

function checkRunFor(ctx, index, definition, reportSummary, report) {
  const required = new Set(ctx.cfg.requiredChecks)
  const checkReport = {
    id: `${report.id}:${definition.id}`,
    snapshotId: currentSnapshot(ctx, index).id,
    outcome: reportSummary?.outcome || 'SKIPPED',
    issues: (report?.issues || []).filter(issue => issue.ruleId === definition.ruleId),
    startedAt: report?.startedAt || null,
    completedAt: report?.completedAt || null,
    _index: index,
  }
  return {
    id: `${report?.runId || 'run'}:${definition.id}`,
    projectId: ctx.projectId,
    check: definition,
    policy: policyFor(ctx),
    required: required.has(definition.id),
    trigger: 'ON_DEMAND',
    task: null,
    snapshot: currentSnapshot(ctx, index),
    baseSnapshot: null,
    delta: null,
    changeSet: null,
    status: reportSummary?.outcome || 'SKIPPED',
    report: checkReport,
    parameters: null,
    startedAt: report?.startedAt || null,
    completedAt: report?.completedAt || null,
    _index: index,
  }
}

function checkRunsFromReport(ctx, index, report) {
  if (!report) return []
  return (report.checks || [])
    .map(summary => {
      const definition = definitionFor(ctx, summary.checkId)
      return definition ? checkRunFor(ctx, index, definition, summary, report) : null
    })
    .filter(Boolean)
}

async function taskResultFor(ctx, task, index) {
  const events = ctx.store.listEvents(task.taskId)
  const links = events.filter(event => event.kind === 'COMMIT_LINK' && event.commitOid)
  if (links.length === 0) return null
  const headCommit = await ctx.getCommit(links[links.length - 1].commitOid)
  if (!headCommit) return null
  const gitInfo = ctx.gitInfo
  const report = latestCheckReport(gitInfo.gitDir)
  return {
    id: `task-result:${ctx.projectId}:${task.taskId}:${headCommit.oid}`,
    projectId: ctx.projectId,
    task,
    revision: null,
    baseCommit: null,
    headCommit,
    changeSet: null,
    snapshot: currentSnapshot(ctx, index),
    extraction: await extractionRunFor(ctx, index),
    delta: null,
    checkRuns: checkRunsFromReport(ctx, index, report),
    testRuns: [],
    deployments: [],
    createdAt: new Date().toISOString(),
    _index: index,
  }
}

function providerList(ctx) {
  const info = ctx.gitInfo
  return [
    {
      id: 'intent-git-local',
      kind: 'INTENT_STORE',
      name: 'Git intent journal',
      version: '1.0',
      description: 'Append-only task and intent journal stored on a dedicated Git branch.',
      schemaVersion: '1.0',
      capabilities: [
        { name: 'read', description: 'Read task metadata and events.', mutating: false, risk: 'READ_ONLY' },
        { name: 'append', description: 'Append immutable intent events.', mutating: true, risk: 'LOW' },
      ],
      health: 'HEALTHY',
      metadata: { branch: ctx.cfg.intentBranch, rootPath: ctx.cfg.intentRoot },
    },
    {
      id: 'local-code-graph',
      kind: 'CODE_EXTRACTOR',
      name: 'Local code graph extractor',
      version: '1.0',
      description: 'Indexes source files, common declarations and @graphkoda markers into a local graph cache.',
      schemaVersion: '0.1',
      capabilities: [
        { name: 'extract', description: 'Build an incremental code-graph index.', mutating: false, risk: 'READ_ONLY' },
        { name: 'search', description: 'Search the indexed graph.', mutating: false, risk: 'READ_ONLY' },
      ],
      health: 'HEALTHY',
      metadata: { head: info.head, branch: info.branch },
    },
    {
      id: 'builtin-checks',
      kind: 'CHECK',
      name: 'Built-in deterministic checks',
      version: '1.0',
      description: 'markers.parse, graph.integrity and optional workspace.clean.',
      schemaVersion: '0.1',
      capabilities: [
        { name: 'run', description: 'Run deterministic checks against the current graph index.', mutating: false, risk: 'READ_ONLY' },
      ],
      health: 'HEALTHY',
      metadata: { checks: CHECK_DEFINITIONS.map(definition => definition.id) },
    },
  ]
}

function normalizeActor(input) {
  if (!input) return { id: 'agent', kind: 'AGENT', displayName: 'Agent' }
  return {
    id: input.id || (input.kind === 'HUMAN' ? 'user' : 'agent'),
    kind: input.kind || 'AGENT',
    displayName: input.displayName || (input.kind === 'HUMAN' ? 'User' : 'Agent'),
  }
}

async function recordEventFromInput(ctx, input) {
  if (input.contentRefId && !input.content) {
    throw new GraphQLError('contentRefId is not supported by the local Git intent store; pass content', {
      extensions: { code: 'UNSUPPORTED_CONTENT_REF' },
    })
  }
  if (!input.content) throw new GraphQLError('recordIntentEvent requires content', { extensions: { code: 'BAD_USER_INPUT' } })
  const recorded = await ctx.store.recordEvent({
    taskId: taskIdFrom(input.taskId),
    kind: input.kind,
    content: input.content,
    actorKind: input.actor?.kind || 'AGENT',
    actorId: input.actor?.id,
    actorName: input.actor?.displayName,
    occurredAt: input.occurredAt,
    commitOid: input.commitOid,
    sessionRef: input.sessionRef,
    trackerRef: input.trackerRef,
    supersedesEventId: input.supersedesEventId,
    idempotencyKey: input.idempotencyKey,
    provenance: input.provenance || 'ASSERTED',
  })
  return recorded
}

function toTaskRevision(ctx, task, events) {
  const headLink = events.filter(event => event.kind === 'COMMIT_LINK' && event.commitOid).pop()
  return {
    id: `urn:graphkoda:${ctx.projectId}:revision:${task.taskId}:1`,
    task,
    number: 1,
    summary: task.title,
    state: task.state,
    events: events.map(eventToGraphql),
    baseCommit: null,
    headCommit: headLink ? { _commitOid: headLink.commitOid } : null,
    createdAt: task.createdAt,
  }
}

async function gitIntentJournal(ctx, input = {}) {
  const head = ctx.store.getHead()
  const snapshot = head
    ? {
        projectId: ctx.projectId,
        branch: ctx.cfg.intentBranch,
        ref: ctx.store.ref,
        headCommit: await ctx.getCommit(head),
        formatVersion: '1.0',
        entries: [],
        pageInfo: { hasNextPage: false, endCursor: null },
        truncated: false,
      }
    : {
        projectId: ctx.projectId,
        branch: ctx.cfg.intentBranch,
        ref: ctx.store.ref,
        headCommit: null,
        formatVersion: '1.0',
        entries: [],
        pageInfo: { hasNextPage: false, endCursor: null },
        truncated: false,
      }
  if (!head) return snapshot
  const root = `${ctx.store.rootPath}/tasks`
  let files = ctx.store.listTreeFiles(head, root).filter(file => /\/events\/[^/]+\.json$/.test(file))
  if (input.taskId) {
    const taskId = taskIdFrom(input.taskId)
    files = files.filter(file => file.includes(`/tasks/${taskId}/events/`))
  }
  files.sort()
  if (input.after) files = files.filter(file => file > String(input.after))
  const limit = Math.max(1, Math.min(200, Number(input.limit) || 50))
  const pageFiles = files.slice(0, limit)
  const entries = []
  let previousByTask = new Map()
  for (const file of pageFiles) {
    const event = ctx.store.readJson(head, file)
    if (!event) continue
    const fileName = path.posix.basename(file)
    const match = /^(\d+)-/.exec(fileName)
    const sequence = match ? Number(match[1]) : 0
    const commitOid = git(ctx.repoPath, ['log', '-1', '--format=%H', head, '--', file], true).stdout || head
    const commit = await ctx.getCommit(commitOid)
    const blobOid = git(ctx.repoPath, ['rev-parse', `${head}:${file}`], true).stdout || ''
    entries.push({
      id: event.id,
      event: eventToGraphql({ ...event, taskId: event.taskId || taskIdFrom(file.split('/').at(-3)) }),
      commit,
      path: file,
      blobOid,
      sequence,
      contentHash: event.contentHash || '',
      previousEntryId: previousByTask.get(event.taskId) || null,
    })
    previousByTask.set(event.taskId, event.id)
  }
  snapshot.entries = entries
  snapshot.pageInfo = {
    hasNextPage: files.length > limit,
    endCursor: entries.length ? entries[entries.length - 1].path : null,
  }
  snapshot.truncated = files.length > limit
  return snapshot
}

export function createRequestContext(cfg) {
  const gitInfo = gitRepositoryInfo(cfg.repoPath)
  const store = new GitIntentStore({
    repoPath: gitInfo.root,
    branch: cfg.intentBranch,
    rootPath: cfg.intentRoot,
    projectId: cfg.projectId || path.basename(gitInfo.root),
    authorName: cfg.authorName,
    authorEmail: cfg.authorEmail,
  })
  const ctx = {
    cfg,
    repoPath: gitInfo.root,
    projectId: cfg.projectId || path.basename(gitInfo.root),
    gitInfo,
    store,
    commitCache: new Map(),
    graphPromise: null,
    async getIndex(force = false) {
      if (force || !this.graphPromise) {
        this.graphPromise = Promise.resolve(getCodeGraph(this.repoPath, { force }))
          .then(result => result.index)
      }
      return this.graphPromise
    },
    async getCommit(oid) {
      return getCommit(this, oid)
    },
    async nodeById(id) {
      const index = await this.getIndex()
      const node = index.nodes.find(candidate => candidate.id === id)
      return node ? toGraphNode(node) : placeholderNode(id)
    },
  }
  return ctx
}

function buildContextBundle(ctx, request, index, slice) {
  const projectId = assertProject(ctx, request.projectId)
  const taskId = request.taskId ? taskIdFrom(request.taskId) : null
  const task = taskId ? ctx.store.getTask(taskId) : null
  if (taskId && !task) throw new GraphQLError(`Task "${taskId}" not found`, { extensions: { code: 'TASK_NOT_FOUND' } })
  const events = task ? ctx.store.listEvents(task.taskId) : []
  const report = latestCheckReport(ctx.gitInfo.gitDir)
  const maxNodes = Math.max(10, Math.min(60, Math.floor((Number(request.tokenBudget) || 4000) / 120)))
  const nodes = slice.nodes.slice(0, maxNodes).map(toGraphNode)
  const edges = slice.edges.slice(0, maxNodes * 2).map(toGraphEdge)
  const taskContext = task
    ? {
        task,
        activeRevision: toTaskRevision(ctx, task, events),
        recentEvents: events.slice(-12).map(eventToGraphql),
        constraints: events.filter(event => event.kind === 'CONSTRAINT').slice(-20).map(eventToGraphql),
        openQuestions: events.filter(event => event.kind === 'QUESTION' || event.kind === 'ANSWER').slice(-20).map(eventToGraphql),
      }
    : null
  return {
    id: `urn:graphkoda:${ctx.projectId}:context:${Date.now().toString(36)}`,
    projectId: ctx.projectId,
    generatedAt: new Date().toISOString(),
    taskContext,
    graph: {
      rootIds: nodes.map(node => node.id),
      nodes,
      edges,
      truncated: slice.truncated || (slice.nodes.length > maxNodes),
    },
    codeState: null,
    checks: checkRunsFromReport(ctx, index, report),
    tests: [],
    signals: [],
    infrastructure: [],
    deployments: [],
    providers: providerList(ctx),
    provenance: [
      {
        subjectId: null,
        source: 'git',
        snapshotId: currentSnapshot(ctx, index).id,
        revision: index.head || 'WORKTREE',
        observedAt: index.generatedAt,
        note: 'Context assembled from the local Git intent journal and code-graph index.',
      },
    ],
    budget: {
      limitTokens: Math.max(500, Number(request.tokenBudget) || 4000),
      usedTokens: Math.max(0, JSON.stringify(nodes).length / 4 | 0),
      truncated: slice.truncated || (slice.nodes.length > maxNodes),
      omittedCount: Math.max(0, slice.nodes.length - nodes.length),
    },
    _index: index,
  }
}

export function createResolvers() {
  const scalarJSON = {
    serialize: value => value,
    parseValue: value => value,
    parseLiteral: ast => valueFromASTUntyped(ast),
  }
  const scalarString = {
    serialize: value => String(value),
    parseValue: value => {
      if (typeof value !== 'string') throw new GraphQLError('Expected a string')
      return value
    },
    parseLiteral: ast => {
      if (ast.kind !== Kind.STRING) throw new GraphQLError('Expected a string literal')
      return ast.value
    },
  }
  const scalarDateTime = {
    serialize: value => (value instanceof Date ? value.toISOString() : String(value)),
    parseValue: value => {
      if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) throw new GraphQLError('Expected an ISO-8601 DateTime string')
      return value
    },
    parseLiteral: ast => {
      if (ast.kind !== Kind.STRING || Number.isNaN(Date.parse(ast.value))) throw new GraphQLError('Expected an ISO-8601 DateTime literal')
      return ast.value
    },
  }

  return {
    JSON: scalarJSON,
    GraphIdentifier: scalarString,
    Cursor: scalarString,
    DateTime: scalarDateTime,

    Query: {
      node: async (_, { id }, ctx) => {
        const index = await ctx.getIndex()
        const node = index.nodes.find(candidate => candidate.id === id)
        return node ? toGraphNode(node) : null
      },
      nodes: async (_, { layer, kind }, ctx) => {
        const index = await ctx.getIndex()
        return index.nodes
          .filter(node => (!layer || node.layer === layer) && (!kind || node.kind === kind))
          .map(toGraphNode)
      },
      edge: async (_, { id }, ctx) => {
        const index = await ctx.getIndex()
        const edge = index.edges.find(candidate => candidate.id === id)
        return edge ? toGraphEdge(edge) : null
      },
      edges: async (_, { layer, kind }, ctx) => {
        const index = await ctx.getIndex()
        return index.edges
          .filter(edge => (!layer || edge.layer === layer) && (!kind || edge.kind === kind))
          .map(toGraphEdge)
      },
      snapshot: async (_, { id }, ctx) => {
        const index = await ctx.getIndex()
        const snapshot = currentSnapshot(ctx, index)
        return snapshot.id === id ? snapshot : null
      },
      validationReport: async (_, { id }, ctx) => {
        const report = latestCheckReport(ctx.gitInfo.gitDir)
        if (!report) return null
        return report.id === id || report.runId === id ? report : null
      },
      providers: async (_, { projectId, kind }, ctx) => {
        assertProject(ctx, projectId)
        return providerList(ctx).filter(provider => !kind || provider.kind === kind)
      },
      task: async (_, { id }, ctx) => {
        const task = ctx.store.getTask(taskIdFrom(id))
        return task || null
      },
      tasks: async (_, { projectId, state, parentTaskId, limit, after }, ctx) => {
        assertProject(ctx, projectId)
        let tasks = ctx.store.listTasks(1000)
        if (state) tasks = tasks.filter(task => task.state === state)
        if (parentTaskId) tasks = tasks.filter(task => task.parentTaskId === taskIdFrom(parentTaskId))
        tasks.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
        const max = Math.max(1, Math.min(100, Number(limit) || 50))
        if (after) tasks = tasks.filter(task => String(task.taskId) > String(after))
        return {
          items: tasks.slice(0, max),
          pageInfo: { hasNextPage: tasks.length > max, endCursor: tasks.length ? tasks[Math.min(max, tasks.length) - 1].taskId : null },
        }
      },
      taskResult: async (_, { taskId, snapshotId }, ctx) => {
        const task = taskMetaOrThrow(ctx, taskId)
        const index = await ctx.getIndex()
        if (snapshotId && currentSnapshot(ctx, index).id !== snapshotId) return null
        return taskResultFor(ctx, task, index)
      },
      context: async (_, { request }, ctx) => {
        const index = await ctx.getIndex()
        const changed = changedFilesFor(null, ctx.repoPath)
        const slice = computeGraphSlice(index, changed, Math.max(10, Math.min(60, Math.floor((Number(request.tokenBudget) || 4000) / 120))))
        const bundle = buildContextBundle(ctx, request, index, slice)
        bundle.codeState = await codeStateFor(ctx, index)
        return bundle
      },
      search: async (_, { input }, ctx) => {
        const index = await ctx.getIndex()
        const result = searchCodeGraph(index, { ...input, query: input.text ?? input.query })
        return {
          hits: result.hits.map(hit => ({
            id: hit.id,
            entityType: hit.entityType,
            name: hit.name,
            summary: hit.path ? `${hit.path}${hit.line ? `:${hit.line}` : ''}` : null,
            layer: hit.layer,
            kind: hit.kind,
            score: hit.score,
            anchor: null,
          })),
          pageInfo: { hasNextPage: false, endCursor: null },
        }
      },
      intentStore: async (_, { projectId }, ctx) => {
        assertProject(ctx, projectId)
        const status = ctx.store.status()
        const head = status.headOid ? await ctx.getCommit(status.headOid) : null
        return {
          projectId: ctx.projectId,
          providerId: 'intent-git-local',
          kind: 'INTENT_STORE',
          strategy: 'GIT_BRANCH',
          repository: makeRepository(ctx),
          branch: status.branch,
          ref: status.ref,
          rootPath: status.rootPath,
          formatVersion: status.formatVersion,
          headCommit: head,
          eventCount: status.eventCount,
          writable: true,
          health: status.health,
          capabilities: [
            { name: 'read', description: 'Read task metadata and events.', mutating: false, risk: 'READ_ONLY' },
            { name: 'append', description: 'Append immutable intent events.', mutating: true, risk: 'LOW' },
          ],
        }
      },
      gitIntentHead: async (_, { projectId, branch }, ctx) => {
        assertProject(ctx, projectId)
        if (branch && branch !== ctx.cfg.intentBranch) throw new GraphQLError(`Unknown intent branch "${branch}"`)
        const status = ctx.store.status()
        return {
          projectId: ctx.projectId,
          branch: status.branch,
          ref: status.ref,
          headCommit: status.headOid ? await ctx.getCommit(status.headOid) : null,
          formatVersion: status.formatVersion,
          eventCount: status.eventCount,
          writable: true,
          health: status.health,
        }
      },
      gitIntentJournal: async (_, { input }, ctx) => {
        assertProject(ctx, input.projectId)
        if (input.branch && input.branch !== ctx.cfg.intentBranch) throw new GraphQLError(`Unknown intent branch "${input.branch}"`)
        return gitIntentJournal(ctx, input)
      },
      codeState: async (_, { projectId, commitOid }, ctx) => {
        assertProject(ctx, projectId)
        const index = await ctx.getIndex()
        return codeStateFor(ctx, index)
      },
      extractionRuns: async (_, { projectId }, ctx) => {
        assertProject(ctx, projectId)
        const index = await ctx.getIndex()
        return [await extractionRunFor(ctx, index)]
      },
      checkDefinitions: async (_, { projectId }, ctx) => {
        assertProject(ctx, projectId)
        return checkCatalog(ctx.cfg.requiredChecks).map(definition => definitionFor(ctx, definition.id))
      },
      checkPolicies: async (_, { projectId }, ctx) => {
        assertProject(ctx, projectId)
        return [policyFor(ctx)]
      },
      checkRuns: async (_, { projectId, taskId, snapshotId }, ctx) => {
        assertProject(ctx, projectId)
        const index = await ctx.getIndex()
        const report = latestCheckReport(ctx.gitInfo.gitDir)
        let runs = checkRunsFromReport(ctx, index, report)
        if (taskId) runs = runs.map(run => ({ ...run, task: ctx.store.getTask(taskIdFrom(taskId)) }))
        if (snapshotId) runs = runs.filter(run => run.snapshot.id === snapshotId)
        return runs
      },
      testSuites: async () => [],
      executionEngines: async () => [],
      testRuns: async () => [],
      logs: async () => {
        throw new GraphQLError('No observability provider is configured', { extensions: { code: 'PROVIDER_UNAVAILABLE' } })
      },
      traces: async () => {
        throw new GraphQLError('No observability provider is configured', { extensions: { code: 'PROVIDER_UNAVAILABLE' } })
      },
      trace: async () => {
        throw new GraphQLError('No observability provider is configured', { extensions: { code: 'PROVIDER_UNAVAILABLE' } })
      },
      metrics: async () => {
        throw new GraphQLError('No observability provider is configured', { extensions: { code: 'PROVIDER_UNAVAILABLE' } })
      },
      infrastructureEnvironments: async () => {
        throw new GraphQLError('No infrastructure provider is configured', { extensions: { code: 'PROVIDER_UNAVAILABLE' } })
      },
      infrastructureResources: async () => {
        throw new GraphQLError('No infrastructure provider is configured', { extensions: { code: 'PROVIDER_UNAVAILABLE' } })
      },
      deployments: async () => {
        throw new GraphQLError('No infrastructure provider is configured', { extensions: { code: 'PROVIDER_UNAVAILABLE' } })
      },
      infrastructureOperations: async () => {
        throw new GraphQLError('No infrastructure provider is configured', { extensions: { code: 'PROVIDER_UNAVAILABLE' } })
      },
      schemaExtensions: async () => [],
    },

    Mutation: {
      createTask: async (_, { input }, ctx) => {
        assertProject(ctx, input.projectId)
        const created = await ctx.store.createTask({
          taskId: input.id ? taskIdFrom(input.id) : undefined,
          title: input.title,
          description: input.description,
          parentTaskId: input.parentTaskId ? taskIdFrom(input.parentTaskId) : undefined,
          state: input.state,
          externalRef: input.externalRef,
        })
        return created.meta
      },
      setTaskState: async (_, { taskId, state }, ctx) => {
        const updated = await ctx.store.updateTaskMeta(taskIdFrom(taskId), meta => { meta.state = state })
        return updated.meta
      },
      addTaskRelation: async (_, { input }, ctx) => {
        const fromTaskId = taskIdFrom(input.fromTaskId)
        const toTaskId = taskIdFrom(input.toTaskId)
        const updated = await ctx.store.updateTaskMeta(fromTaskId, meta => {
          meta.relations = Array.isArray(meta.relations) ? meta.relations : []
          meta.relations.push({ toTaskId, kind: input.kind, source: input.source })
        })
        return {
          id: `relation:${fromTaskId}:${input.kind}:${toTaskId}`,
          from: updated.meta,
          to: ctx.store.getTask(toTaskId),
          kind: input.kind,
          provenance: 'ASSERTED',
          source: externalRef(input.source),
        }
      },
      linkTaskExternal: async (_, { taskId, ref }, ctx) => {
        const updated = await ctx.store.updateTaskMeta(taskIdFrom(taskId), meta => {
          meta.externalRefs = Array.isArray(meta.externalRefs) ? meta.externalRefs : []
          meta.externalRefs.push(ref)
        })
        return updated.meta
      },
      linkTaskCommit: async (_, { input }, ctx) => {
        const taskId = taskIdFrom(input.taskId)
        const commitOid = input.commitOid || ctx.gitInfo.head
        if (!commitOid) throw new GraphQLError('No commit oid available')
        await ctx.store.recordEvent({
          taskId,
          kind: 'COMMIT_LINK',
          content: `Linked commit ${commitOid}${input.role ? ` (${input.role})` : ''}`,
          actorKind: 'AGENT',
          commitOid,
        })
        return ctx.store.getTask(taskId)
      },
      recordIntentEvent: async (_, { input }, ctx) => {
        const recorded = await recordEventFromInput(ctx, input)
        return eventToGraphql(recorded.event)
      },
      appendGitIntentEvent: async (_, { input }, ctx) => {
        assertProject(ctx, input.projectId)
        if (input.branch && input.branch !== ctx.cfg.intentBranch) throw new GraphQLError(`Unknown intent branch "${input.branch}"`)
        const currentHead = ctx.store.getHead()
        if (input.expectedHeadOid && input.expectedHeadOid !== currentHead) {
          return {
            status: 'CONFLICT',
            event: null,
            entry: null,
            projectId: ctx.projectId,
            branch: ctx.cfg.intentBranch,
            ref: ctx.store.ref,
            commit: null,
            currentHead: await ctx.getCommit(currentHead),
            retryable: true,
            message: 'expectedHeadOid does not match the current journal head',
          }
        }
        const recorded = await recordEventFromInput(ctx, {
          ...input.event,
          idempotencyKey: input.idempotencyKey || input.event.idempotencyKey,
        })
        const commit = await ctx.getCommit(recorded.commit)
        return {
          status: recorded.replay ? 'IDEMPOTENT_REPLAY' : 'APPLIED',
          event: eventToGraphql(recorded.event),
          entry: recorded.entry ? {
            id: recorded.event.id,
            event: eventToGraphql(recorded.event),
            commit,
            path: recorded.entry.path || '',
            blobOid: '',
            sequence: recorded.entry.sequence || 0,
            contentHash: recorded.event.contentHash || '',
            previousEntryId: null,
          } : null,
          projectId: ctx.projectId,
          branch: ctx.cfg.intentBranch,
          ref: ctx.store.ref,
          commit,
          currentHead: commit,
          retryable: false,
          message: recorded.replay ? 'event already existed; replay returned' : 'event appended',
        }
      },
      syncGitIntentJournal: async (_, { input }, ctx) => {
        assertProject(ctx, input.projectId)
        const head = ctx.store.getHead()
        return {
          projectId: ctx.projectId,
          branch: ctx.cfg.intentBranch,
          ref: ctx.store.ref,
          direction: input.direction || 'BIDIRECTIONAL',
          localHead: head ? await ctx.getCommit(head) : null,
          remoteHead: null,
          status: 'FAILED',
          appended: 0,
          errors: ['Remote Git journal synchronization is not configured in this MVP.'],
        }
      },
      requestExtraction: async (_, { projectId }, ctx) => {
        assertProject(ctx, projectId)
        const index = await ctx.getIndex(true)
        return extractionRunFor(ctx, index)
      },
      runCheck: async (_, { input }, ctx) => {
        assertProject(ctx, input.projectId)
        const definition = definitionFor(ctx, input.checkId)
        if (!definition) throw new GraphQLError(`Unknown check "${input.checkId}"`, { extensions: { code: 'CHECK_NOT_FOUND' } })
        const index = await ctx.getIndex()
        const report = runChecks(ctx.repoPath, ctx.gitInfo.gitDir, index, {
          checkIds: [input.checkId],
          requiredChecks: ctx.cfg.requiredChecks,
        })
        const summary = report.checks.find(check => check.checkId === input.checkId)
        return checkRunFor(ctx, index, definition, summary, report)
      },
      runTests: async () => {
        throw new GraphQLError('No test execution provider is configured', { extensions: { code: 'PROVIDER_UNAVAILABLE' } })
      },
      requestInfraOperation: async () => {
        throw new GraphQLError('No infrastructure provider is configured', { extensions: { code: 'PROVIDER_UNAVAILABLE' } })
      },
    },

    Task: {
      parent: async (task, _, ctx) => task.parentTaskId ? ctx.store.getTask(taskIdFrom(task.parentTaskId)) : null,
      children: async (task, _, ctx) => ctx.store.listTasks(1000).filter(child => child.parentTaskId === task.taskId),
      relations: async (task, { kind }, ctx) => {
        const relations = Array.isArray(task.relations) ? task.relations : []
        return relations
          .filter(relation => !kind || relation.kind === kind)
          .map(relation => {
            const target = ctx.store.getTask(taskIdFrom(relation.toTaskId))
            return target ? {
              id: `relation:${task.taskId}:${relation.kind}:${relation.toTaskId}`,
              from: task,
              to: target,
              kind: relation.kind,
              provenance: 'ASSERTED',
              source: externalRef(relation.source),
            } : null
          })
          .filter(Boolean)
      },
      intentEvents: async (task, { kinds, limit, after }, ctx) => {
        let events = ctx.store.listEvents(task.taskId)
        if (kinds && kinds.length) events = events.filter(event => kinds.includes(event.kind))
        if (after) events = events.filter(event => Number(event.sequence) > Number(after))
        const max = Math.max(1, Math.min(200, Number(limit) || 50))
        return {
          items: events.slice(0, max).map(eventToGraphql),
          pageInfo: {
            hasNextPage: events.length > max,
            endCursor: events.length ? String(events[Math.min(max, events.length) - 1].sequence) : null,
          },
        }
      },
      revisions: async (task, _, ctx) => [toTaskRevision(ctx, task, ctx.store.listEvents(task.taskId))],
      results: async (task, _, ctx) => {
        const index = await ctx.getIndex()
        const result = await taskResultFor(ctx, task, index)
        return result ? [result] : []
      },
      commits: async (task, _, ctx) => {
        const events = ctx.store.listEvents(task.taskId).filter(event => event.kind === 'COMMIT_LINK' && event.commitOid)
        const seen = new Set()
        const commits = []
        for (const event of events) {
          if (seen.has(event.commitOid)) continue
          seen.add(event.commitOid)
          const commit = await ctx.getCommit(event.commitOid)
          if (commit) commits.push(commit)
        }
        return commits
      },
      changeSets: async () => [],
      snapshots: async (task, _, ctx) => {
        const index = await ctx.getIndex()
        return [currentSnapshot(ctx, index)]
      },
      latestSnapshot: async (task, _, ctx) => {
        const index = await ctx.getIndex()
        return currentSnapshot(ctx, index)
      },
      branches: async () => [],
      externalRefs: async (task) => (task.externalRefs || []).map(externalRef),
      stateSource: async () => 'git-intent-store',
    },

    TaskRevision: {
      task: (revision) => revision.task,
      events: (revision) => revision.events || [],
      headCommit: async (revision, _, ctx) => revision.headCommit?._commitOid ? ctx.getCommit(revision.headCommit._commitOid) : null,
    },

    IntentEvent: {
      task: async (event, _, ctx) => ctx.store.getTask(taskIdFrom(event.taskId)),
      revision: async () => null,
      contentRef: async () => null,
      commit: async (event, _, ctx) => event.commitOid ? ctx.getCommit(event.commitOid) : null,
      supersedes: async (event, _, ctx) => {
        if (!event.supersedesEventId) return null
        const events = ctx.store.listEvents(event.taskId)
        return events.find(candidate => candidate.eventId === event.supersedesEventId || candidate.id === event.supersedesEventId) || null
      },
    },

    IntentEventPage: {
      items: page => page.items || [],
      pageInfo: page => page.pageInfo || { hasNextPage: false, endCursor: null },
    },

    TaskPage: {
      items: page => page.items || [],
      pageInfo: page => page.pageInfo || { hasNextPage: false, endCursor: null },
    },

    GitRepository: {
      head: async (repository, _, ctx) => repository.headOid ? ctx.getCommit(repository.headOid) : null,
    },

    GitCommit: {
      repository: commit => commit._repository,
      parents: async (commit, _, ctx) => {
        const parents = []
        for (const oid of commit.parentsOids || []) {
          const parent = await ctx.getCommit(oid)
          if (parent) parents.push(parent)
        }
        return parents
      },
      changes: async () => [],
      taskLinks: async (commit, _, ctx) => {
        const tasks = ctx.store.listTasks(500)
        const linked = []
        for (const task of tasks) {
          const events = ctx.store.listEvents(task.taskId)
          if (events.some(event => event.commitOid === commit.oid)) linked.push(task)
        }
        return linked
      },
    },

    GraphNode: {
      anchors: node => node.anchors || [],
      properties: node => node.properties ?? null,
      createdAt: node => node.createdAt ?? null,
      updatedAt: node => node.updatedAt ?? null,
    },

    GraphEdge: {
      from: async (edge, _, ctx) => ctx.nodeById(edge.from),
      to: async (edge, _, ctx) => ctx.nodeById(edge.to),
    },

    GraphSnapshot: {
      nodes: async (snapshot, _, ctx) => {
        const index = snapshot._index || await ctx.getIndex()
        return index.nodes.map(toGraphNode)
      },
      edges: async (snapshot, _, ctx) => {
        const index = snapshot._index || await ctx.getIndex()
        return index.edges.map(toGraphEdge)
      },
    },

    CodeState: {
      freshness: state => state.freshness || 'FRESH',
    },

    ExtractionRun: {
      commit: async (run, _, ctx) => run.commit || (run.revision && run.revision !== 'WORKTREE' ? ctx.getCommit(run.revision) : null),
    },

    TaskResult: {
      snapshot: (result, _, ctx) => result.snapshot || null,
      checkRuns: result => result.checkRuns || [],
      testRuns: result => result.testRuns || [],
      deployments: result => result.deployments || [],
    },

    CheckDefinition: {
      parametersSchema: definition => definition.parametersSchema ?? null,
    },

    CheckRun: {
      report: run => run.report || null,
    },

    ValidationReport: {
      issues: report => report.issues || [],
    },

    ValidationIssue: {
      nodeIds: issue => issue.nodeIds || [],
      edgeIds: issue => issue.edgeIds || [],
      anchors: issue => issue.anchors || [],
      evidence: issue => issue.evidence ?? null,
      suggestedAction: issue => issue.suggestedAction ?? null,
    },

    SourceAnchor: {
      kind: anchor => anchor.kind || 'FILE',
      language: anchor => anchor.language ?? null,
      symbol: anchor => anchor.symbol ?? null,
      localId: anchor => anchor.localId ?? null,
      syntaxFingerprint: anchor => anchor.syntaxFingerprint ?? null,
    },
  }
}
