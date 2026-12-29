/**
 * `builtin:workflow.switch_model` 契约与同 runId 原地重启（restart: true）及 thinkingLevel 投影测试。
 */
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { HelmxError, type ConversationSummary } from '@helmx/protocol'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { switchWorkflowModel, type SwitchModelHostPorts, type SwitchModelRunPorts } from '../src/workflow/switch-model.js'
import { WorkflowService, createMemoryKvStore, type RunHeader } from '../src/workflow/runs/index.js'
import { assertRejectsCode, deferred, makeConversationSummary, useTempDir } from './helpers/plugin-test-env.js'
import { makeWorkflowServiceHost, readRunDetail } from './helpers/workflow-plugin-host-harness.js'

const makeConv = (over: Partial<ConversationSummary> & { id: number }): ConversationSummary =>
  makeConversationSummary({ model: 'openai/gpt-5', thinkingLevel: 'low', nodeId: 'local', cwd: '/repo', status: 'working', ownedBy: 'helmx', createdAt: 1000, updatedAt: 1000, ...over })

function makePorts(
  convs: Map<number, ConversationSummary>,
  opts: Partial<SwitchModelHostPorts & SwitchModelRunPorts> & { pendingAskIds?: Set<number> } = {},
): SwitchModelHostPorts & SwitchModelRunPorts {
  return {
    getRun: () => { throw new HelmxError('not_found', 'not found', 404) },
    isConversationCancelling: () => false,
    syncNodeModel: async () => {},
    restartActiveSubagent: async () => { throw new Error('unexpected restart') },
    getConversation: (id) => {
      const c = convs.get(id)
      if (!c) throw new HelmxError('not_found', `not found ${id}`, 404)
      return c
    },
    getConversationOwnership: (id) => (convs.get(id)?.ownedBy === 'human' ? 'human' : 'helmx'),
    updateConversationGuarded: async (id, patch, guard) => {
      assert.equal(guard?.expectedOwnership, 'helmx')
      if (guard?.rejectIfPendingAsk === true && opts.pendingAskIds?.has(id)) {
        throw new HelmxError('ask_pending', `ask pending on ${id}`, 409)
      }
      const next = { ...convs.get(id)!, ...(patch.model !== undefined ? { model: patch.model ?? '' } : {}), ...(patch.thinkingLevel !== undefined ? { thinkingLevel: patch.thinkingLevel ?? '' } : {}) }
      convs.set(id, next)
      return next
    },
    ...opts,
  }
}

