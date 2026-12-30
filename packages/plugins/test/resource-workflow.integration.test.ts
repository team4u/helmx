import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, vi, type TestContext } from 'vitest'
import { HelmxError, type ActionPin, type PluginDefinition, type ResourceRef } from '@helmx/protocol'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { readJournal } from '../src/workflow/dsl/index.js'
import { WorkflowService, type RunDetail, type RunHeader } from '../src/workflow/runs/index.js'
import { assertRejectsCode, createTempDir, waitFor } from './helpers/plugin-test-env.js'
import { META } from './helpers/workflow-dsl-harness.js'
import { openWorkflowRuntime, writeRunDetail } from './helpers/workflow-plugin-host-harness.js'
import { inspectRun, readPersistedDetail, readPersistedHeader } from './helpers/workflow-recovery-harness.js'

const provider = 'test:counter'
const workflow = 'builtin:workflow'
const counter = (id: string): ResourceRef => ({ provider, kind: 'counter', id })
const source = (tail = 'return receipt', id = 'alpha') => `${META('counter')}
  const receipt = await action('increment', { id: '${id}' }, { idempotent: true })
  ${tail}`
const failAfterWrite = source(`throw new Error('stop after commit')`)

async function fixture(t: TestContext) {
  const dataDir = createTempDir(t, 'helmx-resource-wf-')
  const receiptPath = join(dataDir, 'provider-receipts')
  const policy = (role: 'Viewer' | 'None' | 'Editor', scope = counter('alpha'), subject = 'user:owner') => {
    mkdirSync(join(dataDir, 'resource-access'), { recursive: true })
    const grants = [{ scope: { provider: 'core:hub', kind: 'hub', id: 'local' }, role: 'Admin' }, { scope, role }]
    writeFileSync(join(dataDir, 'resource-access', 'policy.json'), JSON.stringify({
      version: 1, subjects: [{ id: subject, groups: [], grants }], groups: [],
    }))
  }
  const state = {
    calls: 0, resolved: 0, revokeAfterWrite: false, remap: false, denyBeforeInvoke: false,
    fail: false, idempotent: false, large: false, denySecondRead: false,
  }
  const open = (mode: 'original' | 'drift' | 'absent' | 'replacement' | ActionPin = 'original') => {
    const plugin: PluginDefinition = {
      id: mode === 'replacement' ? 'test:other' : provider, name: 'Counter',
      definePlugin(ctx) {
        if (typeof mode === 'object') {
          ctx.resourceReceipt({ contract: mode, kind: 'counter', resolve: input => [counter((input as { id: string }).id)] })
          return
        }
        ctx.action<{ id: string }, { count: number; value: string }>({
          id: 'increment', description: 'Increment counter', contractVersion: 3, idempotent: state.idempotent,
          inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
          outputSchema: {
            type: 'object', properties: { count: { type: 'integer', minimum: mode === 'drift' ? 0 : 1 }, value: { type: 'string' } },
            required: ['count', 'value'], additionalProperties: false,
          },
          resource: { kind: 'counter', tick: 'write',
            assertCurrent(resources) {
              if (state.remap && resources[0]?.id !== 'beta') throw new HelmxError('resource_changed', 'Counter remapped', 409)
            },
            resolve({ id }, context) {
              if (state.denySecondRead && context.readResult && id === 'beta') policy('None', counter('beta'))
              state.resolved++
              if (state.denyBeforeInvoke && state.resolved === 2) policy('Viewer')
              return [{ ...counter(state.remap ? 'beta' : id), provider: plugin.id }]
            },
          },
          handler: ({ id }) => {
            state.calls++
            if (state.fail) throw new Error('temporarily unavailable')
            const receipt = { count: state.calls, value: `private-${id}` }
            appendFileSync(receiptPath, JSON.stringify(receipt) + '\n')
            if (state.revokeAfterWrite) policy('None')
            return state.large ? { ...receipt, value: 'x'.repeat(2 ** 21) } : receipt
          },
        })
      },
    }
    return openWorkflowRuntime({ t, dataDir, autoStart: true, extraPlugins: mode === 'absent' ? [] : [plugin] })
  }
  let runtime = await open()
  const reopen = async (mode?: Parameters<typeof open>[0]) => {
    await runtime.close()
    runtime = await open(mode)
  }
  const start = async (input: Record<string, unknown>) => {
    const { run } = await runtime.kernel.plugins.invokeAction(workflow, 'run', { conversationId: 1, ...input }) as { run: WorkflowRunSummary }
    return run.id
  }
  const inspect = (id: string) => inspectRun(runtime.kernel, id)
  const settled = async (id: string) => {
    // inspect can see the live outcome before checkpointRun writes the detail and commits its header.
    await waitFor(() => readPersistedHeader(runtime.kernel, id).status !== 'running')
    return inspect(id)
  }
  const run = async (script?: string, resumeFromRunId?: string) => {
    try { return await inspect(await start({ script, resumeFromRunId, wait: true })) }
    catch (error) {
      if (!(error instanceof HelmxError) || error.code !== 'workflow_failed') throw error
      return inspect((error.details as { runId: string }).runId)
    }
  }
  const path = (id: string) => {
    const header = readPersistedHeader(runtime.kernel, id)
    assert.equal(header.kind, 'workflow')
    return header.journalPath
  }
  return { state, policy, start, run, settled, inspect, path, reopen, dataDir,
    receipt: () => JSON.parse(readFileSync(receiptPath, 'utf8')),
    async delegated(script: string) {
      const { run } = await runtime.kernel.plugins.invokeAction(workflow, 'run', { conversationId: 1, script, wait: true },
        { conversationId: 1 }, { surface: 'plugin', callerPluginId: 'test:initiator', allowActions: [`${workflow}.run`] }) as { run: WorkflowRunSummary }
      return run.id
    },
    action: (name: string, input: object) => runtime.kernel.plugins.invokeAction(workflow, name, input),
    increment: () => runtime.kernel.plugins.invokeAction(provider, 'increment', { id: 'alpha' }),
    shard: () => runtime.kernel.plugins.getPublicSessionDoc(workflow, 'runs', 1).value,
    get kernel() { return runtime.kernel },
  }
}

