import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { HelmxError, validateOrThrow, type ActionManifest, type PluginDefinition } from '@helmx/protocol'
import { actionJournalKey, JournalWriter, readJournal, runWorkflow, type WorkflowHost } from '../src/workflow/dsl/index.js'
import { inspectRunResumability, type DslWorkflowRunHeader, type RunDetail } from '../src/workflow/runs/index.js'
import { assertRejectsCode, createTempDir, type CleanupRegistrar } from './helpers/plugin-test-env.js'
import { assertPin, pinAction, ResourcePolicy, resourceKey, type ActionPin, type ResourceRef, type Tick } from './helpers/resource-prototype.js'
import { META } from './helpers/workflow-dsl-harness.js'
import { openWorkflowRuntime, readRunDetail, writeRunDetail } from './helpers/workflow-plugin-host-harness.js'

const target: ResourceRef = { provider: 'test:counter', kind: 'counter', id: 'alpha' }
const run: ResourceRef = { provider: 'builtin:workflow', kind: 'run', id: 'wf_counter' }
const actors = ['owner', 'executor'] as const
const operation = `${target.provider}.increment`
const input = { id: target.id }
const expectedKey = actionJournalKey(operation, input)
const script = `${META('counter')}const receipt = await action('${operation}', ${JSON.stringify(input)}, { idempotent: true })
return { delivered: receipt.count }`

// 仅实验一个固定的 root 调用。契约快照和资源委托由宿主随运行详情落盘，脚本无法指定。
interface CounterDetail extends RunDetail {
  target: ResourceRef
  ceiling: readonly Tick[]
  pin: ActionPin
  manifest: ActionManifest
}