describe('switchWorkflowModel contract', () => {
  it('handles cross-tree live/idle switches and rejects self-restart, invalid, ask_pending, and settled restart', async () => {
    const convs = new Map<number, ConversationSummary>([
      [1, makeConv({ id: 1, ownedBy: 'human', status: 'idle' })],
      [10, makeConv({ id: 10, parentConversationId: 1 })],
      [2, makeConv({ id: 2, ownedBy: 'human', status: 'idle' })],
    ])
    const runs = new Map<string, WorkflowRunSummary>([[
      'wf_sub_1',
      {
        id: 'wf_sub_1', kind: 'subagent', name: 'worker-a', conversationId: 1, status: 'running', createdAt: 1000, updatedAt: 1000,
        nodes: [{ id: 'subagent-0', kind: 'agent', status: 'running', conversationId: 10, model: 'openai/gpt-5', thinkingLevel: 'low' }],
      },
    ]])
    const synced: Array<{ runId: string; nodeId: string; model: string; thinkingLevel?: string }> = []
    const pendingAskIds = new Set<number>()
    const ports = makePorts(convs, {
      pendingAskIds,
      getRun: (id) => { const r = runs.get(id); if (!r) throw new HelmxError('not_found', id, 404); return r },
      syncNodeModel: async (runId, nodeId, spec) => { synced.push({ runId, nodeId, ...spec }) },
    })

    assert.deepEqual(
      await switchWorkflowModel(ports, { runId: 'wf_sub_1', model: 'anthropic/claude-opus-4-5', effort: 'high' }, { conversationId: 1 }),
      { switched: true, runId: 'wf_sub_1', nodeId: 'subagent-0', conversationId: 10, model: 'anthropic/claude-opus-4-5', effort: 'high', appliedMode: 'live' },
    )
    assert.deepEqual(synced[0], { runId: 'wf_sub_1', nodeId: 'subagent-0', model: 'anthropic/claude-opus-4-5', thinkingLevel: 'high' })

    await assertRejectsCode(() => switchWorkflowModel(ports, { runId: 'wf_sub_1', model: 'openai/gpt-5', prompt: 'hi' }, { conversationId: 1 }), 'validation_error', 400)
    const switched = await switchWorkflowModel(ports, { runId: 'wf_sub_1', model: 'openai/gpt-5' }, { conversationId: 2 })
    assert.deepEqual([switched.appliedMode, switched.conversationId], ['live', 10])
    await assertRejectsCode(() => switchWorkflowModel(ports, { runId: 'wf_sub_1', model: 'openai/gpt-5', restart: true }, { conversationId: 10 }), 'self_mutation_forbidden', 409)
    pendingAskIds.add(10)
    await assertRejectsCode(() => switchWorkflowModel(ports, { runId: 'wf_sub_1', model: 'openai/gpt-5.2' }, { conversationId: 1 }), 'ask_pending', 409)
    runs.set('wf_sub_1', { ...runs.get('wf_sub_1')!, status: 'failed' })
    await assertRejectsCode(() => switchWorkflowModel(ports, { runId: 'wf_sub_1', model: 'openai/gpt-5-mini' }, {}), 'ask_pending', 409)
    pendingAskIds.clear()
    assert.deepEqual(
      await switchWorkflowModel(ports, { runId: 'wf_sub_1', model: 'openai/gpt-5-mini', effort: 'off' }, { conversationId: 1 }),
      { switched: true, runId: 'wf_sub_1', nodeId: 'subagent-0', conversationId: 10, model: 'openai/gpt-5-mini', appliedMode: 'idle' },
    )
    await assertRejectsCode(() => switchWorkflowModel(ports, { runId: 'wf_sub_1', model: 'openai/gpt-5', restart: true }, { conversationId: 1 }), 'switch_model_run_not_running', 409)
  })

  it('handles DSL workflow nodeId hot-switch and rejects ambiguous, external, and restart', async () => {
    const convs = new Map<number, ConversationSummary>([
      [1, makeConv({ id: 1, ownedBy: 'human', status: 'idle' })],
      [21, makeConv({ id: 21, parentConversationId: 1, thinkingLevel: 'medium' })],
      [22, makeConv({ id: 22, parentConversationId: 1 })],
    ])
    const run: WorkflowRunSummary = {
      id: 'wf_dsl_1', kind: 'workflow', name: 'pipeline', conversationId: 1, status: 'running', createdAt: 1000, updatedAt: 1000,
      nodes: [
        { id: 'n1', kind: 'agent', label: 'audit-a', status: 'running', conversationId: 21 },
        { id: 'n2', kind: 'agent', label: 'audit-b', status: 'running', conversationId: 22 },
        { id: 'ext', kind: 'agent', label: 'ext-runner', status: 'running', executionId: 'ext-1' },
      ],
    }
    const ports = makePorts(convs, { getRun: () => run })
    await assertRejectsCode(() => switchWorkflowModel(ports, { runId: 'wf_dsl_1', model: 'anthropic/claude-sonnet-4-5' }, { conversationId: 1 }), 'switch_model_ambiguous_target', 409)
    assert.deepEqual(
      await switchWorkflowModel(ports, { runId: 'wf_dsl_1', nodeId: 'n2', model: 'anthropic/claude-opus-4-5', effort: 'max' }, { conversationId: 1 }),
      { switched: true, runId: 'wf_dsl_1', nodeId: 'n2', conversationId: 22, model: 'anthropic/claude-opus-4-5', effort: 'max', appliedMode: 'live' },
    )
    await assertRejectsCode(() => switchWorkflowModel(ports, { runId: 'wf_dsl_1', nodeId: 'ext', model: 'openai/gpt-5' }, { conversationId: 1 }), 'switch_model_unsupported_target', 400)
    await assertRejectsCode(() => switchWorkflowModel(ports, { runId: 'wf_dsl_1', nodeId: 'n1', model: 'openai/gpt-5', restart: true }, { conversationId: 1 }), 'switch_model_restart_unsupported', 400)
  })
})