test('成功后撤读立即阻断 inspect、getRun、wait 和投影，恢复读取后不重跑', async t => {
  const wf = await fixture(t)
  // Observe the actual plugin-owned service, including its normal wait and persistence path.
  const wait = vi.spyOn(WorkflowService.prototype, 'wait')
  t.onTestFinished(() => wait.mockRestore())
  const first = await wf.run(source(`log(receipt.value); await sleep(1, { label: receipt.value }); return { copied: receipt.value }`))
  const service = wait.mock.contexts.at(-1)
  assert.ok(service instanceof WorkflowService)
  assert.deepEqual(first.result, { copied: 'private-alpha' })
  assert.deepEqual(await service.wait(first.id), first.result)
  const path = wf.path(first.id)
  const before = readFileSync(path, 'utf8')
  const page = () => wf.action('task_page', { conversationId: 1 })
  await page()
  wf.policy('None')
  for (const summary of [await wf.inspect(first.id), service.getRun(first.id)]) {
    assert.equal(summary.status, 'completed')
    assert.equal(summary.errorCode, 'workflow_delivery_failed')
    assert.match(summary.error ?? '', /读取/)
    assert.equal(summary.nodes?.[0]?.status, 'done')
    assert.equal(summary.nodes?.[0]?.output, undefined)
    assert.equal(summary.result, undefined)
    assert.equal(summary.resultPreview, undefined)
    assert.ok(!JSON.stringify(summary).includes('private-alpha'))
  }
  await assertRejectsCode(() => service.wait(first.id), 'workflow_delivery_failed', 403)
  for (const view of [wf.shard(), await page(), await wf.action('runs', { conversationId: 1 }), service.listRuns()]) {
    assert.ok(JSON.stringify(view).includes(first.id))
    assert.ok(!JSON.stringify(view).includes('private-alpha'))
  }
  wf.policy('Viewer')
  assert.deepEqual(await service.wait(first.id), first.result)
  assert.deepEqual((await wf.inspect(first.id)).nodes?.[0]?.output, wf.receipt())
  assert.equal(readFileSync(path, 'utf8'), before)
  assert.equal(wf.state.calls, 1)
})