async function experiment(t: CleanupRegistrar) {
  const dataDir = createTempDir(t, 'helmx-resource-wf-')
  const journalPath = join(dataDir, 'runs', `${run.id}.jsonl`)
  const policy = new ResourcePolicy()
  for (const actor of actors) {
    policy.grant(actor, target, 'editor')
    policy.grant(actor, run, 'participant')
  }
  const calls = { engine: 0, prepare: 0, handler: 0 }
  const open = (drift = false) => {
    const plugin: PluginDefinition = {
      id: target.provider, name: 'Counter',
      definePlugin(ctx) {
        ctx.action({
          id: 'increment', description: 'Increment the selected counter', idempotent: false,
          inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
          outputSchema: {
            type: 'object', properties: { count: { type: 'integer', minimum: drift ? 0 : 1 } },
            required: ['count'], additionalProperties: false,
          },
          handler: () => ({ count: ++calls.handler }),
        })
      },
    }
    return openWorkflowRuntime({ t, dataDir, autoStart: true, extraPlugins: [plugin] })
  }
  let runtime = await open()
  const reopen = async (drift = false) => {
    await runtime.close()
    runtime = await open(drift)
  }
  function manifest() {
    const active = runtime.kernel.plugins.listActions().find(m => m.pluginId === target.provider && m.id === 'increment')
    if (!active) throw new HelmxError('contract_mismatch', 'Pinned action unavailable', 409)
    return active
  }
  function check(detail: CounterDetail, tick: Tick) {
    for (const actor of actors) policy.check(actor, [detail.target], tick, detail.ceiling)
    assertPin(detail.pin, pinAction(manifest()))
  }
  function host(detail: CounterDetail): WorkflowHost {
    const { pluginId, actionId } = detail.pin
    const caller = { surface: 'plugin', callerPluginId: run.provider } as const
    const admit = (id: string, args: unknown) => {
      if (id !== operation || actionJournalKey(id, args) !== expectedKey) {
        throw new HelmxError('request_conflict', 'Operation or input changed', 409)
      }
      check(detail, 'write')
    }
    return {
      async spawnAgent() { throw new Error('Unexpected agent') },
      abortAgent() {},
      async prepareAction(id, args) {
        calls.prepare++
        admit(id, args)
        const prepared = runtime.kernel.plugins.prepareAction(pluginId, actionId, args, {}, caller)
        return { pluginId, actionId, idempotent: prepared.idempotent }
      },
      async invokeAction(id, args, { signal }) {
        admit(id, args)
        const result = await runtime.kernel.plugins.invokeAction(pluginId, actionId, args, { signal }, caller)
        return { pluginId, actionId, result }
      },
    }
  }

  async function start(options: { ceiling?: Tick[]; afterIntent?: () => void; loseTerminal?: boolean } = {}) {
    for (const actor of actors) policy.check(actor, [run], 'run')
    const original = manifest()
    const detail: CounterDetail = {
      id: run.id, script, target, ceiling: options.ceiling ?? ['read', 'write'], manifest: original, pin: pinAction(original),
    }
    writeRunDetail(dataDir, run.id, detail)
    const writer = new JournalWriter(journalPath)
    const suspend = new AbortController()
    let intentWritten = false
    try {
      calls.engine++
      return await runWorkflow({
        runId: run.id, script, host: host(detail), signal: suspend.signal, isSuspended: () => suspend.signal.aborted,
        journal: {
          async append(entry) {
            if (entry.type !== 'action_started' && entry.type !== 'action') throw new Error('Unexpected step')
            // DSL 目前优先采用调用方的幂等声明。实验在落盘时收紧，保留预检失败的安全标记。
            const row = { ...entry }
            if (!original.idempotent && (row.type === 'action_started' || intentWritten)) delete row.idempotent
            if (row.type === 'action' && options.loseTerminal) await writer.close()
            await writer.append(row)
            if (row.type === 'action_started') {
              intentWritten = true
              options.afterIntent?.()
            } else if (row.ok) suspend.abort() // 终态已落盘，worker 尚未收到返回值。
          },
        },
      })
    } finally { await writer.close() }
  }

  async function resume(requested = target) {
    for (const actor of actors) policy.check(actor, [run], 'read')
    const detail = readRunDetail(dataDir, run.id) as CounterDetail
    const header: DslWorkflowRunHeader = {
      id: run.id, name: 'counter', kind: 'workflow', journalPath, phase: 'suspended', status: 'running', createdAt: 1, updatedAt: 1,
    }
    const verdict = inspectRunResumability(header, detail, {}, { mode: 'startup_in_place' })
    if (!verdict.resumable) throw new HelmxError(verdict.code, verdict.reason, 409)
    assert.equal(verdict.kind, 'workflow')
    const { entries } = verdict.journal
    // 回放命中会跳过 prepareAction，故必须在把 entries 交给引擎发布节点和响应脚本前拒绝整段前缀。
    if (!detail.pin || !detail.manifest || !detail.target || !Array.isArray(detail.ceiling)) {
      throw new HelmxError('contract_mismatch', 'Missing counter binding', 409)
    }
    const matches = entries.every(e => e.scopePath === 'root' && e.scopeCallIndex === 0 && e.index === 0 && e.key === expectedKey)
    if (!matches || detail.id !== run.id || verdict.script !== script ||
        resourceKey(requested) !== resourceKey(detail.target) || resourceKey(detail.target) !== resourceKey(target)) {
      throw new HelmxError('request_conflict', 'Run, script or target changed', 409)
    }
    const [intent, terminal] = entries
    if (entries.length !== 2 || intent?.type !== 'action_started' || terminal?.type !== 'action' || !terminal.ok) {
      throw new HelmxError('request_conflict', 'Expected exactly one completed counter receipt', 409)
    }
    check(detail, 'read')
    assertPin(detail.pin, pinAction(detail.manifest))
    validateOrThrow(detail.manifest.outputSchema, terminal.result, 'Invalid pinned output', 'contract_mismatch', 409)
    calls.engine++
    return runWorkflow({ runId: run.id, script: verdict.script, host: host(detail), journal: { entries, inPlaceResume: true } })
  }
  return { calls, journalPath, policy, start, reopen, resume }
}

test('撤写保读后重开运行时，原位回放只交付一次计数结果，同一运行禁止改换目标', async t => {
  const wf = await experiment(t)
  const first = await wf.start()
  assert.equal(first.status, 'killed', first.error)
  assert.equal(first.value, undefined)
  const before = readFileSync(wf.journalPath, 'utf8')
  for (const actor of actors) wf.policy.grant(actor, target, 'viewer')
  await wf.reopen()
  await assertRejectsCode(() => wf.resume({ ...target, id: 'beta' }), 'request_conflict', 409)
  const replay = await wf.resume()
  assert.equal(replay.status, 'completed', replay.error)
  assert.deepEqual(replay.value, { delivered: 1 })
  assert.equal(replay.replayedCount, 1)
  assert.equal(replay.nodes[0]?.cached, true)
  assert.deepEqual(wf.calls, { engine: 2, prepare: 1, handler: 1 })
  assert.equal(readFileSync(wf.journalPath, 'utf8'), before)
})