describe('WorkflowService same-runId in-place subagent restart & thinkingLevel projection', () => {
  it('restarts running subagent in place under the same runId with single final report on new model', async (t) => {
    const convs = new Map<number, ConversationSummary>([
      [1, makeConv({ id: 1, ownedBy: 'human', status: 'idle' })],
      [101, makeConv({ id: 101, parentConversationId: 1 })],
    ])
    const reports: WorkflowRunSummary[] = []
    const settledModels: unknown[] = []
    const updates: WorkflowRunSummary[] = []
    const firstTurnGate = deferred<void>()
    const settling = deferred<void>()
    const releaseSettlement = deferred<void>()
    let spawnCount = 0
    let staleResolution: (() => void) | undefined
    let firstTurnAborted = false
    let secondTurn: { prompt?: string; model?: string } = {}

    const svc = new WorkflowService({
      dataDir: useTempDir(t, 'helmx-wf-swm-'),
      kv: createMemoryKvStore(),
      host: makeWorkflowServiceHost({
        getConversation: (id) => { const c = convs.get(id); if (!c) throw new HelmxError('not_found', `${id}`, 404); return c },
        abortConversationGuarded: async () => { firstTurnAborted = true; firstTurnGate.resolve() },
        emitEvent: (_type, payload) => { updates.push((payload as { run: WorkflowRunSummary }).run) },
        onRunSettled: async () => { settling.resolve(); await releaseSettlement.promise },
        onBackgroundAgentSettled: (s, info) => { reports.push(s); settledModels.push(info.settledModel) },
        spawnAgent: async (req) => {
          spawnCount += 1
          req.onResolved?.({ conversationId: 101, nodeId: 'local', effectiveCwd: '/repo' })
          if (spawnCount === 1) {
            staleResolution = () => req.onResolved?.({ conversationId: 101, nodeId: 'stale', effectiveCwd: '/old' })
            await firstTurnGate.promise
            if (req.signal?.aborted || firstTurnAborted) throw new HelmxError('aborted', 'model switch', 499)
            return 'first-unexpected'
          }
          staleResolution?.()
          secondTurn = { prompt: req.prompt, model: req.model }
          return 'completed-on-new-model'
        },
      }),
    })
    t.onTestFinished(async () => { firstTurnGate.resolve(); releaseSettlement.resolve(); await svc.close() })

    const started = await svc.startBackgroundAgent({ parentConversationId: 1, prompt: 'initial task', model: 'openai/gpt-5', effort: 'low' })
    const runId = started.run.id
    assert.deepEqual([started.run.nodes?.[0]?.model, started.run.nodes?.[0]?.thinkingLevel], ['openai/gpt-5', 'low'])

    const ports = makePorts(convs, {
      getRun: (id) => svc.getRun(id),
      isConversationCancelling: (id) => svc.isConversationCancelling(id),
      syncNodeModel: (id, nodeId, spec) => svc.syncNodeModel(id, nodeId, spec),
      restartActiveSubagent: (id, opts) => svc.restartActiveSubagent(id, opts),
    })
    const switching = switchWorkflowModel(ports,
      { runId, model: 'anthropic/claude-opus-4-5', effort: 'high', restart: true, prompt: 'continue with opus' },
      { conversationId: 1 },
    )
    await assertRejectsCode(() => switchWorkflowModel(ports, { runId, model: 'openai/gpt-5', restart: true }, { conversationId: 1 }),
      'switch_model_restart_in_progress', 409)
    const switched = await switching
    assert.deepEqual([switched.runId, switched.appliedMode, switched.attempt, switched.model, switched.effort], [runId, 'restarted', 2, 'anthropic/claude-opus-4-5', 'high'])

    await settling.promise
    const terminal = svc.getRun(runId)
    assert.deepEqual([terminal.status, terminal.result, terminal.nodes?.[0]?.attempt, terminal.nodes?.[0]?.model, terminal.nodes?.[0]?.thinkingLevel], ['completed', 'completed-on-new-model', 2, 'anthropic/claude-opus-4-5', 'high'])
    assert.equal(terminal.nodes?.[0]?.effectiveCwd, '/repo', '旧尝试迟到的 onResolved 不得覆盖新尝试')
    assert.deepEqual(secondTurn, { prompt: 'continue with opus', model: 'anthropic/claude-opus-4-5' })
    const idleSwitch = await switchWorkflowModel(ports, { runId, model: 'openai/gpt-5-mini', effort: 'off' }, { conversationId: 1 })
    assert.equal(idleSwitch.appliedMode, 'idle')
    releaseSettlement.resolve()
    assert.equal(await svc.wait(runId), 'completed-on-new-model')
    assert.equal(reports.length, 1)
    assert.deepEqual(settledModels, [{ model: switched.model, thinkingLevel: switched.effort }])
    const final = svc.getRun(runId)
    for (const view of [final, reports[0], updates.at(-1)]) {
      assert.deepEqual([view?.id, view?.status, view?.result, view?.nodes?.[0]?.model, view?.nodes?.[0]?.thinkingLevel], [
        runId, 'completed', 'completed-on-new-model', idleSwitch.model, undefined,
      ])
    }
  })
})