test('结算监听器撤读后，独立通知和等待者须各自重新核验', async t => {
  const wf = await fixture(t)
  const notices: unknown[] = []
  const events: unknown[] = []
  wf.kernel.onEvent('notification', event => { notices.push(event) })
  wf.kernel.onEvent('workflow.updated', event => { events.push(event) })
  wf.kernel.onEvent('workflow.settled', () => { wf.policy('None') })
  await assertRejectsCode(() => wf.action('run', { script: source(), standalone: true, wait: true, notify: 'always' }), 'workflow_delivery_failed', 403)
  assert.ok(JSON.stringify(notices).includes('Workflow completed'))
  assert.ok(JSON.stringify(events).includes('completed'))
  assert.ok(!JSON.stringify([events, notices]).includes('private-alpha'))
  assert.equal(wf.state.calls, 1)
})

test('重开后按原委托和祖先账本检查继承的成功结果，定位器缺失时保留状态', async t => {
  const wf = await fixture(t)
  const first = await wf.run(failAfterWrite)
  const inherited = await wf.run(source(), first.id)
  assert.equal(inherited.status, 'completed')
  const row = readJournal(wf.path(first.id)).entries[1]
  assert.ok(row?.type === 'action' && typeof row.binding === 'object')
  assert.deepEqual(row.binding.resources, [counter('alpha')])
  await wf.reopen(row.binding.pin)
  assert.deepEqual((await wf.inspect(inherited.id)).result, wf.receipt())
  wf.policy('None', counter('alpha'), 'agent:1')
  const denied = await wf.inspect(inherited.id)
  assert.equal(denied.errorCode, 'workflow_delivery_failed')
  assert.ok(!JSON.stringify(denied).includes('private-alpha'))
  wf.policy('Viewer', counter('alpha'), 'agent:1')
  assert.deepEqual((await wf.inspect(inherited.id)).result, wf.receipt())
  await wf.reopen('absent')
  const absent = await wf.inspect(inherited.id)
  assert.equal(absent.status, 'completed')
  assert.equal(absent.errorCode, 'workflow_delivery_failed')
  assert.ok(!JSON.stringify(absent).includes('private-alpha'))
  assert.equal(wf.state.calls, 1)
})

test('持久委托或回执索引损坏后仍可检查终态，但不能交付内容', async t => {
  const wf = await fixture(t)
  const first = await wf.run(source())
  const detail = readPersistedDetail(wf.dataDir, first.id)
  assert.equal(detail.receiptKeys?.length, 1)
  const dir = join(wf.dataDir, 'plugins', 'builtin%3Aworkflow')
  for (const patch of [{ receiptKeys: undefined }, { delegation: { subjects: ['user:owner'], query: false } }]) {
    writeRunDetail(dir, first.id, { ...detail, ...patch })
    await wf.reopen()
    const denied = await wf.inspect(first.id)
    assert.equal(denied.status, 'completed')
    assert.equal(denied.errorCode, 'workflow_delivery_failed')
    assert.ok(!JSON.stringify(denied).includes('private-alpha'))
  }
  assert.equal(wf.state.calls, 1)
})

