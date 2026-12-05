/**
 * Unit & service tests for `builtin:workflow.switch_model` / `workflow_switch_model`,
 * same-runId in-place subagent restart, thinkingLevel real projection, and child-abort run cancellation.
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { HelmxError, type ConversationSummary } from '@helmx/protocol'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { switchWorkflowModel, type SwitchModelHostPorts, type SwitchModelRunPorts } from '../src/workflow/switch-model.js'
import { WorkflowService, createMemoryKvStore, type WorkflowServiceHost } from '../src/workflow/runs/index.js'

const T = { timeout: 60_000 } as const

function makeConv(overrides: Partial<ConversationSummary> & { id: number }): ConversationSummary {
  return {
    title: `Conv #${overrides.id}`,
    profileId: 'assistant',
    model: 'openai/gpt-5',
    thinkingLevel: 'low',
    nodeId: 'local',
    cwd: '/repo',
    status: 'working',
    tags: [],
    unread: false,
    pinned: false,
    ownedBy: 'helmx',
    createdAt: 1000,
    updatedAt: 1000,
    completionSeq: 0,
    stateChangeSeq: 1,
    ...overrides,
  }
}

describe('switchWorkflowModel contract', T, () => {
  it('supports live hot-switch on running subagent, idle update on settled subagent, and rejects invalid/out-of-scope/ask_pending calls', T, async () => {
    const convs = new Map<number, ConversationSummary>([
      [1, makeConv({ id: 1, ownedBy: 'human', status: 'idle' })],
      [10, makeConv({ id: 10, parentConversationId: 1, model: 'openai/gpt-5', thinkingLevel: 'low', status: 'working' })],
      [2, makeConv({ id: 2, ownedBy: 'human', status: 'idle' })],
    ])
    const runs = new Map<string, WorkflowRunSummary>([
      [
        'wf_sub_1',
        {
          id: 'wf_sub_1',
          kind: 'subagent',
          name: 'worker-a',
          conversationId: 1,
          status: 'running',
          createdAt: 1000,
          updatedAt: 1000,
          execution: { conversationId: 10, nodeId: 'local' },
          nodes: [{ id: 'subagent-0', kind: 'agent', status: 'running', conversationId: 10, model: 'openai/gpt-5', thinkingLevel: 'low' }],
        },
      ],
    ])
    const synced: Array<{ runId: string; nodeId: string; model: string; thinkingLevel?: string }> = []
    let pendingAskOn10 = false

    const ports: SwitchModelHostPorts & SwitchModelRunPorts = {
      getRun: (id) => {
        const found = runs.get(id)
        if (!found) throw new HelmxError('not_found', `not found ${id}`, 404)
        return found
      },
      isConversationCancelling: () => false,
      syncNodeModel: async (runId, nodeId, spec) => {
        synced.push({ runId, nodeId, ...spec })
      },
      restartActiveSubagent: async () => {
        throw new Error('unexpected restart call')
      },
      getConversation: (id) => {
        const c = convs.get(id)
        if (!c) throw new HelmxError('not_found', `not found ${id}`, 404)
        return c
      },
      getConversationOwnership: (id) => (convs.get(id)?.ownedBy === 'human' ? 'human' : 'helmx'),
      updateConversationGuarded: async (id, patch, guard) => {
        if (guard?.rejectIfPendingAsk === true && id === 10 && pendingAskOn10) {
          throw new HelmxError('ask_pending', `Cannot mutate conversation ${id} while an ask is pending`, 409)
        }
        const cur = convs.get(id)!
        const next: ConversationSummary = {
          ...cur,
          ...(patch.model !== undefined ? { model: patch.model } : {}),
          ...(patch.thinkingLevel !== undefined ? { thinkingLevel: patch.thinkingLevel } : {}),
        }
        convs.set(id, next)
        return next
      },
    }

    // 1. Live hot-switch on running subagent
    const live = await switchWorkflowModel(
      ports,
      { runId: 'wf_sub_1', model: 'anthropic/claude-opus-4-5', effort: 'high' },
      { conversationId: 1 },
    )
    assert.deepEqual(live, {
      switched: true,
      runId: 'wf_sub_1',
      nodeId: 'subagent-0',
      conversationId: 10,
      model: 'anthropic/claude-opus-4-5',
      effort: 'high',
      appliedMode: 'live',
    })
    assert.deepEqual(synced[0], {
      runId: 'wf_sub_1',
      nodeId: 'subagent-0',
      model: 'anthropic/claude-opus-4-5',
      thinkingLevel: 'high',
    })

    // 2. prompt without restart: true -> 400 validation_error
    await assert.rejects(
      () => switchWorkflowModel(ports, { runId: 'wf_sub_1', model: 'openai/gpt-5', prompt: 'hi' }, { conversationId: 1 }),
      (e: unknown) => e instanceof HelmxError && e.code === 'validation_error' && e.status === 400,
    )

    // 3. Cross-tree caller -> 403 switch_model_out_of_scope
    await assert.rejects(
      () => switchWorkflowModel(ports, { runId: 'wf_sub_1', model: 'openai/gpt-5' }, { conversationId: 2 }),
      (e: unknown) => e instanceof HelmxError && e.code === 'switch_model_out_of_scope' && e.status === 403,
    )

    // 4. Pending ask -> atomic 409 ask_pending
    pendingAskOn10 = true
    await assert.rejects(
      () => switchWorkflowModel(ports, { runId: 'wf_sub_1', model: 'openai/gpt-5.2' }, { conversationId: 1 }),
      (e: unknown) => e instanceof HelmxError && e.code === 'ask_pending' && e.status === 409,
    )
    pendingAskOn10 = false

    // 5. Settled subagent supports idle update (off thinkingLevel normalized to undefined) and rejects restart: true
    runs.set('wf_sub_1', { ...runs.get('wf_sub_1')!, status: 'failed' })
    const idle = await switchWorkflowModel(
      ports,
      { runId: 'wf_sub_1', model: 'openai/gpt-5-mini', effort: 'off' },
      { conversationId: 1 },
    )
    assert.deepEqual(idle, {
      switched: true,
      runId: 'wf_sub_1',
      nodeId: 'subagent-0',
      conversationId: 10,
      model: 'openai/gpt-5-mini',
      appliedMode: 'idle',
    })
    await assert.rejects(
      () => switchWorkflowModel(ports, { runId: 'wf_sub_1', model: 'openai/gpt-5', restart: true }, { conversationId: 1 }),
      (e: unknown) => e instanceof HelmxError && e.code === 'switch_model_run_not_running' && e.status === 409,
    )
  })

  it('supports DSL workflow running native agent node hot-switch by nodeId or unique auto-match, and rejects restart/ambiguous/external', T, async () => {
    const convs = new Map<number, ConversationSummary>([
      [1, makeConv({ id: 1, ownedBy: 'human', status: 'idle' })],
      [21, makeConv({ id: 21, parentConversationId: 1, model: 'openai/gpt-5', thinkingLevel: 'medium', status: 'working' })],
      [22, makeConv({ id: 22, parentConversationId: 1, model: 'openai/gpt-5', thinkingLevel: 'low', status: 'working' })],
    ])
    const run: WorkflowRunSummary = {
      id: 'wf_dsl_1',
      kind: 'workflow',
      name: 'pipeline',
      conversationId: 1,
      status: 'running',
      createdAt: 1000,
      updatedAt: 1000,
      nodes: [
        { id: 'n1', kind: 'agent', label: 'audit-a', status: 'running', conversationId: 21 },
        { id: 'n2', kind: 'agent', label: 'audit-b', status: 'running', conversationId: 22 },
        { id: 'ext', kind: 'agent', label: 'ext-runner', status: 'running', executionId: 'ext-1' },
      ],
    }

    const ports: SwitchModelHostPorts & SwitchModelRunPorts = {
      getRun: () => run,
      isConversationCancelling: () => false,
      syncNodeModel: async () => {},
      restartActiveSubagent: async () => {
        throw new Error('unexpected')
      },
      getConversation: (id) => convs.get(id)!,
      getConversationOwnership: (id) => (convs.get(id)?.ownedBy === 'human' ? 'human' : 'helmx'),
      updateConversationGuarded: async (id, patch) => {
        const next = {
          ...convs.get(id)!,
          ...(patch.model !== undefined ? { model: patch.model } : {}),
          ...(patch.thinkingLevel !== undefined ? { thinkingLevel: patch.thinkingLevel } : {}),
        }
        convs.set(id, next)
        return next
      },
    }

    // Ambiguous without nodeId -> 409
    await assert.rejects(
      () => switchWorkflowModel(ports, { runId: 'wf_dsl_1', model: 'anthropic/claude-sonnet-4-5' }, { conversationId: 1 }),
      (e: unknown) => e instanceof HelmxError && e.code === 'switch_model_ambiguous_target' && e.status === 409,
    )

    // Explicit nodeId -> live hot-switch succeeds
    const res = await switchWorkflowModel(
      ports,
      { runId: 'wf_dsl_1', nodeId: 'n2', model: 'anthropic/claude-opus-4-5', effort: 'max' },
      { conversationId: 1 },
    )
    assert.deepEqual(res, {
      switched: true,
      runId: 'wf_dsl_1',
      nodeId: 'n2',
      conversationId: 22,
      model: 'anthropic/claude-opus-4-5',
      effort: 'max',
      appliedMode: 'live',
    })

    // External runtime -> 400 switch_model_unsupported_target
    await assert.rejects(
      () => switchWorkflowModel(ports, { runId: 'wf_dsl_1', nodeId: 'ext', model: 'openai/gpt-5' }, { conversationId: 1 }),
      (e: unknown) => e instanceof HelmxError && e.code === 'switch_model_unsupported_target' && e.status === 400,
    )

    // DSL restart: true -> 400 switch_model_restart_unsupported
    await assert.rejects(
      () => switchWorkflowModel(ports, { runId: 'wf_dsl_1', nodeId: 'n1', model: 'openai/gpt-5', restart: true }, { conversationId: 1 }),
      (e: unknown) => e instanceof HelmxError && e.code === 'switch_model_restart_unsupported' && e.status === 400,
    )
  })
})

describe('WorkflowService same-runId in-place subagent restart & thinkingLevel projection', T, () => {
  it('restarts running subagent in place under the same runId without spurious abort report and delivers final result on new model', T, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'helmx-wf-swm-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }), { timeout: 60_000 })

    const convs = new Map<number, ConversationSummary>([
      [1, makeConv({ id: 1, ownedBy: 'human', status: 'idle' })],
      [101, makeConv({ id: 101, parentConversationId: 1, model: 'openai/gpt-5', thinkingLevel: 'low', status: 'working' })],
    ])
    const reports: Array<{ runId: string; status: string; result: unknown }> = []
    let spawnCount = 0
    let firstTurnAborted = false
    let firstTurnRelease!: () => void
    const firstTurnGate = new Promise<void>((r) => {
      firstTurnRelease = r
    })
    let secondTurnPrompt: string | undefined
    let secondTurnModel: string | undefined

    const host: WorkflowServiceHost = {
      listActions: () => [],
      invokeAction: async () => ({}),
      emitEvent: () => {},
      getConversation: (id) => {
        const c = convs.get(id)
        if (!c) throw new HelmxError('not_found', `not found ${id}`, 404)
        return c
      },
      abortConversationGuarded: async () => {
        firstTurnAborted = true
        firstTurnRelease()
      },
      onBackgroundAgentSettled: (summary) => {
        reports.push({ runId: summary.id, status: summary.status, result: summary.result })
      },
      spawnAgent: async (req) => {
        spawnCount += 1
        req.onResolved?.({ conversationId: 101, nodeId: 'local', effectiveCwd: '/repo' })
        if (spawnCount === 1) {
          await firstTurnGate
          if (req.signal?.aborted || firstTurnAborted) {
            throw new HelmxError('aborted', 'turn aborted for model switch', 499)
          }
          return 'first-unexpected'
        }
        secondTurnPrompt = req.prompt
        secondTurnModel = req.model
        return 'completed-on-new-model'
      },
    }

    const svc = new WorkflowService({ dataDir: dir, kv: createMemoryKvStore(), host })
    t.after(async () => svc.close(), { timeout: 60_000 })

    const started = await svc.startBackgroundAgent({
      parentConversationId: 1,
      prompt: 'initial task',
      model: 'openai/gpt-5',
      effort: 'low',
    })
    const runId = started.run.id
    assert.equal(started.run.nodes?.[0]?.model, 'openai/gpt-5')
    assert.equal(started.run.nodes?.[0]?.thinkingLevel, 'low')

    // Trigger same-runId in-place restart via switchWorkflowModel
    const switched = await switchWorkflowModel(
      {
        getRun: (id) => svc.getRun(id),
        isConversationCancelling: (id) => svc.isConversationCancelling(id),
        syncNodeModel: (id, nodeId, spec) => svc.syncNodeModel(id, nodeId, spec),
        restartActiveSubagent: (id, opts) => svc.restartActiveSubagent(id, opts),
        getConversation: (id) => convs.get(id)!,
        getConversationOwnership: (id) => (convs.get(id)?.ownedBy === 'human' ? 'human' : 'helmx'),
        updateConversationGuarded: async (id, patch) => {
          const next = {
            ...convs.get(id)!,
            ...(patch.model !== undefined ? { model: patch.model } : {}),
            ...(patch.thinkingLevel !== undefined ? { thinkingLevel: patch.thinkingLevel } : {}),
          }
          convs.set(id, next)
          return next
        },
      },
      {
        runId,
        model: 'anthropic/claude-opus-4-5',
        effort: 'high',
        restart: true,
        prompt: 'continue with opus',
      },
      { conversationId: 1 },
    )

    assert.equal(switched.runId, runId, 'must stay under the exact same runId')
    assert.equal(switched.appliedMode, 'restarted')
    assert.equal(switched.attempt, 2)
    assert.equal(switched.model, 'anthropic/claude-opus-4-5')
    assert.equal(switched.effort, 'high')

    await svc.wait(runId)
    const terminal = svc.getRun(runId)
    assert.equal(terminal.status, 'completed')
    assert.equal(terminal.result, 'completed-on-new-model')
    assert.equal(terminal.nodes?.[0]?.attempt, 2)
    assert.equal(terminal.nodes?.[0]?.model, 'anthropic/claude-opus-4-5')
    assert.equal(terminal.nodes?.[0]?.thinkingLevel, 'high')
    assert.equal(secondTurnPrompt, 'continue with opus')
    assert.equal(secondTurnModel, 'anthropic/claude-opus-4-5')
    assert.equal(reports.length, 1, 'must deliver exactly one final report (no spurious abort report)')
    assert.equal(reports[0]!.runId, runId)
    assert.equal(reports[0]!.status, 'completed')
  })
})
