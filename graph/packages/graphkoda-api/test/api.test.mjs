import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createGraphKodaServer } from '../src/server.mjs'

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'graphkoda-api-test-'))
const repo = path.join(tempRoot, 'repo')
let server

async function graphql(query, variables = {}) {
  const response = await fetch(server.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  })
  const body = await response.json()
  assert.equal(body.errors, undefined, JSON.stringify(body.errors, null, 2))
  return body.data
}

try {
  fs.mkdirSync(repo, { recursive: true })
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' })
    if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr || result.stdout}`)
    return result.stdout.trim()
  }
  git('init', '-b', 'main')
  git('config', 'user.email', 'api@example.test')
  git('config', 'user.name', 'API Test')
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'src', 'order.ts'), [
    '/* @graphkoda',
    '{',
    '  "schemaVersion": "0.1",',
    '  "nodes": [{',
    '    "id": "urn:graphkoda:shop:process:create-order",',
    '    "layer": "architecture",',
    '    "kind": "process",',
    '    "name": "Create Order",',
    '    "anchors": [{ "kind": "SYMBOL", "repositoryPath": "src/order.ts", "symbol": "createOrder" }],',
    '    "provenance": "ASSERTED",',
    '    "schemaVersion": "0.1"',
    '  }],',
    '  "edges": []',
    '}',
    '*/',
    'export async function createOrder(request: unknown) {',
    '  return request',
    '}',
  ].join('\n'))
  git('add', '.')
  git('commit', '-m', 'initial')

  server = await createGraphKodaServer({ repoPath: repo, port: 0, host: '127.0.0.1' })
  const health = await (await fetch(`http://127.0.0.1:${new URL(server.url).port}/health`)).json()
  assert.equal(health.ok, true)
  assert.equal(health.projectId, 'repo')

  const created = await graphql(`
    mutation { createTask(input: { projectId: "repo", title: "API smoke" }) { id title state } }
  `)
  const taskId = created.createTask.id.split(':task:').pop()
  assert.equal(created.createTask.title, 'API smoke')

  const recorded = await graphql(`
    mutation($taskId: ID!, $content: String!) {
      recordIntentEvent(input: { taskId: $taskId, kind: USER_PROMPT, content: $content }) {
        id kind content task { id title } }
    }
  `, { taskId, content: 'Build the API' })
  assert.equal(recorded.recordIntentEvent.kind, 'USER_PROMPT')

  const task = await graphql(`
    query($taskId: ID!) {
      task(id: $taskId) {
        id title state
        intentEvents(limit: 10) { items { kind content } pageInfo { hasNextPage } }
        revisions { number events { kind } }
      }
    }
  `, { taskId })
  assert.equal(task.task.intentEvents.items.length, 1)
  assert.equal(task.task.intentEvents.items[0].content, 'Build the API')

  const context = await graphql(`
    query($taskId: ID!) {
      context(request: { projectId: "repo", taskId: $taskId, include: [TASK, INTENT, GRAPH, CHECKS] }) {
        projectId
        taskContext { task { title } recentEvents { kind } }
        graph { nodes { id kind layer } edges { id } }
        codeState { freshness snapshot { id } }
        providers { id kind }
        budget { limitTokens truncated }
      }
    }
  `, { taskId })
  assert.equal(context.context.taskContext.task.title, 'API smoke')
  assert.ok(context.context.graph.nodes.some(node => node.id === 'urn:graphkoda:shop:process:create-order'))
  assert.equal(context.context.codeState.freshness, 'FRESH')

  const search = await graphql(`
    query { search(input: { projectId: "repo", text: "Create Order" }) { hits { id name kind layer } pageInfo { hasNextPage } } }
  `)
  assert.ok(search.search.hits.some(hit => hit.id === 'urn:graphkoda:shop:process:create-order'))

  const check = await graphql(`
    mutation { runCheck(input: { projectId: "repo", checkId: "markers.parse" }) {
      status required report { outcome issues { ruleId severity } } check { id version }
    } }
  `)
  assert.equal(check.runCheck.status, 'PASSED')
  assert.equal(check.runCheck.report.outcome, 'PASSED')

  const journal = await graphql(`
    query { gitIntentJournal(input: { projectId: "repo", limit: 10 }) {
      branch entries { id path sequence event { kind } commit { oid } } pageInfo { hasNextPage }
    } }
  `)
  assert.equal(journal.gitIntentJournal.entries.length, 1)
  assert.equal(journal.gitIntentJournal.entries[0].event.kind, 'USER_PROMPT')

  const stores = await graphql(`query { intentStore(projectId: "repo") { branch strategy eventCount health } }`)
  assert.equal(stores.intentStore.strategy, 'GIT_BRANCH')

  const providers = await graphql(`query { providers(projectId: "repo") { id kind health } }`)
  assert.ok(providers.providers.some(provider => provider.kind === 'CODE_EXTRACTOR'))

  console.log(JSON.stringify({
    ok: true,
    url: server.url,
    taskId,
    graphNodes: context.context.graph.nodes.length,
    checkOutcome: check.runCheck.report.outcome,
    journalEntries: journal.gitIntentJournal.entries.length,
  }, null, 2))
} finally {
  if (server) await server.close()
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