test('成功后资源改绑、回执缺失或定位证据损坏时拒绝交付', async t => {
  const wf = await fixture(t)
  const first = await wf.run(source())
  wf.state.remap = true
  assert.equal((await wf.inspect(first.id)).errorCode, 'workflow_delivery_failed')
  wf.state.remap = false
  const path = wf.path(first.id)
  const before = readFileSync(path, 'utf8')
  for (const content of ['', before.replaceAll('"id":"alpha"', '"id":"beta"'),
    before.split('\n').filter(Boolean).map(line => JSON.stringify(JSON.parse(line), (k, v) => k === 'resources' ? undefined : v)).join('\n')]) {
    writeFileSync(path, content)
    const denied = await wf.inspect(first.id)
    assert.equal(denied.status, 'completed')
    assert.equal(denied.errorCode, 'workflow_delivery_failed')
    assert.ok(!JSON.stringify(denied).includes('private-alpha'))
  }
  writeFileSync(path, before)
  assert.deepEqual((await wf.inspect(first.id)).result, wf.receipt())
  assert.equal(wf.state.calls, 1)
})

test('提交后热撤读只记一次成功回执，首次节点与脚本不披露，重开后撤写保读只交付旧结果', async t => {
  const wf = await fixture(t)
  wf.state.revokeAfterWrite = true
  const first = await wf.run(source())
  assert.equal(first.errorCode, 'workflow_delivery_failed', first.error)
  assert.equal(first.nodes?.[0]?.output, undefined)
  assert.equal(first.result, undefined)
  assert.ok(!JSON.stringify(first).includes('private-alpha'))
  const journal = readJournal(wf.path(first.id))
  assert.equal(journal.actionUncertain, false)
  assert.deepEqual(journal.entries.map(e => e.type), ['action_started', 'action'])
  const terminal = journal.entries[1]
  assert.ok(terminal?.type === 'action' && terminal.ok && typeof terminal.binding === 'object')
  assert.equal(terminal.idempotent, undefined)
  assert.deepEqual(terminal.result, wf.receipt())
  assert.equal(terminal.binding.pin.version, 3)
  assert.equal(terminal.binding.pin.pluginId, provider)
  assert.ok(terminal.binding.target)
  await wf.reopen()
  const denied = await wf.run(undefined, first.id)
  assert.equal(denied.errorCode, 'workflow_delivery_failed')
  assert.ok(!JSON.stringify(denied).includes('private-alpha'))
  wf.policy('Viewer')
  const delivered = await wf.run(undefined, denied.id)
  assert.deepEqual(delivered.result, wf.receipt(), delivered.error)
  assert.equal(delivered.nodes?.[0]?.cached, true)
  assert.equal(wf.state.calls, 1)
  assert.deepEqual(readJournal(wf.path(first.id)), journal)
  assert.equal(readFileSync(wf.path(delivered.id), 'utf8'), '')
})

test('热撤写发生在意图之后，实际调用复核拒绝，非幂等动作不能由调用方提升', async t => {
  const wf = await fixture(t)
  wf.state.denyBeforeInvoke = true
  const failed = await wf.run(source())
  assert.equal(failed.status, 'failed')
  assert.equal(wf.state.calls, 0)
  const journal = readJournal(wf.path(failed.id))
  assert.ok(journal.entries[0]?.type === 'action_started' && !journal.entries[0].idempotent)
  assert.equal(journal.actionUncertain, true)
  await assertRejectsCode(() => wf.run(undefined, failed.id), 'workflow_action_uncertain', 409)
})

