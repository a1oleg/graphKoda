import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const FORMAT_VERSION = '1.0'
const SCHEMA_VERSION = '0.1'
const ZERO_OID = '0'.repeat(40)
const TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/

function hash(value) {
  return createHash('sha256').update(value).digest('hex')
}

function canonicalJson(value) {
  return JSON.stringify(value, null, 2) + '\n'
}

function parseSequence(fileName) {
  const match = /^(\d+)-/.exec(fileName)
  return match ? Number(match[1]) : 0
}

export class GitIntentStore {
  constructor(options = {}) {
    this.repoPath = path.resolve(options.repoPath)
    this.branch = options.branch || 'graphkoda/intent'
    this.rootPath = String(options.rootPath || '.graphkoda/intent')
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '')
    this.projectId = options.projectId || path.basename(this.repoPath)
    this.authorName = options.authorName || 'GraphKoda Agent'
    this.authorEmail = options.authorEmail || 'graphkoda@local'
    if (!this.rootPath || this.rootPath.split('/').includes('..')) {
      throw new Error('intentRoot must be a repository-relative path without ..')
    }
    if (!/^[A-Za-z0-9._/-]+$/.test(this.branch)) {
      throw new Error('intentBranch must be a simple branch name')
    }
  }

  get ref() {
    return `refs/heads/${this.branch}`
  }

  git(args, options = {}) {
    const env = {
      ...process.env,
      GIT_AUTHOR_NAME: this.authorName,
      GIT_AUTHOR_EMAIL: this.authorEmail,
      GIT_COMMITTER_NAME: this.authorName,
      GIT_COMMITTER_EMAIL: this.authorEmail,
      ...(options.env || {}),
    }
    const result = spawnSync('git', args, {
      cwd: this.repoPath,
      input: options.input,
      encoding: 'utf8',
      env,
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
    })
    if (result.error) throw new Error(`git ${args[0]} failed: ${result.error.message}`)
    const status = result.status ?? 1
    const stdout = (result.stdout || '').trim()
    const stderr = (result.stderr || '').trim()
    if (status !== 0 && !options.allowFail) {
      throw new Error(`git ${args.join(' ')} failed (${status}): ${stderr || stdout}`)
    }
    return { status, stdout, stderr }
  }

  getHead() {
    const result = this.git(['rev-parse', '--verify', '-q', this.ref], { allowFail: true })
    return result.status === 0 ? result.stdout : null
  }

  listTreeFiles(ref, prefix) {
    if (!ref) return []
    const result = this.git(['ls-tree', '-r', '--name-only', ref, '--', prefix], { allowFail: true })
    if (result.status !== 0) return []
    return result.stdout.split('\n').map(line => line.trim()).filter(Boolean)
  }

  showFile(ref, filePath) {
    return this.git(['show', `${ref}:${filePath}`]).stdout
  }

  readJson(ref, filePath) {
    try {
      return JSON.parse(this.showFile(ref, filePath))
    } catch {
      return null
    }
  }

  taskDirectory(taskId) {
    return `${this.rootPath}/tasks/${taskId}`
  }

  async commitFiles(files, message, expectedOld) {
    const tempDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'gkd-git-index-'))
    const indexPath = path.join(tempDirectory, 'index')
    const env = { GIT_INDEX_FILE: indexPath }
    try {
      if (expectedOld) this.git(['read-tree', expectedOld], { env })
      else this.git(['read-tree', '--empty'], { env })
      for (const file of files) {
        if (file.delete) {
          this.git(['update-index', '--force-remove', file.path], { env })
        } else {
          const blob = this.git(['hash-object', '-w', '--stdin'], { env, input: file.content }).stdout
          this.git(['update-index', '--add', '--cacheinfo', `100644,${blob},${file.path}`], { env })
        }
      }
      const tree = this.git(['write-tree'], { env }).stdout
      const args = ['commit-tree', tree]
      if (expectedOld) args.push('-p', expectedOld)
      args.push('-m', message)
      const commit = this.git(args, { env }).stdout
      const updated = this.git(
        ['update-ref', this.ref, commit, expectedOld || ZERO_OID],
        { allowFail: true },
      )
      if (updated.status !== 0) {
        return { conflict: true, currentHead: this.getHead() }
      }
      return { conflict: false, commit, currentHead: commit }
    } finally {
      fs.rmSync(tempDirectory, { recursive: true, force: true })
    }
  }

  setStatusDescriptor(head) {
    const files = head ? this.listTreeFiles(head, `${this.rootPath}/tasks`) : []
    const eventFiles = files.filter(file => /\/events\/[^/]+\.json$/.test(file))
    const metaFiles = files.filter(file => file.endsWith('/meta.json'))
    return {
      branch: this.branch,
      ref: this.ref,
      rootPath: this.rootPath,
      formatVersion: FORMAT_VERSION,
      headOid: head || null,
      taskCount: metaFiles.length,
      eventCount: eventFiles.length,
      writable: true,
      health: 'HEALTHY',
    }
  }

  status() {
    return this.setStatusDescriptor(this.getHead())
  }

  listTasks(limit = 50) {
    const head = this.getHead()
    if (!head) return []
    const files = this.listTreeFiles(head, `${this.rootPath}/tasks`)
      .filter(file => file.endsWith('/meta.json'))
    const tasks = []
    for (const file of files) {
      const meta = this.readJson(head, file)
      if (meta && meta.taskId) tasks.push(meta)
    }
    tasks.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
    return tasks.slice(0, Math.max(1, limit))
  }

  getTask(taskId) {
    const head = this.getHead()
    if (!head) return null
    return this.readJson(head, `${this.taskDirectory(taskId)}/meta.json`)
  }

  async createTask(input = {}) {
    const explicitId = input.taskId ? String(input.taskId) : null
    if (explicitId && !TASK_ID_RE.test(explicitId)) {
      throw new Error('taskId must match [A-Za-z0-9][A-Za-z0-9._-]{0,79}')
    }
    const taskId = explicitId || `task-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
    const existing = this.getTask(taskId)
    if (existing) return { meta: existing, existing: true, commit: this.getHead() }
    const now = new Date().toISOString()
    const meta = {
      schemaVersion: SCHEMA_VERSION,
      formatVersion: FORMAT_VERSION,
      id: `urn:graphkoda:${this.projectId}:task:${taskId}`,
      taskId,
      projectId: this.projectId,
      title: String(input.title || 'Untitled task'),
      description: input.description ? String(input.description) : undefined,
      state: input.state || 'OPEN',
      parentTaskId: input.parentTaskId || undefined,
      relations: [],
      externalRefs: input.externalRef ? [input.externalRef] : [],
      createdAt: now,
      updatedAt: now,
      readme: 'Append-only intent journal. Events live in events/ and are immutable.',
    }
    const filePath = `${this.taskDirectory(taskId)}/meta.json`
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const head = this.getHead()
      const result = await this.commitFiles(
        [{ path: filePath, content: canonicalJson(meta) }],
        `graphkoda: create task ${taskId}`,
        head,
      )
      if (!result.conflict) return { meta, existing: false, commit: result.commit }
    }
    throw new Error('could not append task metadata: intent journal changed concurrently too often')
  }

  listEvents(taskId) {
    const head = this.getHead()
    if (!head) return []
    const dir = `${this.taskDirectory(taskId)}/events`
    const files = this.listTreeFiles(head, dir)
      .filter(file => file.endsWith('.json'))
      .sort((a, b) => parseSequence(path.posix.basename(a)) - parseSequence(path.posix.basename(b)))
    const events = []
    for (const file of files) {
      const event = this.readJson(head, file)
      if (event) events.push(event)
    }
    return events
  }

  async recordEvent(input) {
    const taskId = String(input.taskId || '')
    if (!TASK_ID_RE.test(taskId)) throw new Error('recordEvent requires a valid taskId')
    const existingTask = this.getTask(taskId)
    if (!existingTask) throw new Error(`task "${taskId}" does not exist in the intent journal`)
    const kind = String(input.kind || 'AGENT_COMMENT')
    const content = input.content === undefined ? undefined : String(input.content)
    const contentHash = hash(content || '')
    const occurredAt = input.occurredAt || new Date().toISOString()
    const idempotencyKey = input.idempotencyKey ? String(input.idempotencyKey) : null
    const seed = idempotencyKey || [taskId, kind, contentHash, occurredAt, randomBytes(8).toString('hex')].join('|')
    const eventId = `evt-${hash(seed).slice(0, 24)}`
    const actor = {
      id: input.actorId || (input.actorKind === 'HUMAN' ? 'user' : 'agent'),
      kind: input.actorKind || 'AGENT',
      displayName: input.actorName || (input.actorKind === 'HUMAN' ? 'User' : 'Agent'),
    }
    const event = {
      schemaVersion: SCHEMA_VERSION,
      formatVersion: FORMAT_VERSION,
      id: `urn:graphkoda:${this.projectId}:intent:${eventId}`,
      eventId,
      taskId,
      kind,
      actor,
      content,
      contentHash,
      occurredAt,
      recordedAt: new Date().toISOString(),
      sessionRef: input.sessionRef || undefined,
      commitOid: input.commitOid || undefined,
      trackerRef: input.trackerRef || undefined,
      supersedesEventId: input.supersedesEventId || undefined,
      idempotencyKey: idempotencyKey || undefined,
      provenance: input.provenance || 'ASSERTED',
    }
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const head = this.getHead()
      if (!head) throw new Error('intent journal has no commits')
      const events = this.listEvents(taskId)
      if (idempotencyKey) {
        const prior = events.find(candidate => candidate.idempotencyKey === idempotencyKey)
        if (prior) {
          return { event: prior, entry: { eventId: prior.eventId, sequence: 0 }, replay: true, commit: head }
        }
      }
      const sequence = events.reduce((max, candidate) => Math.max(max, Number(candidate.sequence) || 0), 0) + 1
      const fileName = `${String(sequence).padStart(6, '0')}-${eventId}.json`
      const filePath = `${this.taskDirectory(taskId)}/events/${fileName}`
      const storedEvent = { ...event, sequence }
      const result = await this.commitFiles(
        [{ path: filePath, content: canonicalJson(storedEvent) }],
        `graphkoda: ${kind.toLowerCase()} ${eventId} for ${taskId}`,
        head,
      )
      if (!result.conflict) {
        return { event: storedEvent, entry: { eventId, sequence, path: filePath }, replay: false, commit: result.commit }
      }
    }
    throw new Error('could not append intent event: intent journal changed concurrently too often')
  }

  async updateTaskMeta(taskId, mutate) {
    if (!TASK_ID_RE.test(String(taskId || ''))) throw new Error('invalid taskId')
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const head = this.getHead()
      if (!head) throw new Error('intent journal has no commits')
      const filePath = `${this.taskDirectory(taskId)}/meta.json`
      const current = this.readJson(head, filePath)
      if (!current) throw new Error(`task "${taskId}" does not exist`)
      const next = { ...current }
      mutate(next)
      next.updatedAt = new Date().toISOString()
      const result = await this.commitFiles(
        [{ path: filePath, content: canonicalJson(next) }],
        `graphkoda: update task ${taskId}`,
        head,
      )
      if (!result.conflict) return { meta: next, commit: result.commit }
    }
    throw new Error('could not update task metadata: intent journal changed concurrently too often')
  }

  listRecentEvents(limit = 20) {
    const head = this.getHead()
    if (!head) return []
    const files = this.listTreeFiles(head, `${this.rootPath}/tasks`)
      .filter(file => /\/events\/[^/]+\.json$/.test(file))
    const events = []
    for (const file of files.slice(-Math.max(limit * 4, 100))) {
      const event = this.readJson(head, file)
      if (event) events.push(event)
    }
    events.sort((a, b) => String(b.recordedAt || '').localeCompare(String(a.recordedAt || '')))
    return events.slice(0, limit)
  }
}