test('撤销资源读取权或同版契约漂移时，恢复器不向 DSL 交付账本，不派发新写入', async t => {
  const wf = await experiment(t)
  assert.equal((await wf.start()).status, 'killed')
  const before = readFileSync(wf.journalPath, 'utf8')
  wf.policy.grant('owner', target, 'none')
  await wf.reopen()
  await assertRejectsCode(wf.resume, 'resource_forbidden', 403)
  wf.policy.grant('owner', target, 'editor')
  await wf.reopen(true)
  await assertRejectsCode(wf.resume, 'contract_mismatch', 409)
  assert.deepEqual(wf.calls, { engine: 1, prepare: 1, handler: 1 })
  assert.equal(readFileSync(wf.journalPath, 'utf8'), before)
})

test('重启后仍受原委托上限约束，只有写入委托时不能交付已持久化的计数', async t => {
  const wf = await experiment(t)
  assert.equal((await wf.start({ ceiling: ['write'] })).status, 'killed')
  await wf.reopen()
  await assertRejectsCode(wf.resume, 'resource_forbidden', 403)
  assert.deepEqual(wf.calls, { engine: 1, prepare: 1, handler: 1 })
})

test('持久结果违反原输出契约时停止交付，保留损坏的证据', async t => {
  const wf = await experiment(t)
  assert.equal((await wf.start()).status, 'killed')
  await wf.reopen()
  const damaged = readJournal(wf.journalPath).entries
  const terminal = damaged[1]
  assert.ok(terminal?.type === 'action' && terminal.ok)
  terminal.result = { count: 'invalid' }
  writeFileSync(wf.journalPath, damaged.map(entry => JSON.stringify(entry) + '\n').join(''))
  await assertRejectsCode(wf.resume, 'contract_mismatch', 409)
  assert.deepEqual(readJournal(wf.journalPath).entries, damaged)
  assert.deepEqual(wf.calls, { engine: 1, prepare: 1, handler: 1 })
})

test('脚本声明幂等不能提升重试权限，真实写入后终态落盘失败由恢复器阻断', async t => {
  const wf = await experiment(t)
  const first = await wf.start({ loseTerminal: true })
  assert.equal(first.status, 'failed')
  assert.match(first.error ?? '', /workflow_action_uncertain/)
  await wf.reopen()
  const journal = readJournal(wf.journalPath)
  assert.equal(journal.actionUncertain, true)
  assert.deepEqual(journal.entries.map(e => e.type), ['action_started'])
  await assertRejectsCode(wf.resume, 'workflow_action_uncertain', 409)
  assert.deepEqual(readJournal(wf.journalPath), journal)
  assert.deepEqual(wf.calls, { engine: 1, prepare: 1, handler: 1 })
})

for (const denied of ['委托上限', '原主体当前权限', '意图落盘后执行主体撤权'] as const) {
  test(`新写入受${denied}限制，处理器零调用`, async t => {
    const wf = await experiment(t)
    if (denied === '原主体当前权限') wf.policy.grant('owner', target, 'viewer')
    const late = denied === '意图落盘后执行主体撤权'
    const result = await wf.start({
      ceiling: denied === '委托上限' ? ['read'] : undefined,
      afterIntent: late ? () => wf.policy.grant('executor', target, 'viewer') : undefined,
    })
    assert.equal(result.status, 'failed')
    assert.match(result.error ?? '', /Resource operation denied/)
    assert.deepEqual(wf.calls, { engine: 1, prepare: 1, handler: 0 })
    const journal = readJournal(wf.journalPath)
    assert.deepEqual(journal.entries.map(e => e.type), late ? ['action_started', 'action'] : ['action'])
    assert.equal(journal.actionUncertain, late)
  })
}