test('进度头领先详情时，原位恢复仅核验续跑实际交付的祖先回执', async t => {
  const wf = await fixture(t)
  // The root call is the second receipt, so even taking a prefix of the right length is wrong.
  const first = await wf.run(`${META('counter')}
    await parallel([() => action('increment', { id: 'beta' })])
    await action('increment', { id: 'alpha' }, { idempotent: true })
    throw new Error('pause')`)
  const keys = readPersistedDetail(wf.dataDir, first.id).receiptKeys
  assert.ok(keys && keys.length === 2)

  // Capture the actual crash window, before settlement replaces the initial detail.
  let checkpoint: { header: RunHeader; detail: RunDetail } | undefined
  const store = wf.kernel.kvStore
  const put = store.put.bind(store)
  const spy = vi.spyOn(store, 'put').mockImplementation((plugin, namespace, key, json) => {
    if (plugin === workflow && namespace === 'runs') {
      const header = JSON.parse(json) as RunHeader
      if (header.status === 'running' && header.kind === 'workflow' && header.receiptDigest) {
        checkpoint = { header, detail: readPersistedDetail(wf.dataDir, key) }
      }
    }
    return put(plugin, namespace, key, json)
  })
  const { id } = await wf.run(source(), first.id)
  spy.mockRestore()
  assert.ok(checkpoint)
  const { header, detail } = checkpoint
  assert.ok(header.kind === 'workflow' && header.receiptDigest)
  assert.ok((header.snapshotSeq ?? 0) > (detail.snapshotSeq ?? 0))
  assert.equal(detail.receiptKeys, undefined)
  assert.equal(readFileSync(wf.path(id), 'utf8'), '')
  const restart = async (savedHeader: RunHeader = header, savedDetail = detail) => {
    wf.kernel.kvStore.put(workflow, 'runs', id, JSON.stringify(savedHeader))
    writeRunDetail(join(wf.dataDir, 'plugins', 'builtin%3Aworkflow'), id, savedDetail)
    await wf.reopen()
    return wf.settled(id)
  }
  // Settlement shows in memory before the KV row and detail file are durable; poll the persisted state instead
  // of racing the write queues, which slow Windows disks lose.
  const persistedDetail = async (ready: (detail: RunDetail) => boolean): Promise<RunDetail> => {
    await waitFor(() => { try { return ready(readPersistedDetail(wf.dataDir, id)); } catch { return false; } })
    return readPersistedDetail(wf.dataDir, id)
  }
  const persistedHeader = async (ready: (header: RunHeader) => boolean): Promise<RunHeader> => {
    await waitFor(() => { try { return ready(readPersistedHeader(wf.kernel, id)); } catch { return false; } })
    return readPersistedHeader(wf.kernel, id)
  }
  wf.policy('None', counter('beta'))
  const recovered = await restart()
  assert.equal(recovered.status, 'completed', readPersistedHeader(wf.kernel, id).error)
  assert.deepEqual(recovered.result, { count: 2, value: 'private-alpha' })
  assert.deepEqual((await persistedDetail(detail => detail.receiptKeys !== undefined)).receiptKeys, keys.slice(1))

  for (const [savedHeader, savedDetail] of [
    [{ ...header, receiptIndexes: [0] }, detail],
    [{ ...header, receiptIndexes: undefined }, detail],
    [header, { ...detail, snapshotSeq: header.snapshotSeq }],
    [header, { ...detail, receiptKeys: keys.slice(0, 1) }],
    [header, { ...detail, delegation: { ...detail.delegation!, query: true } }],
  ] satisfies [RunHeader, RunDetail][]) {
    const denied = await restart(savedHeader, savedDetail)
    assert.equal((await persistedHeader(header => header.errorCode !== undefined)).errorCode, 'workflow_record_corrupt')
    assert.equal(denied.result, undefined)
    assert.deepEqual(readPersistedDetail(wf.dataDir, id), savedDetail)
  }
  assert.equal(wf.state.calls, 2)
})

test('原位恢复使用保存脚本快照和原委托，已加载的第二条结果仍受当前读权限制', async t => {
  const wf = await fixture(t)
  const script = source(`const second = await action('increment', { id: 'beta' }); log(second.value); await sleep(60000); return receipt`)
  await wf.action('save', { script })
  const id = await wf.start({ name: 'counter' })
  await waitFor(() => readJournal(wf.path(id)).entries.some(e => e.type === 'sleep_started'))
  await wf.action('save', { script: `${META('counter')}return 'changed'`, overwrite: true })
  wf.policy('None', counter('beta'))
  await wf.reopen()
  const recovered = await wf.settled(id)
  assert.equal(recovered.errorCode, 'workflow_delivery_failed', recovered.error)
  assert.equal(recovered.nodes?.[0]?.cached, true)
  assert.ok(!JSON.stringify(recovered).includes('private-beta'))
  const detail = readPersistedDetail(wf.dataDir, id)
  assert.ok(detail.delegation?.subjects.includes('user:owner'))
  assert.equal(detail.script, script)
  assert.equal(detail.receiptKeys?.length, 2)
  assert.ok(JSON.stringify(detail.progress).includes('private-beta'))
  assert.equal(wf.state.calls, 2)
})