it('保留 DSL 节点切换后的模型和关闭的推理等级，后续 Gate 及结算共享同一状态', async (t) => {
  const dataDir = useTempDir(t, 'helmx-wf-dsl-model-')
  const kv = createMemoryKvStore<RunHeader>()
  const ready = deferred<void>()
  const triggerGate = deferred<void>()
  const gateReported = deferred<void>()
  const finish = deferred<void>()
  let child = makeConv({ id: 21, parentConversationId: 1 })
  const secret = 'TOP_SECRET_EXECUTION_PATH'
  const updates: WorkflowRunSummary[] = []
  const svc = new WorkflowService({
    dataDir, kv, redact: (text) => text.replaceAll(secret, '[REDACTED]'),
    host: makeWorkflowServiceHost({
      getConversation: (id) => id === child.id ? child : makeConv({ id }),
      emitEvent: (_type, payload) => { updates.push((payload as { run: WorkflowRunSummary }).run) },
      spawnAgent: async (request) => {
        request.onResolved?.({ conversationId: child.id, effectiveCwd: `/repo/${secret}` })
        ready.resolve()
        await triggerGate.promise
        request.onGateResult?.({ ok: true, output: `Gate passed ${secret}` })
        gateReported.resolve()
        await finish.promise
        return 'agent result'
      },
    }),
  })
  t.onTestFinished(async () => { triggerGate.resolve(); finish.resolve(); await svc.close() })

  const { id } = await svc.run({ conversationId: 1, script: `export const meta = { name: "${secret}", description: "d" }\nreturn await agent("work", { gate: "check" })` })
  await ready.promise
  const before = svc.getRun(id)
  assert.equal(before.nodes?.[0]?.thinkingLevel, 'low')
  child = { ...child, model: 'openai/gpt-5-mini', thinkingLevel: 'off' }
  await svc.syncNodeModel(id, 'agent-0', { model: child.model, thinkingLevel: child.thinkingLevel })
  const checkpoint = readRunDetail(dataDir, id).snapshotSeq
  assert.ok(checkpoint !== undefined && checkpoint > 1)
  assert.equal(kv.get(id)?.snapshotSeq, checkpoint)
  triggerGate.resolve()
  await gateReported.promise

  const live = svc.getRun(id)
  assert.deepEqual([live.nodes?.[0]?.model, live.nodes?.[0]?.thinkingLevel, live.nodes?.[0]?.gate?.output], [child.model, undefined, 'Gate passed [REDACTED]'])
  assert.equal(before.nodes?.[0]?.thinkingLevel, 'low')
  finish.resolve()
  assert.equal(await svc.wait(id), 'agent result')
  const final = svc.getRun(id)
  const persisted = readRunDetail(dataDir, id)
  assert.deepEqual(persisted.nodes, final.nodes)
  assert.deepEqual([final.nodes?.[0]?.model, final.nodes?.[0]?.thinkingLevel, final.nodes?.[0]?.gate?.ok], [child.model, undefined, true])
  for (const view of [before, live, final, updates, kv.get(id), persisted]) assert.ok(!JSON.stringify(view).includes(secret))
})
