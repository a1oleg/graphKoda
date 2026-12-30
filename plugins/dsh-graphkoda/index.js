import fs from 'node:fs'
import path from 'node:path'
import { GitIntentStore } from './lib/git-intent-store.js'
import {
  getCodeGraph,
  searchCodeGraph,
  computeGraphSlice,
  changedFilesFor,
  gitRepositoryInfo,
} from './lib/code-graph.js'
import { runChecks, checkCatalog, latestCheckReport } from './lib/checks.js'
import { createGraphqlClient, taskIdFromGraphqlId } from './lib/graphql-client.js'

export const inject = ['tools']

const DEFAULT_CONFIG = {
  intentBranch: 'graphkoda/intent',
  intentRoot: '.graphkoda/intent',
  projectId: null,
  requiredChecks: ['markers.parse', 'graph.integrity'],
  authorName: 'GraphKoda Agent',
  authorEmail: 'graphkoda@local',
  endpoint: '',
  apiToken: '',
}

function findRepositoryRoot(startPath) {
  let current = path.resolve(startPath)
  for (let depth = 0; depth < 10; depth += 1) {
    if (fs.existsSync(path.join(current, '.git'))) return current
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return path.resolve(startPath)
}

function resolveRepositoryPath(ctx, config, exec) {
  const workingDirectory = ctx.get('workingDirectory')
  const session = exec && exec.agent && exec.agent.session
  if (session && workingDirectory) {
    try {
      const directory = workingDirectory.get(session)
      if (directory) return findRepositoryRoot(directory)
    } catch {
      // Fall through to configured/default path.
    }
  }
  if (config.repoPath) return findRepositoryRoot(config.repoPath)
  return findRepositoryRoot(process.cwd())
}

function sessionIdOf(exec) {
  return (exec && exec.agent && exec.agent.session && exec.agent.session.id)
    || (exec && exec.agent && exec.agent.id)
    || null
}

function checkAbort(exec) {
  if (exec && exec.signal && exec.signal.aborted) throw new Error('tool call aborted')
}

function truncate(value, max) {
  const text = String(value || '')
  return text.length <= max ? text : text.slice(0, max) + '…'
}

function textTool(name, description, properties, required, execute) {
  return {
    name,
    description,
    parameters: {
      type: 'object',
      properties,
      ...(required.length ? { required } : {}),
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    },
    async execute(args, exec) {
      checkAbort(exec)
      return execute(args || {}, exec)
    },
  }
}

function summarizeNode(node) {
  return {
    id: node.id,
    kind: node.kind,
    layer: node.layer,
    name: node.name,
    path: node.path || node.sourcePath,
    line: node.line || node.sourceLine,
    provenance: node.provenance,
  }
}

function summarizeEvent(event) {
  return {
    id: event.id,
    eventId: event.eventId,
    taskId: event.taskId,
    kind: event.kind,
    actor: event.actor,
    content: truncate(event.content, 1500),
    occurredAt: event.occurredAt,
    commitOid: event.commitOid,
    sequence: event.sequence,
  }
}

function summarizeReport(report) {
  if (!report) return null
  return {
    runId: report.runId,
    outcome: report.outcome,
    head: report.head,
    completedAt: report.completedAt,
    requiredChecks: report.requiredChecks,
    checks: report.checks,
    issueCount: report.issues.length,
    issues: report.issues.slice(0, 12),
  }
}

function makeStore(repoPath, config) {
  return new GitIntentStore({
    repoPath,
    branch: config.intentBranch,
    rootPath: config.intentRoot,
    projectId: config.projectId || path.basename(repoPath),
    authorName: config.authorName,
    authorEmail: config.authorEmail,
  })
}

function repoSummary(repoPath, gitInfo) {
  return {
    root: repoPath,
    branch: gitInfo.branch,
    head: gitInfo.head,
    dirty: gitInfo.status.split('\n').filter(Boolean).length > 0,
  }
}

export function apply(ctx, rawConfig = {}) {
  const config = { ...DEFAULT_CONFIG, ...(rawConfig || {}) }
  const graphql = createGraphqlClient(config)
  const sessionTasks = new Map()

  const tools = []

  tools.push(textTool(
    'gkd_context',
    'Read bounded graph-first project context: current task intent history, code-graph state and slice around changed files, and latest check evidence. Call this before planning or editing; pass taskId when known. Set refresh=true if code changed since the last index.',
    {
      taskId: { type: 'string', description: 'Task id to load intent context for; defaults to the session task if one was created.' },
      tokenBudget: { type: 'integer', description: 'Soft context budget in tokens, default 4000.' },
      refresh: { type: 'boolean', description: 'Force code-graph re-index before returning context.' },
    },
    [],
    async (args, exec) => {
      const repoPath = resolveRepositoryPath(ctx, config, exec)
      const projectId = config.projectId || path.basename(repoPath)
      if (graphql) {
        const sessionId = sessionIdOf(exec)
        const taskId = args.taskId || (sessionId ? sessionTasks.get(sessionId) : null) || null
        if (args.refresh) {
          await graphql(
            'mutation GkdExtract($projectId: ID!) { requestExtraction(projectId: $projectId) { id status } }',
            { projectId },
          )
        }
        const request = {
          projectId,
          tokenBudget: Math.max(500, Math.min(16000, Number(args.tokenBudget) || 4000)),
          include: ['TASK', 'INTENT', 'GRAPH', 'CHECKS', 'PROVIDERS'],
        }
        if (taskId) request.taskId = taskId
        const data = await graphql(`
          query GkdContext($request: ContextRequestInput!) {
            context(request: $request) {
              id projectId generatedAt
              taskContext {
                task { id title description state createdAt updatedAt }
                activeRevision { id number summary state createdAt }
                recentEvents { id kind content occurredAt recordedAt actor { id kind displayName } commit { oid } provenance }
                constraints { id kind content occurredAt }
                openQuestions { id kind content occurredAt }
              }
              graph {
                rootIds truncated
                nodes { id kind layer name properties provenance status schemaVersion }
                edges { id kind layer from { id } to { id } properties provenance status schemaVersion }
              }
              codeState { id freshness workingTree generatedAt snapshot { id revision } extraction { id status errors } }
              checks { id required status check { id ruleId version name } report { id outcome issues { ruleId severity message evidence } } }
              providers { id kind name health }
              budget { limitTokens usedTokens truncated omittedCount }
            }
          }
        `, { request })
        return JSON.stringify({ source: 'graphql', ...data.context }, null, 2)
      }
      const gitInfo = gitRepositoryInfo(repoPath)
      const { index } = getCodeGraph(repoPath, { force: Boolean(args.refresh) })
      const store = makeStore(repoPath, config)
      const storeStatus = store.status()
      const sessionId = sessionIdOf(exec)
      const taskId = args.taskId || (sessionId ? sessionTasks.get(sessionId) : null) || null
      const task = taskId ? store.getTask(taskId) : null
      const budget = Math.max(500, Math.min(16000, Number(args.tokenBudget) || 4000))
      const maxNodes = Math.max(10, Math.min(60, Math.floor(budget / 120)))
      const changed = changedFilesFor(null, repoPath)
      const slice = computeGraphSlice(index, changed, maxNodes)
      const report = latestCheckReport(gitInfo.gitDir)
      const events = taskId
        ? store.listEvents(taskId).slice(-12).map(summarizeEvent)
        : store.listRecentEvents(8).map(summarizeEvent)
      const payload = {
        projectId: config.projectId || path.basename(repoPath),
        repository: repoSummary(repoPath, gitInfo),
        graph: {
          freshness: index.freshness,
          cached: index.cached,
          files: index.fileCount,
          nodes: index.nodes.length,
          edges: index.edges.length,
          markers: index.markerCount,
          parseErrors: index.parseErrors.length,
          invalidMarkers: index.invalidMarkers.length,
          truncated: index.truncated,
          generatedAt: index.generatedAt,
        },
        intentStore: storeStatus,
        task: task ? { ...task, events } : null,
        recentIntentEvents: task ? undefined : events,
        codeGraphSlice: {
          changedFiles: changed.slice(0, 40),
          nodes: slice.nodes.map(summarizeNode),
          edges: slice.edges.slice(0, maxNodes * 2),
          truncated: slice.truncated || changed.length > 40,
        },
        latestChecks: summarizeReport(report),
        contract: {
          schema: path.join(repoPath, 'graphkoda.schema.graphql'),
          instructions: path.join(repoPath, 'AGENT_INSTRUCTIONS.md'),
        },
        budget: {
          requestedTokens: budget,
          nodesReturned: slice.nodes.length,
          truncated: slice.truncated || changed.length > 40,
        },
      }
      return JSON.stringify(payload, null, 2)
    },
  ))

  tools.push(textTool(
    'gkd_search',
    'Search the indexed code graph (files, extracted symbols and @graphkoda semantic nodes) by id, name, path, kind or properties. Returns compact hits with ids for later context/drill-down; it is not a raw full-text file grep.',
    {
      query: { type: 'string', description: 'Case-insensitive text to find in ids, names, paths, kinds or marker properties.' },
      layers: { type: 'array', items: { type: 'string' }, description: 'Optional layer filter, e.g. syntax or architecture.' },
      kinds: { type: 'array', items: { type: 'string' }, description: 'Optional kind filter, e.g. file, function, type, process.' },
      limit: { type: 'integer', description: 'Maximum hits (1-100), default 20.' },
    },
    ['query'],
    async (args, exec) => {
      const repoPath = resolveRepositoryPath(ctx, config, exec)
      const projectId = config.projectId || path.basename(repoPath)
      if (graphql) {
        const data = await graphql(`
          query GkdSearch($input: SearchInput!) {
            search(input: $input) {
              hits { id entityType name summary layer kind score }
              pageInfo { hasNextPage endCursor }
            }
          }
        `, {
          input: {
            projectId,
            text: args.query,
            layers: args.layers,
            kinds: args.kinds,
            limit: args.limit,
          },
        })
        return JSON.stringify({ source: 'graphql', projectId, ...data.search }, null, 2)
      }
      const { index } = getCodeGraph(repoPath, { force: Boolean(args.refresh) })
      return JSON.stringify({
        repository: repoPath,
        freshness: index.freshness,
        ...searchCodeGraph(index, args),
      }, null, 2)
    },
  ))

  tools.push(textTool(
    'gkd_task',
    'Create and maintain durable project intent in the Git intent journal. Actions: create (title, description, parentTaskId), record (kind, content; auto-creates/attaches a task for this session if missing), show (taskId or session task), list, link_commit (commitOid defaults to HEAD, role optional), set_state (state), relate (toTaskId, relationKind). Use record for user prompts, plans, decisions, constraints and meaningful agent comments. The journal is append-only; never rewrite recorded events.',
    {
      action: { type: 'string', enum: ['create', 'record', 'show', 'list', 'link_commit', 'set_state', 'relate'], description: 'Operation to perform.' },
      taskId: { type: 'string', description: 'Task id; defaults to the task attached to this session.' },
      title: { type: 'string', description: 'Task title for create.' },
      description: { type: 'string', description: 'Task description for create.' },
      parentTaskId: { type: 'string', description: 'Parent task id for create.' },
      kind: {
        type: 'string',
        enum: ['USER_PROMPT', 'AGENT_COMMENT', 'PLAN', 'DECISION', 'QUESTION', 'ANSWER', 'CONSTRAINT', 'REQUIREMENT', 'COMMIT_LINK', 'EXTERNAL_NOTE'],
        description: 'Intent event kind for record.',
      },
      content: { type: 'string', description: 'Intent event content for record, or note for link_commit.' },
      actorKind: { type: 'string', enum: ['HUMAN', 'AGENT', 'SYSTEM'], description: 'Actor kind for record, default AGENT.' },
      commitOid: { type: 'string', description: 'Git commit oid for link_commit or record; defaults to HEAD for link_commit.' },
      role: { type: 'string', description: 'Role of the linked commit, e.g. IMPLEMENTS or VERIFIES.' },
      state: { type: 'string', enum: ['OPEN', 'IN_PROGRESS', 'BLOCKED', 'IN_REVIEW', 'DONE', 'CANCELLED'], description: 'Task state for set_state.' },
      toTaskId: { type: 'string', description: 'Target task id for relate.' },
      relationKind: { type: 'string', description: 'Relation kind for relate, e.g. DEPENDS_ON or RELATES_TO.' },
      idempotencyKey: { type: 'string', description: 'Optional idempotency key for record; same key returns the existing event.' },
    },
    ['action'],
    async (args, exec) => {
      const repoPath = resolveRepositoryPath(ctx, config, exec)
      const store = makeStore(repoPath, config)
      const sessionId = sessionIdOf(exec)
      const attachedTaskId = sessionId ? sessionTasks.get(sessionId) : null
      const taskId = args.taskId || attachedTaskId || null
      const sessionRef = sessionId ? { providerId: 'dsh', entityType: 'session', externalId: sessionId } : undefined

      if (graphql) {
        const projectId = config.projectId || path.basename(repoPath)
        if (args.action === 'list') {
          const data = await graphql(`
            query GkdTaskList($projectId: ID!) {
              tasks(projectId: $projectId, limit: 100) {
                items { id title description state createdAt updatedAt parent { id } }
                pageInfo { hasNextPage }
              }
              intentStore(projectId: $projectId) { branch headCommit { oid } eventCount health }
            }
          `, { projectId })
          return JSON.stringify({ source: 'graphql', ...data }, null, 2)
        }
        if (args.action === 'show') {
          if (!taskId) return JSON.stringify({ error: 'no taskId and no task attached to this session' }, null, 2)
          const data = await graphql(`
            query GkdTaskShow($taskId: ID!) {
              task(id: $taskId) {
                id title description state createdAt updatedAt
                parent { id }
                children { id }
                externalRefs { id providerId entityType externalId uri }
                intentEvents(limit: 200) {
                  items { id kind content occurredAt recordedAt actor { id kind displayName } commit { oid } provenance }
                  pageInfo { hasNextPage }
                }
              }
            }
          `, { taskId })
          if (!data.task) return JSON.stringify({ error: `task ${taskId} not found` }, null, 2)
          return JSON.stringify({ source: 'graphql', task: data.task, events: data.task.intentEvents }, null, 2)
        }
        if (args.action === 'create') {
          const data = await graphql(`
            mutation GkdCreateTask($input: CreateTaskInput!) {
              createTask(input: $input) { id title description state createdAt updatedAt }
            }
          `, {
            input: {
              projectId,
              ...(args.taskId ? { id: args.taskId } : {}),
              title: args.title || truncate(args.description || 'Untitled task', 120),
              description: args.description,
              parentTaskId: args.parentTaskId,
            },
          })
          const createdTaskId = taskIdFromGraphqlId(data.createTask.id)
          if (sessionId) sessionTasks.set(sessionId, createdTaskId)
          return JSON.stringify({ source: 'graphql', taskId: createdTaskId, task: data.createTask }, null, 2)
        }
        if (args.action === 'record') {
          if (!args.content) return JSON.stringify({ error: 'record requires content' }, null, 2)
          let effectiveTaskId = taskId
          if (!effectiveTaskId) {
            const created = await graphql(`
              mutation GkdCreateTaskForRecord($input: CreateTaskInput!) { createTask(input: $input) { id title } }
            `, { input: { projectId, title: truncate(args.content, 120) } })
            effectiveTaskId = taskIdFromGraphqlId(created.createTask.id)
            if (sessionId) sessionTasks.set(sessionId, effectiveTaskId)
          }
          const input = {
            taskId: effectiveTaskId,
            kind: args.kind || 'AGENT_COMMENT',
            content: args.content,
            actor: {
              kind: args.actorKind || 'AGENT',
              displayName: args.actorKind === 'HUMAN' ? 'User' : 'Agent',
            },
          }
          if (args.commitOid) input.commitOid = args.commitOid
          if (sessionRef) input.sessionRef = sessionRef
          const data = await graphql(`
            mutation GkdRecordIntent($input: RecordIntentEventInput!) {
              recordIntentEvent(input: $input) {
                id kind content occurredAt recordedAt
                actor { id kind displayName }
                task { id title }
                commit { oid }
                provenance
              }
            }
          `, { input })
          return JSON.stringify({ source: 'graphql', taskId: effectiveTaskId, event: data.recordIntentEvent }, null, 2)
        }
        if (args.action === 'link_commit') {
          if (!taskId) return JSON.stringify({ error: 'link_commit requires a taskId or an attached session task' }, null, 2)
          const input = {
            taskId,
            ...(args.commitOid ? { commitOid: args.commitOid } : {}),
            ...(args.role ? { role: args.role } : {}),
          }
          const data = await graphql(`
            mutation GkdLinkCommit($input: LinkTaskCommitInput!) { linkTaskCommit(input: $input) { id title state } }
          `, { input })
          return JSON.stringify({ source: 'graphql', taskId, task: data.linkTaskCommit }, null, 2)
        }
        if (args.action === 'set_state') {
          if (!taskId || !args.state) return JSON.stringify({ error: 'set_state requires taskId and state' }, null, 2)
          const data = await graphql(`
            mutation GkdSetState($taskId: ID!, $state: TaskState!) { setTaskState(taskId: $taskId, state: $state) { id title state } }
          `, { taskId, state: args.state })
          return JSON.stringify({ source: 'graphql', taskId, task: data.setTaskState }, null, 2)
        }
        if (args.action === 'relate') {
          if (!taskId || !args.toTaskId || !args.relationKind) return JSON.stringify({ error: 'relate requires taskId, toTaskId and relationKind' }, null, 2)
          const data = await graphql(`
            mutation GkdRelate($input: AddTaskRelationInput!) {
              addTaskRelation(input: $input) { id kind from { id } to { id } }
            }
          `, { input: { fromTaskId: taskId, toTaskId: args.toTaskId, kind: args.relationKind } })
          return JSON.stringify({ source: 'graphql', taskId, relation: data.addTaskRelation }, null, 2)
        }
        return JSON.stringify({ error: `unknown action ${args.action}` }, null, 2)
      }

      if (args.action === 'list') {
        return JSON.stringify({ store: store.status(), tasks: store.listTasks(Math.min(100, Number(args.limit) || 50)) }, null, 2)
      }
      if (args.action === 'show') {
        if (!taskId) return JSON.stringify({ error: 'no taskId and no task attached to this session' }, null, 2)
        const task = store.getTask(taskId)
        if (!task) return JSON.stringify({ error: `task ${taskId} not found` }, null, 2)
        return JSON.stringify({ store: store.status(), task, events: store.listEvents(taskId) }, null, 2)
      }
      if (args.action === 'create') {
        const created = await store.createTask({
          taskId: args.taskId,
          title: args.title || truncate(args.description || 'Untitled task', 120),
          description: args.description,
          parentTaskId: args.parentTaskId,
        })
        if (sessionId) sessionTasks.set(sessionId, created.meta.taskId)
        return JSON.stringify({ ...created, store: store.status() }, null, 2)
      }
      if (args.action === 'record') {
        if (!args.content) return JSON.stringify({ error: 'record requires content' }, null, 2)
        let effectiveTaskId = taskId
        if (!effectiveTaskId) {
          const created = await store.createTask({ title: truncate(args.content, 120) })
          effectiveTaskId = created.meta.taskId
          if (sessionId) sessionTasks.set(sessionId, effectiveTaskId)
        }
        const recorded = await store.recordEvent({
          taskId: effectiveTaskId,
          kind: args.kind || 'AGENT_COMMENT',
          content: args.content,
          actorKind: args.actorKind || 'AGENT',
          commitOid: args.commitOid,
          idempotencyKey: args.idempotencyKey,
          sessionRef,
        })
        return JSON.stringify({ taskId: effectiveTaskId, ...recorded, store: store.status() }, null, 2)
      }
      if (args.action === 'link_commit') {
        if (!taskId) return JSON.stringify({ error: 'link_commit requires a taskId or an attached session task' }, null, 2)
        const gitInfo = gitRepositoryInfo(repoPath)
        const commitOid = args.commitOid || gitInfo.head
        if (!commitOid) return JSON.stringify({ error: 'no commit oid available' }, null, 2)
        const content = `Linked commit ${commitOid}${args.role ? ` (${args.role})` : ''}${args.content ? `: ${args.content}` : ''}`
        const recorded = await store.recordEvent({
          taskId,
          kind: 'COMMIT_LINK',
          content,
          actorKind: 'AGENT',
          commitOid,
          idempotencyKey: args.idempotencyKey,
          sessionRef,
        })
        return JSON.stringify({ taskId, ...recorded, store: store.status() }, null, 2)
      }
      if (args.action === 'set_state') {
        if (!taskId || !args.state) return JSON.stringify({ error: 'set_state requires taskId and state' }, null, 2)
        const updated = await store.updateTaskMeta(taskId, meta => { meta.state = args.state })
        return JSON.stringify({ ...updated, store: store.status() }, null, 2)
      }
      if (args.action === 'relate') {
        if (!taskId || !args.toTaskId || !args.relationKind) return JSON.stringify({ error: 'relate requires taskId, toTaskId and relationKind' }, null, 2)
        const updated = await store.updateTaskMeta(taskId, meta => {
          meta.relations = Array.isArray(meta.relations) ? meta.relations : []
          meta.relations.push({ toTaskId: args.toTaskId, kind: args.relationKind })
        })
        return JSON.stringify({ ...updated, store: store.status() }, null, 2)
      }
      return JSON.stringify({ error: `unknown action ${args.action}` }, null, 2)
    },
  ))

  tools.push(textTool(
    'gkd_sync',
    'Rebuild or inspect the code-graph index for the session repository (files, extracted symbols, @graphkoda markers, edges and parse/anchor errors). Use after code changes or when gkd_context reports stale data.',
    {
      force: { type: 'boolean', description: 'Force a full re-index even when the cache fingerprint matches.' },
    },
    [],
    async (args, exec) => {
      const repoPath = resolveRepositoryPath(ctx, config, exec)
      const projectId = config.projectId || path.basename(repoPath)
      if (graphql) {
        const extraction = await graphql(
          'mutation GkdExtract($projectId: ID!) { requestExtraction(projectId: $projectId) { id status revision errors startedAt completedAt snapshot { id revision } } }',
          { projectId },
        )
        const state = await graphql(`
          query GkdCodeState($projectId: ID!) {
            codeState(projectId: $projectId) { id freshness workingTree generatedAt snapshot { id revision } extraction { id status errors } }
          }
        `, { projectId })
        return JSON.stringify({ source: 'graphql', projectId, extraction: extraction.requestExtraction, codeState: state.codeState }, null, 2)
      }
      const gitInfo = gitRepositoryInfo(repoPath)
      const { index } = getCodeGraph(repoPath, { force: args.force !== false })
      const store = makeStore(repoPath, config)
      return JSON.stringify({
        repository: repoSummary(repoPath, gitInfo),
        graph: {
          freshness: index.freshness,
          cached: index.cached,
          files: index.fileCount,
          nodes: index.nodes.length,
          edges: index.edges.length,
          markers: index.markerCount,
          parseErrors: index.parseErrors.slice(0, 20),
          invalidMarkers: index.invalidMarkers.slice(0, 20),
          duplicateNodeIds: index.duplicateNodeIds.slice(0, 20),
          duplicateEdgeIds: index.duplicateEdgeIds.slice(0, 20),
          unresolvedAnchors: index.unresolvedAnchors.slice(0, 20),
          truncated: index.truncated,
          durationMs: index.durationMs,
        },
        intentStore: store.status(),
      }, null, 2)
    },
  ))

  tools.push(textTool(
    'gkd_checks',
    'List or run deterministic checks over the current code-graph index. Actions: list (catalog and latest report), run (required checks by default; pass checkIds to run specific optional checks). Checks include markers.parse, graph.integrity and optional workspace.clean. A failed required check must be repaired before claiming the task is done.',
    {
      action: { type: 'string', enum: ['list', 'run'], description: 'Operation to perform.' },
      checkIds: { type: 'array', items: { type: 'string' }, description: 'Check ids to run; omit to run required checks.' },
      refresh: { type: 'boolean', description: 'Force a full code-graph re-index before running checks.' },
    },
    ['action'],
    async (args, exec) => {
      const repoPath = resolveRepositoryPath(ctx, config, exec)
      const projectId = config.projectId || path.basename(repoPath)
      if (graphql) {
        if (args.action === 'list') {
          const data = await graphql(`
            query GkdCheckList($projectId: ID!) {
              checkDefinitions(projectId: $projectId) {
                id ruleId version name description severity deterministic scopeLayers triggers defaultRequired
              }
              checkPolicies(projectId: $projectId) {
                id name onRequiredFailure
                required { checkId version required severity }
                optional { checkId version required severity }
              }
              checkRuns(projectId: $projectId, limit: 5) {
                id required status
                check { id name }
                report { id outcome issues { ruleId severity message } }
                startedAt completedAt
              }
            }
          `, { projectId })
          return JSON.stringify({ source: 'graphql', ...data }, null, 2)
        }
        if (args.action === 'run') {
          if (args.refresh) {
            await graphql(
              'mutation GkdExtractForChecks($projectId: ID!) { requestExtraction(projectId: $projectId) { id status } }',
              { projectId },
            )
          }
          let ids = Array.isArray(args.checkIds) && args.checkIds.length ? args.checkIds : null
          if (!ids) {
            const policy = await graphql(`
              query GkdRequiredChecks($projectId: ID!) { checkPolicies(projectId: $projectId) { required { checkId } } }
            `, { projectId })
            ids = policy.checkPolicies.flatMap(item => item.required.map(binding => binding.checkId))
            if (!ids.length) ids = config.requiredChecks
          }
          const reports = []
          for (const checkId of ids) {
            const data = await graphql(`
              mutation GkdRunCheck($input: RunCheckInput!) {
                runCheck(input: $input) {
                  id required status trigger
                  check { id ruleId version name description severity deterministic }
                  report {
                    id outcome
                    issues { ruleId severity message nodeIds edgeIds evidence suggestedAction }
                    startedAt completedAt
                  }
                  startedAt completedAt
                }
              }
            `, { input: { projectId, checkId } })
            reports.push(data.runCheck)
          }
          const outcome = reports.some(report => report.report?.outcome === 'FAILED') ? 'FAILED' : 'PASSED'
          return JSON.stringify({ source: 'graphql', projectId, outcome, reports }, null, 2)
        }
        return JSON.stringify({ error: `unknown action ${args.action}` }, null, 2)
      }
      const gitInfo = gitRepositoryInfo(repoPath)
      if (args.action === 'list') {
        return JSON.stringify({
          checks: checkCatalog(config.requiredChecks),
          latestReport: summarizeReport(latestCheckReport(gitInfo.gitDir)),
        }, null, 2)
      }
      if (args.action === 'run') {
        const { index } = getCodeGraph(repoPath, { force: Boolean(args.refresh) })
        const report = runChecks(repoPath, gitInfo.gitDir, index, {
          checkIds: args.checkIds,
          requiredChecks: config.requiredChecks,
        })
        return JSON.stringify({
          repository: repoSummary(repoPath, gitInfo),
          graph: { freshness: index.freshness, head: index.head, files: index.fileCount, nodes: index.nodes.length, edges: index.edges.length },
          report,
        }, null, 2)
      }
      return JSON.stringify({ error: `unknown action ${args.action}` }, null, 2)
    },
  ))

  for (const tool of tools) {
    ctx.effect(
      () => ctx.tools.register(tool),
      `graphkoda: register ${tool.name}`,
    )
  }
}