test('保留原契约定位器即可交付历史回执，无需加载写处理器', async t => {
  const wf = await fixture(t)
  const first = await wf.run(failAfterWrite)
  const row = readJournal(wf.path(first.id)).entries[1]
  assert.ok(row?.type === 'action' && row.ok && typeof row.binding === 'object')
  await wf.reopen(row.binding.pin)
  await assert.rejects(wf.increment(), { code: 'unknown_action' })
  wf.policy('None')
  const denied = await wf.run(source(), first.id)
  assert.equal(denied.errorCode, 'workflow_delivery_failed')
  wf.policy('Viewer')
  const delivered = await wf.run(source(), denied.id)
  assert.deepEqual(delivered.result, wf.receipt(), delivered.error)
  assert.equal(delivered.nodes?.[0]?.cached, true)
  assert.equal(wf.state.calls, 1)
})

for (const mode of ['drift', 'absent', 'replacement', 'remap', 'input', 'output'] as const) {
  test(`已完成的短名调用在 ${mode} 下拒绝交付，保留原回执且不改派`, async t => {
    const wf = await fixture(t)
    const first = await wf.run(failAfterWrite)
    assert.deepEqual(first.nodes?.[0]?.output, wf.receipt())
    const path = wf.path(first.id)
    if (mode === 'output') {
      const rows = readJournal(path).entries
      const row = rows[1]
      assert.ok(row?.type === 'action')
      row.result = { count: 'bad', value: 'damaged' }
      writeFileSync(path, rows.map(r => JSON.stringify(r) + '\n').join(''))
    }
    const before = readFileSync(path, 'utf8')
    wf.state.remap = mode === 'remap'
    await wf.reopen(mode === 'absent' || mode === 'replacement' || mode === 'drift' ? mode : 'original')
    const result = await wf.run(mode === 'input' ? source('return receipt', 'beta') : source(), first.id)
    assert.equal(result.status, 'failed')
    assert.equal(result.errorCode, mode === 'input' ? 'workflow_action_uncertain' : 'workflow_delivery_failed', result.error)
    assert.equal(result.nodes?.[0]?.output, undefined)
    assert.equal(result.result, undefined)
    assert.equal(wf.state.calls, 1)
    assert.equal(readFileSync(path, 'utf8'), before)
  })
}

test('原回执缺少指纹或只有幂等调用意图时恢复协调器拒绝重派', async t => {
  const wf = await fixture(t)
  wf.state.idempotent = true
  await wf.reopen()
  const first = await wf.run(failAfterWrite)
  const path = wf.path(first.id)
  const [intent, receipt] = readJournal(path).entries
  assert.ok(intent?.type === 'action_started' && intent.idempotent)
  assert.ok(receipt?.type === 'action' && typeof receipt.binding === 'object')
  writeFileSync(path, JSON.stringify(intent) + '\n')
  await assertRejectsCode(() => wf.run(source(), first.id), 'workflow_action_uncertain', 409)
  writeFileSync(path, [intent, receipt].map(row => JSON.stringify(row, (key, v) => key === 'fingerprint' ? undefined : v) + '\n').join(''))
  await assertRejectsCode(() => wf.run(source(), first.id), 'workflow_action_uncertain', 409)
  assert.equal(wf.state.calls, 1)
})

