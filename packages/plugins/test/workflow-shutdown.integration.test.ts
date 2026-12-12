import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { openHelmxDatabase } from '@helmx/kernel/testing'
import { openMinimalRuntime, createTempDir } from './helpers/plugin-test-env.js'
import { openHelmxApp } from './helpers/hub-app-harness.js'

async function verifyShutdownPersistence(t: TestContext, options: { autoRecover: boolean }): Promise<void> {
  const dataDir = createTempDir(t, 'helmx-workflow-shutdown-')
  const expectedStatus = options.autoRecover ? 'running' : 'aborted'

  const h1 = await openHelmxApp({ t, dataDir })
  if (!options.autoRecover) {
    await h1.kernel.plugins.setConfig('builtin:workflow', { autoRecoverOnRestart: false })
  }
  const { run } = (await h1.kernel.plugins.invokeAction('builtin:workflow', 'run', {
    conversationId: 1,
    script: 'export const meta = { name: "shutdown-persistence", description: "验证在途任务关闭落盘" }; await new Promise(() => {})',
  })) as { run: WorkflowRunSummary }
  assert.equal(run.status, 'running')
  await h1.close()

  // 不注册 workflow，直接校验持久层 KV RunHeader 与 detail 文件。
  const reopened = await openMinimalRuntime([], { t, dataDir })
  assert.equal(reopened.kernel.plugins.list().some((plugin) => plugin.id === 'builtin:workflow'), false)
  const kvRow = reopened.kernel.kvStore.get('builtin:workflow', 'runs', run.id)
  assert.ok(kvRow !== undefined, `runs KV 必须从 SQLite 读回该 run（runId=${run.id}）`)
  const header = JSON.parse(kvRow.valueJson) as { id: string; status: string; phase: string }
  assert.equal(header.id, run.id)
  assert.equal(header.status, expectedStatus, JSON.stringify(header))
  assert.equal(header.phase, options.autoRecover ? 'suspended' : 'settled')
  const detail = JSON.parse(
    await readFile(join(dataDir, 'plugins', 'builtin%3Aworkflow', 'runs', `${run.id}.detail.json`), 'utf-8'),
  ) as { id: string; script?: string }
  assert.equal(detail.id, run.id)
  assert.ok(typeof detail.script === 'string' && detail.script.includes('shutdown-persistence'))
  await reopened.close()

  // durable: false 契约：runs 与 run-badges 为纯内存瞬态投影，SQLite 零落库、零写放大。
  const db = await openHelmxDatabase(dataDir)
  try {
    const sessionRows = await db.db.all<{ plugin_id: string }>(
      'SELECT plugin_id FROM helmx_plugin_session_docs WHERE plugin_id = ? AND name = ?',
      'builtin:workflow',
      'runs',
    )
    assert.equal(sessionRows.length, 0)
    const badgeRows = await db.db.all<{ value: string }>(
      'SELECT value FROM helmx_plugin_docs WHERE plugin_id = ? AND name = ?',
      '__global',
      'builtin:workflow:run-badges',
    )
    assert.equal(badgeRows.length, 0)
  } finally {
    await db.close()
  }

  // 经 createHelmx 完整重开：start() 从私有持久层恢复并在内存中干净重投影 runs 与 run-badges。
  const h2 = await openHelmxApp({ t, dataDir })
  const projection = h2.kernel.plugins.getPublicSessionDoc('builtin:workflow', 'runs', 1).value as {
    runs: Array<{ id: string; status: string }>
  }
  assert.equal(projection.runs.find((item) => item.id === run.id)?.status, expectedStatus)
  const badges = h2.kernel.plugins.getPublicDoc('builtin:workflow', 'run-badges').value as {
    byConversation: Record<string, Record<string, unknown>>
  }
  const badgeEntry = badges.byConversation['1']
  assert.ok(badgeEntry && badgeEntry['count'] === 1)
  for (const key of Object.keys(badgeEntry)) {
    assert.ok(key === 'count' || key === 'tone' || key === 'footerText', `unexpected badge key ${key}`)
  }
}

test('真实 SQLite（默认 autoRecoverOnRestart=true）：关闭在途工作流后走 suspend 挂起落盘 running + phase=suspended 与最终投影', async (t) => {
  await verifyShutdownPersistence(t, { autoRecover: true })
})

test('真实 SQLite（autoRecoverOnRestart=false 回退路径）：关闭在途工作流后落盘 aborted 终态与最终投影', async (t) => {
  await verifyShutdownPersistence(t, { autoRecover: false })
})
