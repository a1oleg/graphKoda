import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { GitIntentStore } from '../lib/git-intent-store.js'
import { getCodeGraph, gitRepositoryInfo, searchCodeGraph } from '../lib/code-graph.js'
import { runChecks } from '../lib/checks.js'

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'graphkoda-plugin-smoke-'))
const repo = path.join(tempRoot, 'repo')

try {
  fs.mkdirSync(repo, { recursive: true })
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' })
    if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr || result.stdout}`)
    return result.stdout.trim()
  }
  git('init', '-b', 'main')
  git('config', 'user.email', 'smoke@example.test')
  git('config', 'user.name', 'Smoke Test')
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
  fs.writeFileSync(path.join(repo, 'README.md'), '# smoke\n')
  git('add', '.')
  git('commit', '-m', 'initial')

  const store = new GitIntentStore({ repoPath: repo, branch: 'graphkoda/intent', rootPath: '.graphkoda/intent', projectId: 'smoke' })
  const created = await store.createTask({ title: 'Smoke task' })
  assert.equal(created.existing, false)
  const first = await store.recordEvent({
    taskId: created.meta.taskId,
    kind: 'USER_PROMPT',
    content: 'Create an order',
    actorKind: 'HUMAN',
    idempotencyKey: 'prompt-1',
  })
  assert.equal(first.replay, false)
  const replay = await store.recordEvent({
    taskId: created.meta.taskId,
    kind: 'USER_PROMPT',
    content: 'Create an order',
    actorKind: 'HUMAN',
    idempotencyKey: 'prompt-1',
  })
  assert.equal(replay.replay, true)
  assert.equal(store.listEvents(created.meta.taskId).length, 1)
  assert.equal(store.listTasks().length, 1)
  assert.equal(store.getHead().length, 40)
  assert.equal(git('status', '--porcelain'), '')

  const { index } = getCodeGraph(repo, { force: true })
  assert.equal(index.markerCount, 1)
  assert.ok(index.nodes.some(node => node.id === 'urn:graphkoda:shop:process:create-order'))
  assert.ok(index.nodes.some(node => node.id === 'symbol:src/order.ts#createOrder'))
  assert.ok(index.edges.some(edge => edge.kind === 'ANCHORED_TO'))
  assert.equal(searchCodeGraph(index, { query: 'Create Order' }).hits.length, 1)

  const info = gitRepositoryInfo(repo)
  const passing = runChecks(repo, info.gitDir, index, {
    requiredChecks: ['markers.parse', 'graph.integrity'],
  })
  assert.equal(passing.outcome, 'PASSED')

  fs.writeFileSync(path.join(repo, 'src', 'broken.ts'), '/* @graphkoda { not json } */\nexport const x = 1\n')
  const { index: brokenIndex } = getCodeGraph(repo, { force: true })
  const failing = runChecks(repo, info.gitDir, brokenIndex, {
    requiredChecks: ['markers.parse', 'graph.integrity'],
  })
  assert.equal(failing.outcome, 'FAILED')
  assert.ok(failing.issues.some(issue => issue.ruleId === 'markers.parse'))

  console.log(JSON.stringify({
    ok: true,
    taskId: created.meta.taskId,
    intentEvents: store.listEvents(created.meta.taskId).length,
    graphNodes: index.nodes.length,
    graphEdges: index.edges.length,
    passingChecks: passing.outcome,
    failingChecks: failing.outcome,
  }, null, 2))
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