test('已明确失败的幂等动作跨重启重试须匹配原契约，拒绝时不丢失原绑定', async t => {
  const wf = await fixture(t)
  wf.state.idempotent = wf.state.fail = true
  await wf.reopen()
  const first = await wf.run(source())
  wf.state.fail = false
  await wf.reopen('drift')
  const blocked = await wf.run(undefined, first.id)
  assert.equal(blocked.status, 'failed')
  assert.equal(readFileSync(wf.path(blocked.id), 'utf8'), '')
  assert.equal(wf.state.calls, 1)
  await wf.reopen()
  const retried = await wf.run(undefined, blocked.id)
  assert.deepEqual(retried.result, wf.receipt(), retried.error)
  assert.equal(wf.state.calls, 2)
})

test('运行撤读后禁止 inspect、枚举与续跑，未授权的运行零派发', async t => {
  const wf = await fixture(t)
  const first = await wf.run(failAfterWrite)
  await wf.action('task_page', { conversationId: 1 })
  const scope = { provider: workflow, kind: 'run', id: first.id }
  wf.policy('Viewer', scope)
  await assertRejectsCode(() => wf.action('abort', { runId: first.id }), 'resource_forbidden', 403)
  const docs = () => wf.kernel.plugins.withInvocation({ surface: 'http', authKind: 'user' }, undefined, () => ({
    runs: wf.shard(), badges: wf.kernel.plugins.getPublicDoc(workflow, 'run-badges').value,
  }))
  assert.match(JSON.stringify(docs().runs), new RegExp(first.id))
  wf.policy('None', scope)
  assert.deepEqual(docs(), { runs: { runs: [] }, badges: { byConversation: {} } })
  await assertRejectsCode(() => wf.action('task_page', { conversationId: 1 }), 'resource_forbidden', 403)
  await assertRejectsCode(() => wf.inspect(first.id), 'resource_forbidden', 403)
  await assertRejectsCode(() => wf.run(source(), first.id), 'resource_forbidden', 403)
  const { runs } = await wf.action('runs', { conversationId: 1 }) as { runs: WorkflowRunSummary[] }
  assert.equal(runs.length, 0)
  assert.equal(wf.state.calls, 1)
})

test('回放逐步重验已加载的前缀，第二个目标撤读时拒绝节点输出和后续脚本', async t => {
  const wf = await fixture(t)
  const prefix = `await action('increment', { id: 'beta' });`
  const first = await wf.run(source(`${prefix} throw new Error('pause')`))
  wf.state.denySecondRead = true
  const replay = await wf.run(source(`${prefix} return action('increment', { id: 'gamma' })`), first.id)
  assert.equal(replay.errorCode, 'workflow_delivery_failed', replay.error)
  assert.equal(replay.nodes?.[0]?.cached, true)
  assert.ok(!JSON.stringify(replay).includes('private-beta'))
  assert.equal(wf.state.calls, 2)
})

test('显式续跑经过重启仍继承原发起插件的动作白名单，新调用无法扩大委托', async t => {
  const wf = await fixture(t)
  const id = await wf.delegated(`${META('limited')}return 1`)
  await wf.reopen()
  const result = await wf.run(source(), id)
  assert.equal(result.status, 'failed')
  assert.equal(wf.state.calls, 0)
  assert.equal(readJournal(wf.path(result.id)).entries.some(e => e.type === 'action_started'), false)
  const { delegation } = readPersistedDetail(wf.dataDir, result.id)
  assert.ok(delegation?.subjects.includes('plugin:test:initiator'))
  assert.deepEqual(delegation?.allowActions, [`${workflow}.run`])
})

test('受信回执回调超限时不补写失败终态，真实幂等动作也禁止重发', async t => {
  const wf = await fixture(t)
  wf.state.large = wf.state.idempotent = true
  await wf.reopen()
  const failed = await wf.run(source())
  assert.equal(failed.errorCode, 'workflow_action_uncertain', failed.error)
  assert.deepEqual(readJournal(wf.path(failed.id)).entries.map(row => row.type), ['action_started'])
  await wf.reopen()
  await assertRejectsCode(() => wf.run(undefined, failed.id), 'workflow_action_uncertain', 409)
  assert.equal(wf.state.calls, 1)
})
