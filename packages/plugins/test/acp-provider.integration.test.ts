/**
 * Kernel and full Hub integration tests for `builtin:acp` Phase 2A (first-class runtime model provider):
 * Covers Test Matrix T1–T7, T12–T14, T16–T22 plus strict location rule, `priority: 250` model-inheritance
 * target alignment, and `429 acp_nested_capacity_risk`.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { createHubHandler, MCP_META_TOOL_NAME } from '@helmx/hub-http'
import { HelmxError, type AgentSpawnRequest, type PluginDefinition } from '@helmx/protocol'
import {
  ACP_PLUGIN_ID,
  ACP_RUNTIME_DOC,
  ACP_SESSION_DOC,
  ACP_TURNS_DOC,
  ACP_WORKSPACE_HANDOFF_SECTION_ID,
  type AcpConversationBinding,
  type AcpTurnsSessionDoc,
} from '../src/acp.js'
import { openHubStack, withStack } from './helpers/acp-hub-stack.js'
import { assertRejectsCode, initGitRepo, waitFor } from './helpers/plugin-test-env.js'
import {
  FAKE_ACP_CLI_PATH,
  localizedBodyText,
  readAcpTrace as readStateEvents,
  readSessionDocRow,
  waitForConvIdle,
  writeSessionDocRow,
} from './helpers/acp-test-harness.js'

const waitTrace = (file: string, event: string, minCount = 1) =>
  waitFor(() => readStateEvents(file).filter((e) => e['event'] === event).length >= minCount, { timeoutMs: 10_000 })

describe('builtin:acp runtime model provider (T1–T7, T12–T14, T16–T22)', () => {
  test('T1: provider catalog projection, thinkingLevels, default fallback, hot refresh, stateless 409 rejection', () =>
    withStack('helmx-acp-t1-', async ({ kernel, rootDir, save }) => {
      const stateFile = join(rootDir, 't1-state.json')
      const modelsChanged: unknown[] = []
      const unsub = kernel.events.subscribe((f) => { if (f.event.type === 'models.changed') modelsChanged.push(f.event) })
      const otherDir = join(rootDir, 'other-dir')
      mkdirSync(otherDir, { recursive: true })

      await save({ id: 'fake', defaultCwd: otherDir, env: { FAKE_ACP_STATE_FILE: stateFile }, selectedModels: [{ id: 'm1', displayName: 'Fake M1', thinkingOptionId: 'thought_level', supportedThinkingValues: ['low', 'high'] }] })
      await save({ id: 'bare', env: { FAKE_ACP_NO_MODELS: '1', FAKE_ACP_STATE_FILE: stateFile }, selectedModels: [] })

      const catalog = await kernel.models.listModels()
      const m1 = catalog.models.find((m) => m.provider === 'acp' && m.modelId === 'fake/m1')!
      assert.deepEqual([m1.available, m1.executionMode, m1.contextWindow, m1.defaultNodeId, m1.defaultCwd], [true, 'agent_turn', undefined, 'local', otherDir])
      assert.deepEqual(m1.turnTrace, { pluginId: ACP_PLUGIN_ID, liveDoc: ACP_RUNTIME_DOC, archiveDoc: ACP_TURNS_DOC })
      assert.deepEqual(catalog.thinkingLevels['acp/fake/m1'], ['off', 'low', 'high'])
      assert.equal(catalog.models.find((m) => m.provider === 'acp' && m.modelId === 'bare/default')?.executionMode, 'agent_turn')
      assert.ok(modelsChanged.length >= 2)

      await assertRejectsCode(() => kernel.conversations.completeConversationText({ model: 'acp/fake/m1', systemPrompt: 'Summarize', text: 'hello' }), 'acp_stateless_completion_unsupported', 409)
      assert.equal(readStateEvents(stateFile).length, 0)

      await kernel.plugins.invokeAction(ACP_PLUGIN_ID, 'remove', { id: 'bare' })
      assert.equal((await kernel.models.listModels()).models.find((m) => m.provider === 'acp' && m.modelId === 'bare/default'), undefined)
      unsub()
    }))

  test('T2: 2 turns on ACP with dynamic system prompt mutation reuse same acpSessionId, stream pure AssistantMessage, and never drift cwd', async () => {
    let tick = 0
    const mutator: PluginDefinition = {
      id: 'test:sys-mutator',
      definePlugin(ctx) {
        ctx.hook.onBeforeTurn((turn) => ({
          action: 'transform',
          value: { ...turn, sections: [...turn.sections.filter((s) => s.id !== 'test.dynamic'), { id: 'test.dynamic', text: `dynamic-system-tick-${++tick}` }] },
        }))
      },
    }
    await withStack('helmx-acp-t2-', async ({ kernel, rootDir, repoDir, rootConvId, save, getRuntime, getTurns }) => {
      const stateFile = join(rootDir, 't2-state.json')
      const otherCwd = join(rootDir, 'different-default-cwd')
      mkdirSync(otherCwd, { recursive: true })
      await save({ id: 'fake', defaultCwd: otherCwd, env: { FAKE_ACP_STATE_FILE: stateFile } })
      await kernel.conversations.updateConversation(rootConvId, { model: 'acp/fake/fake-model-1', thinkingLevel: 'high' })

      await kernel.conversations.submitInput(rootConvId, 'first message')
      assert.equal((await waitForConvIdle(kernel, rootConvId, 1)).status, 'done')
      await kernel.conversations.submitInput(rootConvId, 'second message')
      assert.equal((await waitForConvIdle(kernel, rootConvId, 2)).status, 'done')

      const evs = readStateEvents(stateFile)
      const news = evs.filter((e) => e['event'] === 'session/new')
      const prompts = evs.filter((e) => e['event'] === 'session/prompt')
      assert.equal(news.length, 1)
      assert.equal(news[0]!['cwd'], repoDir)
      assert.equal(prompts.length, 2)
      assert.equal(prompts[0]!['sessionId'], prompts[1]!['sessionId'])
      assert.equal(prompts[1]!['promptText'], 'second message')

      const assistants = (await kernel.conversations.getConversationDetail(rootConvId)).entries.filter((e) => e.kind === 'pi.assistant')
      assert.equal(assistants.length, 2)
      for (const entry of assistants) {
        const msg = entry.model?.[0] as { content?: Array<{ type: string; text?: string; thinking?: string }>; stopReason?: string; usage?: { totalTokens: number }; responseId?: string }
        assert.equal(msg.stopReason, 'stop')
        assert.ok(msg.content?.some((b) => b.type === 'thinking' && b.thinking?.includes('Analyzing')))
        assert.ok(msg.content?.some((b) => b.type === 'text' && b.text?.includes('echo=')))
        assert.equal(msg.content?.some((b) => b.type === 'toolCall'), false)
        assert.ok((msg.usage?.totalTokens ?? 0) > 0 && msg.responseId?.startsWith('acp_turn_'))
      }

      const turns = getTurns(rootConvId)!
      assert.equal('activeTurn' in turns, false)
      assert.equal(turns.turns.length, 2)
      assert.equal(turns.turns[0]!.toolSteps[0]!.toolName, 'read')
      assert.ok(turns.turns[0]!.assistantEntryId !== undefined)
      const rt = getRuntime(rootConvId)!
      assert.deepEqual([rt.processState, rt.activeTurn, rt.agentId], ['warm', null, 'fake'])
    }, { extraPlugins: [mutator] })
  })

  test('T3: cross-model switch LLM -> ACP (handoff) -> LLM (<=2 KiB workspace summary once, then zero injection)', async () => {
    const observed: Array<Array<{ id: string; text: string }>> = []
    const observer: PluginDefinition = {
      id: 'test:section-observer',
      definePlugin(ctx) {
        ctx.hook.onBeforeTurn((turn) => { observed.push(turn.sections.map((s) => ({ id: s.id, text: s.text }))); return { action: 'continue' } }, { priority: -200 })
      },
    }
    await withStack('helmx-acp-t3-', async ({ kernel, faux, rootDir, rootConvId, save }) => {
      const stateFile = join(rootDir, 't3-state.json')
      await save({ id: 'fake', env: { FAKE_ACP_STATE_FILE: stateFile } })
      faux.setResponses([fauxAssistantMessage('llm-reply-1'), fauxAssistantMessage('llm-reply-2'), fauxAssistantMessage('llm-reply-4-after-acp'), fauxAssistantMessage('llm-reply-5-no-repeat')])

      await kernel.conversations.submitInput(rootConvId, 'llm-user-1')
      await waitForConvIdle(kernel, rootConvId, 1)
      await kernel.conversations.submitInput(rootConvId, 'llm-user-2')
      await waitForConvIdle(kernel, rootConvId, 2)

      await kernel.conversations.updateConversation(rootConvId, { model: 'acp/fake/fake-model-1' })
      await kernel.conversations.submitInput(rootConvId, 'acp-turn-3-edit')
      await waitForConvIdle(kernel, rootConvId, 3)

      const prompts = readStateEvents(stateFile).filter((e) => e['event'] === 'session/prompt')
      assert.equal(prompts.length, 1)
      const p3 = String(prompts[0]!['promptText'])
      assert.ok(p3.includes('<conversation_history_handoff>') && p3.includes('llm-user-1') && p3.includes('llm-reply-2') && p3.includes('acp-turn-3-edit'))

      await kernel.conversations.updateConversation(rootConvId, { model: 'faux/faux-1' })
      await kernel.conversations.submitInput(rootConvId, 'llm-turn-4-check')
      assert.equal((await waitForConvIdle(kernel, rootConvId, 4)).status, 'done')
      await kernel.conversations.submitInput(rootConvId, 'llm-turn-5-next')
      await waitForConvIdle(kernel, rootConvId, 5)

      assert.equal(observed[2]!.find((s) => s.id === ACP_WORKSPACE_HANDOFF_SECTION_ID), undefined)
      const sec4 = observed[3]!.find((s) => s.id === ACP_WORKSPACE_HANDOFF_SECTION_ID)!
      assert.ok(sec4 !== undefined && Buffer.byteLength(sec4.text, 'utf8') <= 2048 && sec4.text.includes('read') && sec4.text.includes('README.md'))
      assert.equal(observed[4]!.find((s) => s.id === ACP_WORKSPACE_HANDOFF_SECTION_ID), undefined)
    }, { extraPlugins: [observer] })
  })

  test('T4: rewind invalidates non-system cursor, rebuilds fresh session/new, and prunes rewound acp_turns', () =>
    withStack('helmx-acp-t4-', async ({ kernel, rootDir, rootConvId, save, getTurns }) => {
      const stateFile = join(rootDir, 't4-state.json')
      await save({ id: 'fake', env: { FAKE_ACP_STATE_FILE: stateFile } })
      await kernel.conversations.updateConversation(rootConvId, { model: 'acp/fake/fake-model-1' })

      await kernel.conversations.submitInput(rootConvId, 'turn-1-alpha')
      await waitForConvIdle(kernel, rootConvId, 1)
      await kernel.conversations.submitInput(rootConvId, 'turn-2-beta')
      await waitForConvIdle(kernel, rootConvId, 2)

      const userEntries = (await kernel.conversations.getConversationDetail(rootConvId)).entries.filter((e) => Array.isArray(e.model) && (e.model[0] as { role?: string })?.role === 'user')
      await kernel.conversations.submitInput(rootConvId, 'turn-2-rewound-gamma', { replaceFromEntryId: Number(userEntries[1]!.id) })
      await waitForConvIdle(kernel, rootConvId, 3)

      const news = readStateEvents(stateFile).filter((e) => e['event'] === 'session/new')
      assert.equal(news.length, 2)
      assert.notEqual(news[0]!['sessionId'], news[1]!['sessionId'])
      assert.equal(getTurns(rootConvId)?.turns.length, 2)
    }))

  test('T5: unresumable evicted rebuild emits info notice; persisted inFlight=true crash recovery emits warning notice and resets inFlight=false', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'helmx-acp-t5-'))
    const [dataDir, repoDir, stateFile] = [join(rootDir, 'data'), join(rootDir, 'repo'), join(rootDir, 't5-state.json')]
    try {
      const stack1 = await openHubStack('helmx-acp-t5a-', { dataDir, repoDir })
      const convId = stack1.rootConvId
      try {
        await stack1.save({ id: 'unres', env: { FAKE_ACP_STATE_FILE: stateFile, FAKE_ACP_RESUMABLE: '0', FAKE_ACP_LOADABLE: '0' } })
        await stack1.kernel.conversations.updateConversation(convId, { model: 'acp/unres/fake-model-1' })
        await stack1.kernel.conversations.submitInput(convId, 'unres-turn-1')
        await waitForConvIdle(stack1.kernel, convId, 1)

        assert.equal(((await stack1.kernel.plugins.invokeAction(ACP_PLUGIN_ID, 'park', { agentId: 'unres' })) as { parkedProcesses: number }).parkedProcesses, 1)
        assert.equal(stack1.getRuntime(convId)?.processState, 'standby')

        await stack1.kernel.conversations.submitInput(convId, 'unres-turn-2')
        await waitForConvIdle(stack1.kernel, convId, 2)
        assert.equal(readStateEvents(stateFile).filter((e) => e['event'] === 'session/new').length, 2)
        assert.ok(stack1.notifications.some((n) => n.conversationId === convId && n.level === 'info' && localizedBodyText(n.body).includes('不支持跨进程恢复')))
      } finally {
        await stack1.close(true)
      }

      const persistedBefore = readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_SESSION_DOC, convId) as AcpConversationBinding
      assert.equal(persistedBefore.inFlight, false)
      writeSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_SESSION_DOC, convId, { ...persistedBefore, inFlight: true })

      const stack2 = await openHubStack('helmx-acp-t5b-', { dataDir, repoDir })
      try {
        const beforeSeq = stack2.kernel.conversations.getConversation(convId).completionSeq
        await stack2.kernel.conversations.submitInput(convId, 'after-crash-recovery')
        await waitForConvIdle(stack2.kernel, convId, beforeSeq + 1)
        const lastPrompt = String(readStateEvents(stateFile).filter((e) => e['event'] === 'session/prompt').at(-1)!['promptText'])
        assert.ok(lastPrompt.includes('<interruption_recovery>'))
        assert.ok(stack2.notifications.some((n) => n.conversationId === convId && n.level === 'warning' && localizedBodyText(n.body).includes('意外中断')))
      } finally {
        await stack2.close(true)
      }
      assert.equal((readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_SESSION_DOC, convId) as AcpConversationBinding).inFlight, false)
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
    }
  })

  test('T6: in-run steer relay keeps warm slot, followUp waits without cancel, promote triggers steer relay, and abortConversation hard-aborts', () =>
    withStack('helmx-acp-t6-', async ({ kernel, rootDir, dataDir, rootConvId, save, getRuntime, getTurns }) => {
      const stateFile = join(rootDir, 't6-state.json')
      await save({ id: 'gated', env: { FAKE_ACP_STATE_FILE: stateFile, FAKE_ACP_STEER_GATE_MODE: 'fast' } })
      await kernel.conversations.updateConversation(rootConvId, { model: 'acp/gated/fake-model-1' })

      const sub1 = await kernel.conversations.submitInput(rootConvId, 'turn-1-running')
      assert.equal(sub1.status, 'accepted')
      const wait1 = kernel.conversations.waitForInput(rootConvId, sub1.submissionId)
      await waitFor(() => getRuntime(rootConvId)?.activeTurn?.status === 'running' && (getRuntime(rootConvId)?.activeTurn?.toolSteps.length ?? 0) >= 1, { timeoutMs: 10_000 })
      assert.equal(readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_TURNS_DOC, rootConvId), undefined)
      await assertRejectsCode(() => kernel.plugins.invokeAction(ACP_PLUGIN_ID, 'remove', { id: 'gated' }), 'acp_agent_busy', 409)

      const followSub = await kernel.conversations.submitInput(rootConvId, 'queued-followup-after-steer', { whenBusy: 'followUp' })
      assert.equal(followSub.status, 'accepted')
      const waitFollow = kernel.conversations.waitForInput(rootConvId, followSub.submissionId)
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(readStateEvents(stateFile).filter((e) => e['event'] === 'session/cancel').length, 0)

      await kernel.conversations.submitInput(rootConvId, 'mid-turn-steer-pivot', { whenBusy: 'steer' })
      const res1 = await wait1
      assert.ok(res1.text.includes('PRE_STEER_PARTIAL_1') && res1.text.includes('mid-turn-steer-pivot'))
      assert.ok((await waitFollow).text.includes('queued-followup-after-steer'))

      const beforeSeq = kernel.conversations.getConversation(rootConvId).completionSeq
      await kernel.conversations.submitInput(rootConvId, 'next-normal-warm-turn')
      await waitForConvIdle(kernel, rootConvId, beforeSeq + 1)

      const evs = readStateEvents(stateFile)
      assert.equal(evs.filter((e) => e['event'] === 'session/new').length, 1)
      assert.equal(evs.filter((e) => e['event'] === 'session/cancel').length, 1)
      const prompts = evs.filter((e) => e['event'] === 'session/prompt')
      assert.equal(prompts.length, 4)
      assert.ok(String(prompts[1]!['promptText']).includes('<steered_turn_context>') && String(prompts[1]!['promptText']).includes('mid-turn-steer-pivot'))
      assert.deepEqual([prompts[2]!['promptText'], prompts[3]!['promptText']], ['queued-followup-after-steer', 'next-normal-warm-turn'])
      assert.equal(getTurns(rootConvId)!.turns[0]!.steeredInputs?.length, 1)
      assert.ok((getTurns(rootConvId)!.turns[0]!.steeredInputs![0]!.afterContentIndex ?? 0) > 0)

      // promoteQueuedInput triggers immediate steer relay
      const promoteFile = join(rootDir, 't6-promote.json')
      await save({ id: 'promote-agent', env: { FAKE_ACP_STATE_FILE: promoteFile, FAKE_ACP_STEER_GATE_MODE: 'fast' } })
      const convP = await kernel.conversations.createConversation({ title: 'promote-test', model: 'acp/promote-agent/fake-model-1' })
      const pSub1 = await kernel.conversations.submitInput(convP.id, 'promote-initial')
      assert.equal(pSub1.status, 'accepted')
      const pWait1 = kernel.conversations.waitForInput(convP.id, pSub1.submissionId)
      await waitTrace(promoteFile, 'session/prompt')
      const qFollow = await kernel.conversations.submitInput(convP.id, 'promoted-to-steer-now', { whenBusy: 'followUp' })
      assert.equal(qFollow.status, 'accepted')
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(readStateEvents(promoteFile).filter((e) => e['event'] === 'session/cancel').length, 0)
      assert.deepEqual(await kernel.conversations.promoteQueuedInput(convP.id, { submissionId: Number(qFollow.submissionId) }), { status: 'promoted' })
      assert.ok((await pWait1).text.includes('promoted-to-steer-now'))
      assert.equal(readStateEvents(promoteFile).filter((e) => e['event'] === 'session/new').length, 1)
      assert.equal(readStateEvents(promoteFile).filter((e) => e['event'] === 'session/cancel').length, 1)

      // Explicit abortConversation sends session/cancel
      const abortFile = join(rootDir, 't6-abort.json')
      await save({ id: 'hanging', env: { FAKE_ACP_STATE_FILE: abortFile, FAKE_ACP_HANG_MS: '8000' } })
      const conv2 = await kernel.conversations.createConversation({ title: 'abort-test', model: 'acp/hanging/fake-model-1' })
      await kernel.conversations.submitInput(conv2.id, 'hang-and-abort')
      await waitTrace(abortFile, 'session/prompt')
      await kernel.conversations.abortConversation(conv2.id)
      await waitFor(() => ['idle', 'done'].includes(kernel.conversations.getConversation(conv2.id).status), { timeoutMs: 10_000 })
      assert.ok(readStateEvents(abortFile).filter((e) => e['event'] === 'session/cancel').length >= 1)
    }))

  test('T7: side-effect non-replay guard stops auto-retry on post-dispatch crash; manual continue executes as new task', () =>
    withStack('helmx-acp-t7-', async ({ kernel, rootDir, rootConvId, save }) => {
      const stateFile = join(rootDir, 't7-state.json')
      await save({ id: 'crasher', env: { FAKE_ACP_STATE_FILE: stateFile, FAKE_ACP_CRASH_ON_PROMPT: '1', FAKE_ACP_CRASH_ONCE_FILE: join(rootDir, 't7-crash.flag') } })
      await kernel.conversations.updateConversation(rootConvId, { model: 'acp/crasher/fake-model-1' })

      await kernel.conversations.submitInput(rootConvId, 'do-side-effect')
      await waitFor(() => kernel.conversations.getConversation(rootConvId).status === 'error', { timeoutMs: 15_000 })
      assert.equal(readStateEvents(stateFile).filter((e) => e['event'] === 'session/prompt').length, 1)

      await kernel.conversations.continueConversation(rootConvId)
      await waitFor(() => kernel.conversations.getConversation(rootConvId).status === 'done', { timeoutMs: 15_000 })
      assert.equal(readStateEvents(stateFile).filter((e) => e['event'] === 'session/prompt').length, 2)
    }))

  test('T12 + priority:250 inheritance & nested capacity guard: liveTasks blocks disable, idle disable cleans catalog, delete cascades sessionDocs, nested sync 429', () =>
    withStack('helmx-acp-t12-', async ({ kernel, rootDir, dataDir, rootConvId, save, getRuntime }) => {
      const [stateFile, gateFile, defaultCwd] = [join(rootDir, 't12.json'), join(rootDir, 't12.gate'), join(rootDir, 'agent-default-cwd')]
      initGitRepo(defaultCwd, { 'agent.txt': 'cap1' })
      await save({ id: 'cap1', defaultCwd, maxConcurrentSessions: 1, env: { FAKE_ACP_STATE_FILE: stateFile, FAKE_ACP_LIVE_GATE_FILE: gateFile } })

      await kernel.models.setDefaultModel('acp/cap1/fake-model-1')
      let seenReq: AgentSpawnRequest | undefined
      await kernel.plugins.runHookAround('agent_spawn', { parentConversationId: rootConvId, prompt: 'pre-worktree check' } satisfies AgentSpawnRequest, async (req) => { seenReq = req; return 'ok' })
      assert.deepEqual([seenReq?.nodeId, seenReq?.cwd], ['local', defaultCwd])
      // Only the ACP default directory is a Git repo. Worktree isolation must see it before allocating.
      const marker = await kernel.plugins.runHookAround('agent_spawn', {
        parentConversationId: rootConvId, prompt: 'isolated child', isolation: 'worktree',
      } satisfies AgentSpawnRequest, async (req) => {
        assert.ok(req.cwd && req.cwd !== defaultCwd)
        assert.equal(req.isolation, undefined)
        return readFileSync(join(req.cwd, 'agent.txt'), 'utf8')
      })
      assert.equal(marker, 'cap1')
      await kernel.models.setDefaultModel('faux/faux-1')

      const conv2 = await kernel.conversations.createConversation({ title: 't12-conv', model: 'acp/cap1/fake-model-1' })
      await kernel.conversations.submitInput(conv2.id, 'hold-slot-1')
      await waitFor(() => getRuntime(conv2.id)?.activeTurn?.status === 'running', { timeoutMs: 10_000 })

      await assertRejectsCode(() => kernel.plugins.runHookAround('agent_spawn', { parentConversationId: conv2.id, model: 'acp/cap1/fake-model-1', prompt: 'sync nested child' } satisfies AgentSpawnRequest, async () => 'nope'), 'acp_nested_capacity_risk', 429)
      await assertRejectsCode(() => kernel.plugins.disable(ACP_PLUGIN_ID), 'plugin_has_live_tasks', 409)

      writeFileSync(gateFile, 'OK', 'utf8')
      await waitForConvIdle(kernel, conv2.id, 1)
      assert.ok(readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_SESSION_DOC, conv2.id) !== undefined)
      assert.ok(readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_TURNS_DOC, conv2.id) !== undefined)

      await kernel.conversations.deleteConversation(conv2.id)
      assert.equal(readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_SESSION_DOC, conv2.id), undefined)
      assert.equal(readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_TURNS_DOC, conv2.id), undefined)

      await waitFor(async () => {
        try { await kernel.plugins.disable(ACP_PLUGIN_ID); return true }
        catch (err) { if (err instanceof HelmxError && err.code === 'plugin_has_live_tasks') return false; throw err }
      }, { timeoutMs: 5_000 })
      assert.equal((await kernel.models.listModels()).models.some((m) => m.provider === 'acp'), false)
    }, { fullHub: true }))

  test('T13 & T14: probe contextWindow + full-lifecycle usage_update (live, idle, park, turn-2+ soft error, session/load, rewind/reset)', () =>
    withStack('helmx-acp-t13-14-', async ({ kernel, rootDir, dataDir, save, getRuntime, getTurns }) => {
      // T13: probe captures active model contextWindow without fabricating inactive models
      const probed = (await kernel.plugins.invokeAction(ACP_PLUGIN_ID, 'probe', {
        nodeId: 'local', command: process.execPath, args: [FAKE_ACP_CLI_PATH], env: { FAKE_ACP_USAGE_WINDOW: '1000000' },
      })) as { ok: boolean; availableModels: Array<{ id: string; contextWindow?: number }>; diagnostics: string[] }
      assert.equal(probed.ok, true)
      assert.equal(probed.availableModels.find((m) => m.id === 'fake-model-1')?.contextWindow, 1_000_000)
      assert.equal(probed.availableModels.find((m) => m.id === 'fake-model-2')?.contextWindow, undefined)
      assert.ok(probed.diagnostics.some((d) => d.includes('contextWindow=1000000')))

      // T14.1: Live streaming -> settle -> park -> rewind -> reset
      const gateFile = join(rootDir, 'live-occ.gate')
      await save({ id: 'occ-live', env: { FAKE_ACP_USAGE_WINDOW: '1000000', FAKE_ACP_LIVE_GATE_FILE: gateFile } })
      const conv1 = await kernel.conversations.createConversation({ title: 'occ-live-conv', model: 'acp/occ-live/fake-model-1' })
      await kernel.conversations.submitInput(conv1.id, 'stream occupancy')
      await waitFor(() => {
        const rt = getRuntime(conv1.id)
        return rt?.contextUsed === 12000 && rt?.contextSize === 1_000_000 && rt?.activeTurn?.contextUsed === 12000 && rt?.activeTurn?.contextSize === 1_000_000
      }, { timeoutMs: 10_000 })
      assert.equal(readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_TURNS_DOC, conv1.id), undefined)

      writeFileSync(gateFile, 'OK', 'utf8')
      await waitForConvIdle(kernel, conv1.id, 1)
      assert.deepEqual([getRuntime(conv1.id)?.processState, getRuntime(conv1.id)?.contextUsed, getRuntime(conv1.id)?.contextSize], ['warm', 34000, 1_000_000])
      assert.deepEqual([getTurns(conv1.id)?.lastBinding?.contextUsed, getTurns(conv1.id)?.lastBinding?.contextSize, getTurns(conv1.id)?.turns[0]?.contextUsed, getTurns(conv1.id)?.turns[0]?.usage?.totalTokens], [34000, 1_000_000, 34000, 20])

      await kernel.plugins.invokeAction(ACP_PLUGIN_ID, 'park', { agentId: 'occ-live' })
      assert.deepEqual([getRuntime(conv1.id)?.processState, getRuntime(conv1.id)?.contextUsed, getRuntime(conv1.id)?.contextSize], ['standby', 34000, 1_000_000])
      const persisted = readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_TURNS_DOC, conv1.id) as AcpTurnsSessionDoc
      assert.deepEqual([persisted.lastBinding?.contextUsed, persisted.lastBinding?.contextSize], [34000, 1_000_000])

      await kernel.events.dispatchInternalOnly('conversation.entry', { type: 'conversation.entry', conversationId: conv1.id, entry: { id: 901, kind: 'helmx.rewind' } })
      assert.deepEqual([getRuntime(conv1.id)?.contextUsed, getRuntime(conv1.id)?.contextSize, getTurns(conv1.id)?.lastBinding?.contextUsed, getTurns(conv1.id)?.lastBinding?.contextSize], [undefined, 1_000_000, undefined, 1_000_000])

      await kernel.events.dispatchInternalOnly('conversation.entry', { type: 'conversation.entry', conversationId: conv1.id, entry: { id: 902, kind: 'pi.reset' } })
      assert.deepEqual([getRuntime(conv1.id)?.contextUsed, getRuntime(conv1.id)?.contextSize, getTurns(conv1.id)?.lastBinding?.contextUsed, getTurns(conv1.id)?.lastBinding?.contextSize, getTurns(conv1.id)?.turns], [undefined, undefined, undefined, undefined, []])

      // T14.2: Idle usage_update + turn 2+ soft error
      await save({ id: 'occ-idle-soft', env: { FAKE_ACP_USAGE_WINDOW: '1000000', FAKE_ACP_IDLE_USAGE_USED: '27500', FAKE_ACP_IDLE_USAGE_DELAY_MS: '30', FAKE_ACP_SOFT_ERROR_ON_TURN_2: '1' } })
      const conv2 = await kernel.conversations.createConversation({ title: 'occ-idle-soft-conv', model: 'acp/occ-idle-soft/fake-model-1' })
      await kernel.conversations.submitInput(conv2.id, 'turn 1 ok')
      await waitForConvIdle(kernel, conv2.id, 1)
      await waitFor(() => getRuntime(conv2.id)?.contextUsed === 27500 && getTurns(conv2.id)?.lastBinding?.contextUsed === 27500, { timeoutMs: 5_000 })

      await kernel.conversations.submitInput(conv2.id, 'turn 2 soft error')
      assert.equal((await waitForConvIdle(kernel, conv2.id, 2)).status, 'error')
      const errTurns = getTurns(conv2.id)!
      assert.deepEqual([errTurns.lastBinding?.contextUsed, errTurns.lastBinding?.contextSize, errTurns.turns.at(-1)?.status, errTurns.turns.at(-1)?.contextUsed, errTurns.turns.at(-1)?.contextSize], [50000, 1_000_000, 'failed', 50000, 1_000_000])

      // T14.3: session/load occupancy + replay filter; fresh silent session clears stale occupancy
      await save({ id: 'occ-load', env: { FAKE_ACP_RESUMABLE: '0', FAKE_ACP_LOADABLE: '1', FAKE_ACP_USAGE_WINDOW: '1000000', FAKE_ACP_USAGE_LOAD_USED: '18500', FAKE_ACP_USAGE_TURN_USED: '18500' } })
      await save({ id: 'occ-silent', env: {} })
      const conv3 = await kernel.conversations.createConversation({ title: 'occ-load-conv', model: 'acp/occ-load/fake-model-1' })
      await kernel.conversations.submitInput(conv3.id, 'load turn 1')
      await waitForConvIdle(kernel, conv3.id, 1)
      await kernel.plugins.invokeAction(ACP_PLUGIN_ID, 'park', { agentId: 'occ-load' })
      await kernel.conversations.submitInput(conv3.id, 'load turn 2')
      await waitForConvIdle(kernel, conv3.id, 2)
      assert.deepEqual([getTurns(conv3.id)?.lastBinding?.contextUsed, getTurns(conv3.id)?.lastBinding?.contextSize], [18500, 1_000_000])
      assert.equal(JSON.stringify((await kernel.conversations.getConversationDetail(conv3.id)).entries).includes('REPLAYED_HISTORY_SHOULD_NOT_APPEAR'), false)

      await kernel.conversations.updateConversation(conv3.id, { model: 'acp/occ-silent/fake-model-1' })
      await kernel.conversations.submitInput(conv3.id, 'fresh silent turn')
      await waitForConvIdle(kernel, conv3.id, 3)
      assert.deepEqual([getRuntime(conv3.id)?.contextUsed, getRuntime(conv3.id)?.contextSize, getTurns(conv3.id)?.lastBinding?.contextUsed, getTurns(conv3.id)?.lastBinding?.contextSize], [undefined, undefined, undefined, undefined])
    }))

  test('T16 E2E Plan Mode parity: warm ACP slot survives /plan ON->OFF, session/set_mode switches in-place, write permission escalates to AskDoc, and /api/mcp filters live', () =>
    withStack('helmx-acp-t16-', async ({ kernel, rootDir, save }) => {
      const stateFile = join(rootDir, 't16-state.json')
      const hubHandler = createHubHandler({ kernel: kernel as never })
      const postMcp = async (token: string, id: number, args: Record<string, unknown>) => {
        const res = await hubHandler(new Request('http://127.0.0.1:3202/api/mcp', {
          method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: MCP_META_TOOL_NAME, arguments: args } }),
        }))
        assert.equal(res.status, 200)
        return (await res.json()) as { result?: { isError?: boolean; content?: Array<{ text: string }> } }
      }

      await save({ id: 'plan-acp', env: { FAKE_ACP_STATE_FILE: stateFile, FAKE_ACP_MCP_HTTP: '1', FAKE_ACP_MODES: '1', FAKE_ACP_PERMISSION: '1', FAKE_ACP_PERMISSION_ON_TURN: '2', FAKE_ACP_PERMISSION_KIND: 'edit' } })
      const conv = await kernel.conversations.createConversation({ title: 'plan-parity', model: 'acp/plan-acp/fake-model-1' })

      await kernel.conversations.submitInput(conv.id, 'turn 1 normal')
      await waitForConvIdle(kernel, conv.id, 1)

      const sNew = readStateEvents(stateFile).find((e) => e['event'] === 'session/new') as { mcpServers: Array<{ headers?: Array<{ name: string; value: string }> }> }
      const authVal = sNew.mcpServers[0]?.headers?.find((h) => h.name === 'Authorization')?.value ?? ''
      assert.ok(authVal.startsWith('Bearer hxr~'))
      const token = authVal.slice('Bearer '.length)

      assert.ok(((await postMcp(token, 1, { discover: true, pluginId: 'builtin:steps' })).result?.content?.[0]?.text ?? '').includes('builtin:steps.clear'))

      await kernel.plugins.invokeAction('builtin:plan', 'set_mode', { conversationId: conv.id, mode: 'planning' })
      const inPlan = (await postMcp(token, 2, { discover: true, pluginId: 'builtin:steps' })).result?.content?.[0]?.text ?? ''
      assert.ok(!inPlan.includes('builtin:steps.clear') && inPlan.includes('builtin:steps.get'))
      const mutInPlan = await postMcp(token, 3, { actionId: 'builtin:steps.clear', input: {} })
      assert.equal(mutInPlan.result?.isError, true)
      assert.ok((mutInPlan.result?.content?.[0]?.text ?? '').includes('action_read_only_violation'))

      await kernel.conversations.submitInput(conv.id, 'turn 2 in plan mode')
      await waitFor(() => kernel.asks.listAsks({ conversationId: conv.id, status: 'pending' }).length > 0, { timeoutMs: 10_000 })
      const [ask] = kernel.asks.listAsks({ conversationId: conv.id, status: 'pending' })
      assert.equal(ask!.kind, 'approval')
      assert.ok(localizedBodyText(ask!.description).toLowerCase().includes('read-only'))
      await kernel.asks.answerAsk(ask!.id, { answers: {  }, expectedStateSeq: ask!.expectedStateSeq, decision: 'reject_once' })
      await waitForConvIdle(kernel, conv.id, 2)

      await kernel.plugins.invokeAction('builtin:plan', 'set_mode', { conversationId: conv.id, mode: 'normal' })
      assert.ok(((await postMcp(token, 4, { discover: true, pluginId: 'builtin:steps' })).result?.content?.[0]?.text ?? '').includes('builtin:steps.clear'))

      await kernel.conversations.submitInput(conv.id, 'turn 3 back to normal')
      await waitForConvIdle(kernel, conv.id, 3)

      const evs = readStateEvents(stateFile)
      assert.equal(evs.filter((e) => e['event'] === 'session/new').length, 1)
      const prompts = evs.filter((e) => e['event'] === 'session/prompt')
      assert.equal(prompts.length, 3)
      assert.equal(prompts[0]!['sessionId'], prompts[1]!['sessionId'])
      assert.equal(prompts[1]!['sessionId'], prompts[2]!['sessionId'])
      assert.deepEqual(evs.filter((e) => e['event'] === 'session/set_mode').map((e) => e['modeId']), ['plan', 'code'])
      const planPrompt = String(prompts[1]!['promptText'])
      assert.ok(planPrompt.includes('<plan_mode>') && !planPrompt.includes('<read_only_mode>'))
      for (const forbidden of ['ask_user', 'plan_save', 'plan_propose']) assert.equal(planPrompt.includes(forbidden), false)
      assert.equal(String(prompts[2]!['promptText']).includes('<plan_mode>'), false)
    }, { fullHub: true }))

  test('project memory changes invalidate the ACP binding before warm reuse or cold resume', () =>
    withStack('helmx-acp-projects-', async ({ kernel, rootDir, dataDir, save }) => {
      const stateFile = join(rootDir, 'projects.json')
      const agentId = 'project-agent'
      await save({ id: agentId, env: { FAKE_ACP_STATE_FILE: stateFile, FAKE_ACP_RESUMABLE: '1', FAKE_ACP_LOADABLE: '1' } })
      const { plugins, conversations } = kernel
      const { id: conversationId } = await conversations.createConversation({ model: `acp/${agentId}/fake-model-1` })
      const projects = (action: string, args: object) => plugins.invokeAction('builtin:projects', action, args)
      const create = async (name: string) => {
        const { id } = await projects('create', { name }) as { id: string }
        await plugins.invokeAction('builtin:memory', 'set', { projectId: id, text: `private-${name}` })
        return id
      }
      const a = await create('alpha')
      const b = await create('beta')
      const park = () => plugins.invokeAction(ACP_PLUGIN_ID, 'park', { agentId })
      let turns = 0
      const turn = async (expectedOpen: 'new' | 'resume' | 'warm', memory?: string) => {
        const offset = readStateEvents(stateFile).length
        await conversations.submitInput(conversationId, `question ${++turns}`)
        await conversations.waitForIdle(conversationId)
        const events = readStateEvents(stateFile).slice(offset)
        const opens = events.map(e => e['event']).filter(e => ['session/new', 'session/resume', 'session/load'].includes(String(e)))
        assert.deepEqual(opens, expectedOpen === 'warm' ? [] : [`session/${expectedOpen}`])
        const prompts = events.filter(e => e['event'] === 'session/prompt')
        assert.equal(prompts.length, 1)
        const text = String(prompts[0]!['promptText'])
        assert.deepEqual(text.match(/private-(alpha|beta)/g) ?? [], memory ? [memory] : [])
        if (expectedOpen !== 'new') assert.doesNotMatch(text, /<helmx_session_context>|<conversation_history_handoff>/)
        else if (turns > 1) assert.match(text, /<conversation_history_handoff>/)
        const binding = readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_SESSION_DOC, conversationId) as AcpConversationBinding
        assert.match(binding.sessionContextHash, /^[0-9a-f]{64}$/)
        assert.doesNotMatch(JSON.stringify(binding), /private-/)
      }
      await projects('attach', { projectId: a, conversationId })
      await turn('new', 'private-alpha')
      await projects('set_main', { projectId: a, conversationId })
      await turn('warm')
      await park()
      await turn('resume')
      await projects('attach', { projectId: b, fromProjectId: a, conversationId })
      await turn('new', 'private-beta')
      await turn('warm')
      await park()
      await projects('detach', { projectId: b, conversationId })
      await turn('new')
      await projects('attach', { projectId: a, conversationId })
      await turn('new', 'private-alpha')
      await plugins.invokeAction('builtin:memory', 'configure', { projectId: a, enabled: false })
      await turn('new')
      await turn('warm')
      await plugins.invokeAction('builtin:memory', 'configure', { projectId: a, enabled: true })
      await turn('new', 'private-alpha')
      await park()
      await plugins.disable('builtin:projects')
      await turn('new')
      await turn('warm')
    }, { fullHub: true }))

  test('T17 & T18: first-turn session context, memory refresh, fork deep-copy, mcpAllowKey rebuild notice, and inline-suffixed effort lock in Hub catalog', () =>
    withStack('helmx-acp-t17-18-', async ({ kernel, rootDir, dataDir, notifications, save, getTurns }) => {
      // T17
      const stateFile = join(rootDir, 't17-state.json')
      await kernel.profiles.save({ id: 'acp-arch', name: 'ACP Architect', system: 'PROFILE_SYSTEM_RULE: Always answer concisely in strict TypeScript.' })
      await kernel.plugins.invokeAction('builtin:memory', 'set', { profileId: 'acp-arch', text: 'MEMORY_FACT_ALPHA: Never commit generated dist folders.', mode: 'replace' })
      await kernel.plugins.invokeAction('builtin:memory', 'set', { profileId: 'acp-arch', topic: 'deploy-checklist', description: 'Production deploy steps', text: 'Run pnpm verify before deploy.', mode: 'replace' })
      await save({ id: 'parity-acp', env: { FAKE_ACP_STATE_FILE: stateFile, FAKE_ACP_MCP_HTTP: '1', FAKE_ACP_INTERLEAVED_TIMELINE: '1' } })

      const conv = await kernel.conversations.createConversation({ title: 'parity-parent', profileId: 'acp-arch', model: 'acp/parity-acp/fake-model-1' })
      await kernel.conversations.submitInput(conv.id, 'first turn with tools')
      await waitForConvIdle(kernel, conv.id, 1)

      const p1 = String(readStateEvents(stateFile).find((e) => e['event'] === 'session/prompt')!['promptText'])
      for (const s of ['<helmx_session_context>', 'PROFILE_SYSTEM_RULE: Always answer concisely in strict TypeScript.', 'MEMORY_FACT_ALPHA: Never commit generated dist folders.', 'deploy-checklist']) assert.ok(p1.includes(s))
      for (const f of ['prompt.tools.', 'run_action', 'load_skill', 'update_memory', '<available_actions>']) assert.equal(p1.includes(f), false)
      const ctxMatch = p1.match(/<helmx_session_context>[\s\S]*?<\/helmx_session_context>/)
      assert.ok(ctxMatch !== null && Buffer.byteLength(ctxMatch[0], 'utf8') <= 8 * 1024)

      const turn1EntryId = Number((await kernel.conversations.getConversationDetail(conv.id)).entries.find((e) => e.kind === 'pi.assistant')!.id)

      await kernel.plugins.invokeAction('builtin:memory', 'set', { profileId: 'acp-arch', text: 'MEMORY_FACT_BETA: Updated mid-conversation.', mode: 'replace' })
      await kernel.conversations.submitInput(conv.id, 'second warm turn after memory update')
      await waitForConvIdle(kernel, conv.id, 2)
      const pAfterT2 = readStateEvents(stateFile).filter((e) => e['event'] === 'session/prompt')
      assert.notEqual(pAfterT2[0]!['sessionId'], pAfterT2[1]!['sessionId'])
      const refreshed = String(pAfterT2[1]!['promptText'])
      assert.ok(refreshed.includes('<helmx_session_context>') && refreshed.includes('MEMORY_FACT_BETA'))
      assert.ok(!refreshed.includes('MEMORY_FACT_ALPHA'))

      await waitFor(() => { const d = getTurns(conv.id); return d !== null && d.turns.length === 2 && d.turns.every((t) => t.assistantEntryId !== undefined) })
      const forkAtT1 = await kernel.conversations.forkConversation(conv.id, { entryId: turn1EntryId })
      const forkAtLatest = await kernel.conversations.forkConversation(conv.id)
      await waitFor(() => getTurns(forkAtT1.id)?.turns.length === 1 && getTurns(forkAtLatest.id)?.turns.length === 2)
      assert.deepEqual([getTurns(forkAtT1.id)!.turns[0]!.assistantEntryId, getTurns(forkAtT1.id)!.lastBinding, readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_SESSION_DOC, forkAtT1.id)], [turn1EntryId, undefined, undefined])

      await kernel.profiles.save({ id: 'acp-arch', name: 'ACP Architect', skills: ['notes'] })
      const notifBefore = notifications.length
      await kernel.conversations.submitInput(conv.id, 'third turn after skill change')
      await waitForConvIdle(kernel, conv.id, 3)
      const pAfterT3 = readStateEvents(stateFile).filter((e) => e['event'] === 'session/prompt')
      assert.notEqual(pAfterT3[2]!['sessionId'], pAfterT3[1]!['sessionId'])
      assert.ok(String(pAfterT3[2]!['promptText']).includes('<conversation_history_handoff>') && String(pAfterT3[2]!['promptText']).includes('[Executed: bash(git status --short), read(src/app.ts)]'))
      assert.ok(notifications.slice(notifBefore).some((n) => n.level === 'info' && localizedBodyText(n.body).includes('MCP')))

      await kernel.conversations.deleteConversation(conv.id)
      assert.deepEqual([getTurns(forkAtT1.id)?.turns.length, getTurns(forkAtT1.id)?.turns[0]!.toolSteps.length, getTurns(forkAtLatest.id)?.turns.length], [1, 2, 2])

      // T18: inline-suffixed lock + dynamic configOptions warm switch
      const t18File = join(rootDir, 't18-state.json')
      await kernel.models.setDefaultModel('faux/faux-1', 'medium')
      await save({
        id: 'effort-hub', env: { FAKE_ACP_STATE_FILE: t18File, FAKE_ACP_EFFORT_MODE: 'bare_dynamic', FAKE_ACP_CONFIG_UPDATE_DELIVERY: 'response' },
        selectedModels: [
          { id: 'gemini-4-hydrogen-high', displayName: 'Gemini 4 Hydrogen (High)', thinkingOptionId: 'thought_level', supportedThinkingValues: ['low', 'medium', 'high'] },
          { id: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', thinkingOptionId: 'thought_level', supportedThinkingValues: ['low', 'high'] },
          { id: 'claude-fast', displayName: 'Claude Fast', thinkingOptionId: 'thought_level', supportedThinkingValues: ['low', 'high'] },
        ],
      })
      const cat = await kernel.models.listModels()
      assert.deepEqual(cat.thinkingLevels['acp/effort-hub/gemini-4-hydrogen-high'], ['off'])
      assert.deepEqual(cat.thinkingLevels['acp/effort-hub/gemini-4-hydrogen'], ['off', 'low', 'high'])

      const conv18 = await kernel.conversations.createConversation({ title: 't18-inline-lock', model: 'acp/effort-hub/gemini-4-hydrogen-high' })
      await kernel.conversations.submitInput(conv18.id, 'check inline effort lock')
      assert.equal((await waitForConvIdle(kernel, conv18.id, 1)).status, 'done')
      const pr1 = readStateEvents(t18File).find((e) => e['event'] === 'session/prompt')!
      assert.deepEqual([pr1['model'], pr1['thinking']], ['gemini-4-hydrogen', 'high'])

      await kernel.conversations.updateConversation(conv18.id, { model: 'acp/effort-hub/claude-fast', thinkingLevel: 'high' })
      await kernel.conversations.submitInput(conv18.id, 'switch to model without thought_level')
      assert.equal((await waitForConvIdle(kernel, conv18.id, 2)).status, 'done')
      const prAll = readStateEvents(t18File).filter((e) => e['event'] === 'session/prompt')
      assert.deepEqual([prAll.length, prAll[1]!['sessionId'], prAll[1]!['model'], prAll[1]!['thinking']], [2, prAll[0]!['sessionId'], 'claude-fast', ''])
    }, { fullHub: true }))

  test('T19 E2E steer relay edge cases: rapid multi-steer batching, withdraw during cancel drain, hung cancel fallback, and awaiting_ask supersede', () =>
    withStack('helmx-acp-t19-', async ({ kernel, rootDir, save, getTurns }) => {
      // 1) Rapid multi-steer batching
      const [fBatch, rBatch] = [join(rootDir, 't19-batch.json'), join(rootDir, 't19-batch.rel')]
      await save({ id: 'batch-e2e', env: { FAKE_ACP_STATE_FILE: fBatch, FAKE_ACP_STEER_GATE_MODE: 'fast', FAKE_ACP_CANCEL_RELEASE_FILE: rBatch } })
      const cBatch = await kernel.conversations.createConversation({ title: 't19-batch', model: 'acp/batch-e2e/fake-model-1' })
      const wBatchAdmission = await kernel.conversations.submitInput(cBatch.id, 'initial batch work')
      assert.equal(wBatchAdmission.status, 'accepted')
      const wBatch = kernel.conversations.waitForInput(cBatch.id, wBatchAdmission.submissionId)
      await waitTrace(fBatch, 'session/prompt')
      await kernel.conversations.submitInput(cBatch.id, 'rapid-steer-alpha', { whenBusy: 'steer' })
      await waitTrace(fBatch, 'session/cancel')
      await kernel.conversations.submitInput(cBatch.id, 'rapid-steer-beta', { whenBusy: 'steer' })
      writeFileSync(rBatch, 'GO', 'utf8')
      assert.ok((await wBatch).text.includes('rapid-steer-beta'))
      const evBatch = readStateEvents(fBatch)
      assert.equal(evBatch.filter((e) => e['event'] === 'session/cancel').length, 1)
      const pBatch = evBatch.filter((e) => e['event'] === 'session/prompt')
      assert.ok(pBatch.length === 2 && String(pBatch[1]!['promptText']).includes('rapid-steer-alpha') && String(pBatch[1]!['promptText']).includes('rapid-steer-beta'))
      const sBatch = getTurns(cBatch.id)!.turns[0]!.steeredInputs!
      assert.ok(sBatch.length === 2 && sBatch[0]!.afterContentIndex === sBatch[1]!.afterContentIndex)

      // 2) Withdraw during cancel drain
      const [fWd, rWd] = [join(rootDir, 't19-wd.json'), join(rootDir, 't19-wd.rel')]
      await save({ id: 'withdraw-e2e', env: { FAKE_ACP_STATE_FILE: fWd, FAKE_ACP_STEER_GATE_MODE: 'fast', FAKE_ACP_CANCEL_RELEASE_FILE: rWd } })
      const cWd = await kernel.conversations.createConversation({ title: 't19-wd', model: 'acp/withdraw-e2e/fake-model-1' })
      const wWdAdmission = await kernel.conversations.submitInput(cWd.id, 'initial withdraw test')
      assert.equal(wWdAdmission.status, 'accepted')
      const wWd = kernel.conversations.waitForInput(cWd.id, wWdAdmission.submissionId)
      await waitTrace(fWd, 'session/prompt')
      const wdSteer = await kernel.conversations.submitInput(cWd.id, 'withdrawn-steer-text', { whenBusy: 'steer' })
      assert.equal(wdSteer.status, 'accepted')
      await waitTrace(fWd, 'session/cancel')
      assert.equal((await kernel.conversations.withdrawQueuedInput(cWd.id, { submissionId: Number(wdSteer.submissionId) })).status, 'withdrawn')
      writeFileSync(rWd, 'GO', 'utf8')
      const wdFinal = await wWd
      assert.ok(wdFinal.text.includes('PRE_STEER_PARTIAL_1') && !wdFinal.text.includes('withdrawn-steer-text'))
      assert.equal(readStateEvents(fWd).filter((e) => e['event'] === 'session/prompt').length, 1)

      // 3) Hung cancel timeout fallback
      const fHung = join(rootDir, 't19-hung.json')
      await save({ id: 'hung-e2e', env: { FAKE_ACP_STATE_FILE: fHung, FAKE_ACP_STEER_GATE_MODE: 'hang', FAKE_ACP_HANG_ONCE_FILE: join(rootDir, 't19-hang.flag') } })
      const cHung = await kernel.conversations.createConversation({ title: 't19-hung', model: 'acp/hung-e2e/fake-model-1' })
      const wHungAdmission = await kernel.conversations.submitInput(cHung.id, 'hung-initial-prompt')
      assert.equal(wHungAdmission.status, 'accepted')
      const wHung = kernel.conversations.waitForInput(cHung.id, wHungAdmission.submissionId)
      await waitTrace(fHung, 'session/prompt')
      await kernel.conversations.submitInput(cHung.id, 'recover-via-fresh-slot', { whenBusy: 'steer' })
      const hungFinal = await wHung
      assert.ok(hungFinal.text.includes('PRE_STEER_PARTIAL_1') && hungFinal.text.includes('recover-via-fresh-slot'))
      const evHung = readStateEvents(fHung)
      assert.equal(evHung.filter((e) => e['event'] === 'session/new').length, 2)
      const pHung = evHung.filter((e) => e['event'] === 'session/prompt')
      assert.ok(pHung.length === 2 && String(pHung[1]!['promptText']).includes('<conversation_history_handoff>') && String(pHung[1]!['promptText']).includes('recover-via-fresh-slot'))

      // 4) awaiting_ask + steer supersede
      const fAsk = join(rootDir, 't19-ask.json')
      await save({ id: 'ask-e2e', approvalMode: 'ask', env: { FAKE_ACP_STATE_FILE: fAsk, FAKE_ACP_PERMISSION: '1', FAKE_ACP_PERMISSION_ON_TURN: '1' } })
      const cAsk = await kernel.conversations.createConversation({ title: 't19-ask', model: 'acp/ask-e2e/fake-model-1' })
      const wAskAdmission = await kernel.conversations.submitInput(cAsk.id, 'ask-initial-edit')
      assert.equal(wAskAdmission.status, 'accepted')
      const wAsk = kernel.conversations.waitForInput(cAsk.id, wAskAdmission.submissionId)
      await waitFor(() => kernel.asks.listAsks({ conversationId: cAsk.id, status: 'pending' }).length === 1, { timeoutMs: 10_000 })
      await kernel.conversations.submitInput(cAsk.id, 'skip edit and summarize instead', { whenBusy: 'steer', whenPendingAsk: 'supersede' })
      assert.ok((await wAsk).text.includes('skip edit and summarize instead'))
      assert.equal(kernel.asks.listAsks({ conversationId: cAsk.id, status: 'pending' }).length, 0)
      assert.equal(readStateEvents(fAsk).filter((e) => e['event'] === 'session/new').length, 1)
      assert.equal(readStateEvents(fAsk).filter((e) => e['event'] === 'session/prompt').length, 2)
    }))

  test('T20: mid-turn model switch during ACP steer relay settles Model A and runs steer on Model B (ACP B & faux LLM), while thinkingLevel change stays in warm run', () =>
    withStack('helmx-acp-t20-', async ({ kernel, faux, rootDir, save, getTurns }) => {
      // 1) ACP A -> ACP B
      const [stateA, stateB] = [join(rootDir, 't20-a.json'), join(rootDir, 't20-b.json')]
      await save({ id: 'switch-a', env: { FAKE_ACP_STATE_FILE: stateA, FAKE_ACP_STEER_GATE_MODE: 'fast' } })
      await save({ id: 'switch-b', env: { FAKE_ACP_STATE_FILE: stateB }, selectedModels: [{ id: 'fake-model-2', displayName: 'Fake Model 2', thinkingOptionId: 'thought_level', supportedThinkingValues: ['low', 'high'] }] })
      const convAcp = await kernel.conversations.createConversation({ title: 't20-acp-to-acp', model: 'acp/switch-a/fake-model-1' })
      const w1Admission = await kernel.conversations.submitInput(convAcp.id, 'initial work on model A')
      assert.equal(w1Admission.status, 'accepted')
      const w1 = kernel.conversations.waitForInput(convAcp.id, w1Admission.submissionId)
      await waitTrace(stateA, 'session/prompt')
      await kernel.conversations.updateConversation(convAcp.id, { model: 'acp/switch-b/fake-model-2' })
      const w2Admission = await kernel.conversations.submitInput(convAcp.id, 'take over on model B', { whenBusy: 'steer' })
      assert.equal(w2Admission.status, 'accepted')
      const w2 = kernel.conversations.waitForInput(convAcp.id, w2Admission.submissionId)
      const [r1, r2] = await Promise.all([w1, w2])
      await waitForConvIdle(kernel, convAcp.id, 2)
      assert.ok(r1.text.includes('PRE_STEER_PARTIAL_1') && !r1.text.includes('take over on model B') && r2.text.includes('model=fake-model-2'))
      const asstAcp = (await kernel.conversations.getConversationDetail(convAcp.id)).entries.filter((e) => e.kind === 'pi.assistant').map((e) => e.model?.[0] as { provider?: string; model?: string })
      assert.deepEqual(asstAcp.map((m) => [m.provider, m.model]), [['acp', 'switch-a/fake-model-1'], ['acp', 'switch-b/fake-model-2']])
      assert.equal(readStateEvents(stateA).filter((e) => e['event'] === 'session/prompt').length, 1)
      assert.equal(readStateEvents(stateA).filter((e) => e['event'] === 'session/cancel').length, 1)
      assert.ok(String(readStateEvents(stateB).find((e) => e['event'] === 'session/prompt')!['promptText']).includes('take over on model B'))

      // 2) ACP A -> faux LLM
      const stateLlm = join(rootDir, 't20-llm.json')
      await save({ id: 'switch-llm', env: { FAKE_ACP_STATE_FILE: stateLlm, FAKE_ACP_STEER_GATE_MODE: 'fast' } })
      faux.setResponses([fauxAssistantMessage('FAUX_LLM_HANDOVER_REPLY')])
      const convLlm = await kernel.conversations.createConversation({ title: 't20-acp-to-llm', model: 'acp/switch-llm/fake-model-1' })
      const wl1Admission = await kernel.conversations.submitInput(convLlm.id, 'start on ACP before LLM')
      assert.equal(wl1Admission.status, 'accepted')
      const wl1 = kernel.conversations.waitForInput(convLlm.id, wl1Admission.submissionId)
      await waitTrace(stateLlm, 'session/prompt')
      await kernel.conversations.updateConversation(convLlm.id, { model: 'faux/faux-1' })
      const wl2Admission = await kernel.conversations.submitInput(convLlm.id, 'finish on ordinary LLM', { whenBusy: 'steer' })
      assert.equal(wl2Admission.status, 'accepted')
      const wl2 = kernel.conversations.waitForInput(convLlm.id, wl2Admission.submissionId)
      const [rl1, rl2] = await Promise.all([wl1, wl2])
      await waitForConvIdle(kernel, convLlm.id, 2)
      assert.ok(rl1.text.includes('PRE_STEER_PARTIAL_1') && rl2.text === 'FAUX_LLM_HANDOVER_REPLY')
      const asstLlm = (await kernel.conversations.getConversationDetail(convLlm.id)).entries.filter((e) => e.kind === 'pi.assistant').map((e) => e.model?.[0] as { provider?: string; model?: string })
      assert.deepEqual(asstLlm.map((m) => [m.provider, m.model]), [['acp', 'switch-llm/fake-model-1'], ['faux', 'faux-1']])
      assert.equal(((await kernel.plugins.invokeAction(ACP_PLUGIN_ID, 'list', {})) as { activeExecutions: number }).activeExecutions, 0)

      // 3) Same ACP model thinkingLevel switch (low -> high) stays in warm run
      const stateThink = join(rootDir, 't20-think.json')
      await save({ id: 'think-e2e', env: { FAKE_ACP_STATE_FILE: stateThink, FAKE_ACP_STEER_GATE_MODE: 'fast' } })
      const convT = await kernel.conversations.createConversation({ title: 't20-thinking-switch', model: 'acp/think-e2e/fake-model-1' })
      await kernel.conversations.updateConversation(convT.id, { thinkingLevel: 'low' })
      const wt1Admission = await kernel.conversations.submitInput(convT.id, 'initial low effort task')
      assert.equal(wt1Admission.status, 'accepted')
      const wt1 = kernel.conversations.waitForInput(convT.id, wt1Admission.submissionId)
      await waitTrace(stateThink, 'session/prompt')
      await kernel.conversations.updateConversation(convT.id, { thinkingLevel: 'high' })
      await kernel.conversations.submitInput(convT.id, 'escalate reasoning to high', { whenBusy: 'steer' })
      const rt = await wt1
      await waitForConvIdle(kernel, convT.id, 1)
      assert.ok(rt.text.includes('PRE_STEER_PARTIAL_1') && rt.text.includes('thinking=high'))
      const asstT = (await kernel.conversations.getConversationDetail(convT.id)).entries.filter((e) => e.kind === 'pi.assistant')
      assert.equal(asstT.length, 1)
      assert.equal((asstT[0]!.model?.[0] as { providerThinkingLevel?: string }).providerThinkingLevel, 'high')
      assert.equal(readStateEvents(stateThink).filter((e) => e['event'] === 'session/new').length, 1)
      assert.deepEqual(readStateEvents(stateThink).filter((e) => e['event'] === 'session/prompt').map((e) => e['thinking']), ['low', 'high'])
      assert.deepEqual([getTurns(convT.id)!.turns[0]!.thinkingLevel, getTurns(convT.id)!.turns[0]!.steeredInputs?.length], ['high', 1])
    }))

  test('T21: graceful Hub restart mid-flight preserves inFlight=true, skips phantom aborted archive, auto-resumes via session/resume, and distinguishes manual abort', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'helmx-acp-t21-'))
    const [dataDir, repoDir, stateFile, gateFile] = [join(rootDir, 'data'), join(rootDir, 'repo'), join(rootDir, 't21.json'), join(rootDir, 't21.gate')]
    try {
      const stack1 = await openHubStack('helmx-acp-t21a-', { dataDir, repoDir, fullHub: true })
      const convId = stack1.rootConvId
      let originalSessionId = ''
      try {
        await stack1.save({ id: 'resumable-restart', env: { FAKE_ACP_STATE_FILE: stateFile, FAKE_ACP_LIVE_GATE_FILE: gateFile } })
        await stack1.kernel.conversations.updateConversation(convId, { model: 'acp/resumable-restart/fake-model-1' })

        writeFileSync(gateFile, 'OK', 'utf8')
        await stack1.kernel.conversations.submitInput(convId, 'turn-1-baseline')
        await waitForConvIdle(stack1.kernel, convId, 1)
        const b1 = readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_SESSION_DOC, convId) as AcpConversationBinding
        assert.deepEqual([b1.inFlight, b1.resumable], [false, true])
        originalSessionId = b1.acpSessionId

        rmSync(gateFile, { force: true })
        await stack1.kernel.conversations.submitInput(convId, 'turn-2-interrupted-by-restart')
        await waitFor(() => stack1.getRuntime(convId)?.activeTurn?.status === 'running' && readStateEvents(stateFile).filter((e) => e['event'] === 'session/prompt').length >= 2, { timeoutMs: 10_000 })
        await new Promise((r) => setTimeout(r, 180))
      } finally {
        await stack1.close(true)
      }

      const bShut = readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_SESSION_DOC, convId) as AcpConversationBinding
      assert.deepEqual([bShut.inFlight, bShut.acpSessionId], [true, originalSessionId])
      const tShut = readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_TURNS_DOC, convId) as AcpTurnsSessionDoc
      assert.deepEqual([tShut.turns.length, tShut.turns[0]!.status], [1, 'completed'])

      writeFileSync(gateFile, 'OK', 'utf8')
      const stack2 = await openHubStack('helmx-acp-t21b-', { dataDir, repoDir, fullHub: true })
      try {
        assert.equal((await waitForConvIdle(stack2.kernel, convId, 2)).status, 'done')
        const evs = readStateEvents(stateFile)
        const resumes = evs.filter((e) => e['event'] === 'session/resume')
        assert.deepEqual([resumes.length, resumes[0]!['sessionId'], evs.filter((e) => e['event'] === 'session/new').length], [1, originalSessionId, 1])
        const recPrompt = String(evs.filter((e) => e['event'] === 'session/prompt').at(-1)!['promptText'])
        assert.ok(recPrompt.includes('<interruption_recovery>') && !recPrompt.includes('<conversation_history_handoff>'))
        assert.ok(stack2.notifications.some((n) => n.conversationId === convId && n.level === 'warning' && localizedBodyText(n.body).includes('意外中断')))
        assert.equal((readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_SESSION_DOC, convId) as AcpConversationBinding).inFlight, false)

        // Contrast with manual user abort
        const notifBefore = stack2.notifications.length
        rmSync(gateFile, { force: true })
        await stack2.kernel.conversations.submitInput(convId, 'turn-3-manual-abort')
        await waitTrace(stateFile, 'session/prompt', 4)
        await stack2.kernel.conversations.abortConversation(convId)
        await waitForConvIdle(stack2.kernel, convId, 3)
        assert.equal((readSessionDocRow(dataDir, ACP_PLUGIN_ID, ACP_SESSION_DOC, convId) as AcpConversationBinding).inFlight, false)

        writeFileSync(gateFile, 'OK', 'utf8')
        await stack2.kernel.conversations.submitInput(convId, 'turn-4-after-manual-abort')
        await waitForConvIdle(stack2.kernel, convId, 4)
        assert.equal(stack2.notifications.slice(notifBefore).some((n) => n.conversationId === convId && n.level === 'warning' && localizedBodyText(n.body).includes('意外中断')), false)
      } finally {
        await stack2.close(true)
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
    }
  })

  test('Hub restart supersedes pending ACP permission and elicitation cards', () =>
    withStack('helmx-acp-ask-restart-', async (stack) => {
      const asks = []
      for (const [id, env, kind] of [
        ['permission', { FAKE_ACP_PERMISSION: '1' }, 'approval'],
        ['elicitation', { FAKE_ACP_ELICITATION: '1' }, 'question'],
      ] as const) {
        await stack.save({ id, env, approvalMode: 'ask' })
        const conversation = await stack.kernel.conversations.createConversation({ title: id, model: `acp/${id}/fake-model-1` })
        await stack.kernel.conversations.submitInput(conversation.id, `Start ${id} request`)
        await waitFor(() => stack.kernel.asks.listPendingByConversation(conversation.id).length === 1 &&
          stack.kernel.conversations.getConversation(conversation.id).status === 'blocked', { timeoutMs: 10_000 })
        const [ask] = stack.kernel.asks.listPendingByConversation(conversation.id)
        assert.ok(ask)
        assert.equal(ask.kind, kind)
        assert.equal(ask.cancelOnRestart, true)
        asks.push(ask)
      }

      await stack.close(true)
      const restarted = await openHubStack('helmx-acp-ask-reopened-', { dataDir: stack.dataDir, repoDir: stack.repoDir, fullHub: true })
      try {
        for (const ask of asks) {
          assert.equal(restarted.kernel.asks.getAsk(ask.id)?.status, 'superseded')
          await assertRejectsCode(() => restarted.kernel.asks.answerAsk(ask.id, { answers: {} }), 'ask_already_settled', 409)
        }
      } finally {
        await restarted.close()
      }
    }, { fullHub: true }))

  test('T22 E2E external-agent context capability pipeline: memory (mounted vs unsupported), plan, swarm coordinator, worktree & forked subagent', () =>
    withStack('helmx-acp-t22-', async ({ kernel, faux, rootDir, repoDir, rootConvId, save, getRuntime }) => {
      initGitRepo(repoDir)
      await kernel.profiles.save({ id: 'acp-ctx-profile', name: 'ACP Context Profile', system: 'CTX_PROFILE_RULE: Verify external context capability.' })
      await kernel.plugins.invokeAction('builtin:memory', 'set', { profileId: 'acp-ctx-profile', text: 'MEM_L0_FACT: Always verify before shipping.', mode: 'replace' })
      await kernel.plugins.invokeAction('builtin:memory', 'set', { profileId: 'acp-ctx-profile', topic: 'release-sop', description: 'Release verification checklist', text: 'Run pnpm verify and inspect diffs.', mode: 'replace' })

      const files = Object.fromEntries(['mounted', 'unsupported', 'swarm', 'worktree', 'fork'].map((k) => [k, join(rootDir, `t22-${k}.json`)])) as Record<'mounted' | 'unsupported' | 'swarm' | 'worktree' | 'fork', string>
      for (const [k, mcp] of [['mounted', '1'], ['unsupported', '0'], ['swarm', '1'], ['worktree', '1'], ['fork', '1']] as const) {
        await save({ id: `ctx-${k}`, env: { FAKE_ACP_STATE_FILE: files[k], FAKE_ACP_MCP_HTTP: mcp } })
      }

      // 1) memory + MCP mounted
      const cMem = await kernel.conversations.createConversation({ title: 't22-mem-mounted', profileId: 'acp-ctx-profile', model: 'acp/ctx-mounted/fake-model-1' })
      await kernel.conversations.submitInput(cMem.id, 'check mounted memory context')
      await waitForConvIdle(kernel, cMem.id, 1)
      assert.equal(getRuntime(cMem.id)?.mcpStatus, 'mounted')
      const pMounted = String(readStateEvents(files.mounted).find((e) => e['event'] === 'session/prompt')!['promptText'])
      for (const s of ['<helmx_session_context>', '<memory>', 'MEM_L0_FACT: Always verify before shipping.', '<memory_topics>', 'release-sop', MCP_META_TOOL_NAME, 'builtin:memory.get', 'builtin:memory.search', 'builtin:memory.set', 'builtin:memory.delete']) assert.ok(pMounted.includes(s))
      for (const f of ['update_memory', 'run_action', 'load_skill']) assert.equal(pMounted.includes(f), false)

      // 2) memory + MCP unsupported -> zero phantom MCP hints
      const cUnsup = await kernel.conversations.createConversation({ title: 't22-mem-unsupported', profileId: 'acp-ctx-profile', model: 'acp/ctx-unsupported/fake-model-1' })
      await kernel.conversations.submitInput(cUnsup.id, 'check unsupported memory context')
      await waitForConvIdle(kernel, cUnsup.id, 1)
      assert.equal(getRuntime(cUnsup.id)?.mcpStatus, 'unsupported')
      const pUnsup = String(readStateEvents(files.unsupported).find((e) => e['event'] === 'session/prompt')!['promptText'])
      assert.ok(pUnsup.includes('<helmx_session_context>') && pUnsup.includes('MEM_L0_FACT: Always verify before shipping.') && pUnsup.includes('release-sop'))
      for (const f of [MCP_META_TOOL_NAME, 'builtin:memory.get', 'builtin:memory.set', 'update_memory', 'run_action']) assert.equal(pUnsup.includes(f), false)

      // 3) plan mode on warm slot
      await kernel.plugins.invokeAction('builtin:plan', 'set_mode', { conversationId: cMem.id, mode: 'planning' })
      await kernel.conversations.submitInput(cMem.id, 'draft a plan on warm slot')
      await waitForConvIdle(kernel, cMem.id, 2)
      const pMemAll = readStateEvents(files.mounted).filter((e) => e['event'] === 'session/prompt')
      assert.equal(pMemAll[1]!['sessionId'], pMemAll[0]!['sessionId'])
      const pPlan = String(pMemAll[1]!['promptText'])
      assert.ok(pPlan.includes('<plan_mode>') && !pPlan.includes('<read_only_mode>'))
      for (const f of ['ask_user', 'plan_save', 'plan_propose']) assert.equal(pPlan.includes(f), false)

      // 4) swarm coordinator turn_constraint create/close on same warm slot
      const cSwarm = await kernel.conversations.createConversation({ title: 't22-swarm-coordinator', model: 'acp/ctx-swarm/fake-model-1' })
      await kernel.conversations.submitInput(cSwarm.id, 'turn 1')
      await waitForConvIdle(kernel, cSwarm.id, 1)
      await kernel.plugins.invokeAction('builtin:swarm', 'create_group', { title: 'T22 ACP Swarm' }, { conversationId: cSwarm.id })
      await kernel.conversations.submitInput(cSwarm.id, 'turn 2')
      await waitForConvIdle(kernel, cSwarm.id, 2)
      await kernel.plugins.invokeAction('builtin:swarm', 'close_group', {}, { conversationId: cSwarm.id })
      await kernel.conversations.submitInput(cSwarm.id, 'turn 3')
      await waitForConvIdle(kernel, cSwarm.id, 3)

      const evSwarm = readStateEvents(files.swarm)
      assert.equal(evSwarm.filter((e) => e['event'] === 'session/new').length, 1)
      const pSwarm = evSwarm.filter((e) => e['event'] === 'session/prompt')
      assert.deepEqual([pSwarm.length, pSwarm[1]!['sessionId'], pSwarm[2]!['sessionId']], [3, pSwarm[0]!['sessionId'], pSwarm[0]!['sessionId']])
      assert.equal(String(pSwarm[0]!['promptText']).includes('<active_swarm_group'), false)
      assert.ok(String(pSwarm[1]!['promptText']).includes('<active_swarm_group') && String(pSwarm[1]!['promptText']).includes('role="coordinator"') && String(pSwarm[1]!['promptText']).includes('core:skills.read') && !String(pSwarm[1]!['promptText']).includes('load_skill'))
      assert.equal(String(pSwarm[2]!['promptText']).includes('<active_swarm_group'), false)

      // 5) worktree session_open context
      const cWt = await kernel.conversations.createConversation({ title: 't22-worktree', model: 'acp/ctx-worktree/fake-model-1', cwd: repoDir })
      await kernel.plugins.invokeAction('builtin:worktree', 'worktree_attach_current', {}, { conversationId: cWt.id })
      await kernel.conversations.submitInput(cWt.id, 'inspect attached worktree')
      await waitForConvIdle(kernel, cWt.id, 1)
      const pWt = String(readStateEvents(files.worktree).find((e) => e['event'] === 'session/prompt')!['promptText'])
      assert.ok(pWt.includes('<helmx_session_context>') && pWt.includes('<worktree_context>') && pWt.includes('branch: helmx/spawn-'))
      await kernel.plugins.invokeAction('builtin:worktree', 'worktree_detach_current', { cleanup: true, deleteBranch: true, force: true }, { conversationId: cWt.id })

      // 6) forked subagent session_open context
      faux.setResponses([fauxAssistantMessage('parent baseline reply')])
      await kernel.conversations.submitInput(rootConvId, 'parent baseline prompt')
      await waitForConvIdle(kernel, rootConvId, 1)
      const subRes = (await kernel.plugins.invokeAction('builtin:workflow', 'subagent', { prompt: 'execute forked acp subtask', fork: true, background: false, model: 'acp/ctx-fork/fake-model-1' }, { conversationId: rootConvId })) as { ok?: boolean }
      assert.equal(subRes.ok, true)
      const pFork = String(readStateEvents(files.fork).find((e) => e['event'] === 'session/prompt')!['promptText'])
      assert.ok(pFork.includes('<helmx_session_context>') && pFork.includes('<forked_subagent_context>'))
    }, { fullHub: true }))
})
