/**
 * Approval, security, LLM-switchback handoff, capacity, and lifecycle tests for `builtin:acp`.
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, test } from 'vitest'
import { HelmxError, type AskResult, type BeforeTurnHookPayload } from '@helmx/protocol'
import {
  ACP_AGENTS_DOC,
  ACP_PLUGIN_ID,
  ACP_TURNS_DOC,
  ACP_WORKSPACE_HANDOFF_SECTION_ID,
  type AcpTurnsSessionDoc,
} from '../src/acp.js'
import {
  assertRejectsCode,
  deferred,
  makeConversationSummary,
  waitFor,
} from './helpers/plugin-test-env.js'
import {
  FAKE_ACP_CLI_PATH,
  assistantTextOf,
  createAcpHostHarness,
  readAcpTrace,
} from './helpers/acp-test-harness.js'

describe('builtin:acp approval, security, LLM handoff, and lifecycle', () => {
  const waitRunning = (env: Awaited<ReturnType<typeof createAcpHostHarness>>, convId = 1) =>
    waitFor(() => env.getRuntime(convId)?.activeTurn?.status === 'running', { timeoutMs: 3000 })

  test('approvalMode auto approves tool permissions, NEVER auto-approves interaction_* or elicitation; approvalMode ask uses AskDoc', async (t) => {
    const env = await createAcpHostHarness({
      t,
      onAsk: async (spec): Promise<AskResult> => {
        if (spec.kind === 'question' && spec.decisions?.some((option) => option.value === 'postgres')) {
          return { id: 'ask-q', status: 'answered', decision: 'postgres', answers: {} }
        }
        if (spec.kind === 'question' && Object.hasOwn(spec.inputSchema['properties'] as object, 'envName')) {
          return { id: 'ask-el', status: 'answered', answers: { envName: 'staging' } }
        }
        return { id: 'ask-app', status: 'answered', decision: 'reject_once', answers: {} }
      },
    })

    const cases: Array<{
      id: string; env: Record<string, string>; approvalMode: 'auto' | 'ask'
      prompt: string; expectedAsks: number; askKind?: string; expectedSubstr: string
    }> = [
      { id: 'auto-perm', env: { FAKE_ACP_PERMISSION: '1' }, approvalMode: 'auto', prompt: 'edit', expectedAsks: 0, expectedSubstr: '"optionId":"allow_once"' },
      { id: 'auto-interact', env: { FAKE_ACP_INTERACTION: '1' }, approvalMode: 'auto', prompt: 'ask db', expectedAsks: 1, askKind: 'question', expectedSubstr: '"optionId":"postgres"' },
      { id: 'auto-elicit', env: { FAKE_ACP_ELICITATION: '1' }, approvalMode: 'auto', prompt: 'confirm env', expectedAsks: 2, askKind: 'question', expectedSubstr: '"envName":"staging"' },
      { id: 'ask-perm', env: { FAKE_ACP_PERMISSION: '1' }, approvalMode: 'ask', prompt: 'edit guarded', expectedAsks: 3, askKind: 'approval', expectedSubstr: '"optionId":"reject_once"' },
    ]
    for (const tc of cases) {
      await env.saveAgent({ id: tc.id, env: tc.env, approvalMode: tc.approvalMode, selectedModels: [{ id: 'fake-model-1' }] })
      const msg = await env.runProviderTurn({ conversationId: 1, agentId: tc.id, prompt: tc.prompt })
      assert.equal(msg.stopReason, 'stop')
      assert.ok(assistantTextOf(msg).includes(tc.expectedSubstr))
      assert.equal(env.askSpecs.length, tc.expectedAsks)
      if (tc.askKind) {
        const spec = env.askSpecs.at(-1)!
        assert.equal(spec.kind, tc.askKind)
        assert.equal(spec.cancelOnRestart, true)
      }
    }
  })

  test('awaiting_ask blocks plugin disable with 409 plugin_has_live_tasks and completes cleanly after AskDoc resolution', async (t) => {
    const askGate = deferred<AskResult>()
    const env = await createAcpHostHarness({ t, pluginOpts: { cancelDrainMs: 80 }, onAsk: async () => askGate.promise })
    await env.saveAgent({ id: 'ask-slow', env: { FAKE_ACP_PERMISSION: '1' }, approvalMode: 'ask', selectedModels: [{ id: 'fake-model-1' }] })

    const p = env.runProviderTurn({ conversationId: 1, agentId: 'ask-slow', prompt: 'wait ask' })
    await waitFor(() => env.askSpecs.length === 1, { timeoutMs: 3000 })
    await assertRejectsCode(() => env.host.disable(ACP_PLUGIN_ID), 'plugin_has_live_tasks')
    askGate.resolve({ id: 'ask-1', status: 'answered', decision: 'allow_once', answers: {} })
    const res = await p
    assert.equal(res.stopReason, 'stop')
    assert.ok(assistantTextOf(res).includes('"optionId":"allow_once"'))
  })

  test('conversation actions save write-only secretEnv and probe with temporary overrides', async (t) => {
    const env = await createAcpHostHarness({ t })
    const context = { conversationId: 1 }
    const agent = {
      id: 'sec-agent', name: 'Secret Agent', command: process.execPath, args: [FAKE_ACP_CLI_PATH],
      selectedModels: [{ id: 'fake-model-1' }],
    }
    const secret = 'TOP_SECRET_VALUE_999'
    const saved = await env.host.invokeAction(ACP_PLUGIN_ID, 'save', {
      ...agent, secretEnv: { MY_SECRET_KEY: secret },
    }, context)

    for (const action of ['probe', 'save']) {
      const fields = action === 'save' ? agent : { id: agent.id }
      const placeholder = `{{HX_PASSWORD_${agent.id}}}`
      await assertRejectsCode(() => env.host.invokeAction(ACP_PLUGIN_ID, action, {
        ...fields, secretEnv: { MY_SECRET_KEY: placeholder },
      }, context), 'validation_error')
      assert.equal(env.secretsMap.get('env:sec-agent:MY_SECRET_KEY'), secret)
    }
    const override = 'fake-probe-override'
    const probe = await env.host.invokeAction(ACP_PLUGIN_ID, 'probe', {
      id: agent.id, secretEnv: { MY_SECRET_KEY: override },
    }, context)
    assert.equal(env.pipes.openedInputs.at(-1)?.input.env?.['MY_SECRET_KEY'], override)
    assert.ok(!env.activeRedactions.has(override))
    assert.equal(env.secretsMap.get('env:sec-agent:MY_SECRET_KEY'), secret)
    assert.ok(env.activeRedactions.has(secret))
    const listed = await env.listStatus()
    assert.deepEqual(listed.agents[0]?.secretEnvKeys, ['MY_SECRET_KEY'])
    const publicData = JSON.stringify([saved, probe, listed, env.docStore.peek(`${ACP_PLUGIN_ID}:${ACP_AGENTS_DOC}`)])
    assert.ok(!publicData.includes(secret) && !publicData.includes(override))

    const msg = await env.runProviderTurn({ conversationId: 1, agentId: agent.id, prompt: 'echo secret' })
    const reply = assistantTextOf(msg)
    assert.ok(!reply.includes(secret) && reply.includes('[REDACTED]'))
    assert.ok(!JSON.stringify(env.getTurns(1)).includes(secret))

    await env.host.invokeAction(ACP_PLUGIN_ID, 'save', { ...agent, secretEnv: { MY_SECRET_KEY: null } }, context)
    assert.ok(!env.secretsMap.has('env:sec-agent:MY_SECRET_KEY'))
    assert.ok(!env.activeRedactions.has(secret))
  })

  test('before_turn injects zero legacy catalog and injects <=2 KiB workspace summary ONLY on non-ACP LLM switchback', async (t) => {
    const env = await createAcpHostHarness({ t })
    await env.saveAgent({ id: 'agy', selectedModels: [{ id: 'fake-model-1', supportedThinkingValues: ['low', 'high'] }] })

    const runBeforeTurn = async (model: string): Promise<BeforeTurnHookPayload> => {
      const input: BeforeTurnHookPayload = {
        conversation: makeConversationSummary({ id: 1, model }),
        inputs: [],
        tools: [{ name: 'subagent', description: 'spawn', inputSchema: { type: 'object' }, execute: async () => '' }],
        sections: [],
        messages: [],
      }
      const res = await env.host.runHook('before_turn', input)
      return res.action === 'transform' ? res.value : input
    }

    assert.equal((await runBeforeTurn('faux/faux-1')).sections.length, 0)
    assert.equal((await runBeforeTurn('acp/agy/fake-model-1')).sections.length, 0)

    assert.equal((await env.runProviderTurn({ conversationId: 1, agentId: 'agy', prompt: 'inspect repo' })).stopReason, 'stop')
    assert.equal((await runBeforeTurn('acp/agy/fake-model-1')).sections.length, 0)

    const sec = (await runBeforeTurn('faux/faux-1')).sections.find((s) => s.id === ACP_WORKSPACE_HANDOFF_SECTION_ID)
    assert.ok(sec !== undefined && Buffer.byteLength(sec.text, 'utf8') <= 2048)
    assert.ok(sec.text.includes('read') && sec.text.includes('README.md'))
  })

  test('workspace hand-off is recorded before the summary leaves and is derived from the archive alone', async (t) => {
    const env = await createAcpHostHarness({ t })
    await env.saveAgent({ id: 'agy', selectedModels: [{ id: 'fake-model-1' }] })
    const handoffFor = async (conversationId: number, completionSeq: number): Promise<string | undefined> => {
      const payload: BeforeTurnHookPayload = { conversation: makeConversationSummary({ id: conversationId, completionSeq }), inputs: [], tools: [], sections: [], messages: [] }
      const res = await env.host.runHook('before_turn', payload)
      return (res.action === 'transform' ? res.value : payload).sections.find((s) => s.id === ACP_WORKSPACE_HANDOFF_SECTION_ID)?.text
    }
    const handedTo = (conversationId: number): Array<number | undefined> =>
      (env.sessionDocs.getParsed<AcpTurnsSessionDoc>(ACP_PLUGIN_ID, ACP_TURNS_DOC, conversationId)?.turns ?? []).map((t) => t.llmHandedOverAt)

    await env.runProviderTurn({ conversationId: 1, agentId: 'agy', prompt: 'inspect repo' })
    assert.deepEqual(handedTo(1), [undefined])
    const first = await handoffFor(1, 3)
    assert.ok(first !== undefined)
    assert.deepEqual(handedTo(1), [3])
    assert.equal(await handoffFor(1, 3), first)
    assert.equal(await handoffFor(1, 4), undefined)

    // Reload derives the same answers from durable archive alone
    await env.host.disable(ACP_PLUGIN_ID)
    await env.host.enable(ACP_PLUGIN_ID)
    assert.equal(await handoffFor(1, 3), first)
    assert.equal(await handoffFor(1, 4), undefined)

    // Subsequent ACP turn hands over only new turn
    await env.runProviderTurn({ conversationId: 1, agentId: 'agy', prompt: 'second look' })
    assert.deepEqual(handedTo(1), [3, undefined])
    assert.ok((await handoffFor(1, 5)) !== undefined)
    assert.deepEqual(handedTo(1), [3, 5])

    // Full archive (413) keeps archive intact + falls back to in-memory dedup; rewind retains it
    await env.runProviderTurn({ conversationId: 1, agentId: 'agy', prompt: 'third look' })
    const origPut = env.sessionDocs.put.bind(env.sessionDocs)
    let failWith: HelmxError | null = new HelmxError('plugin_doc_too_large', 'archive is full', 413)
    env.sessionDocs.put = (pid, name, cid, json) => {
      if (failWith && name === ACP_TURNS_DOC && json.includes('llmHandedOverAt')) throw failWith
      origPut(pid, name, cid, json)
    }
    assert.ok((await handoffFor(1, 7)) !== undefined)
    assert.deepEqual(handedTo(1), [3, 5, undefined])
    assert.ok((await handoffFor(1, 7)) !== undefined)
    assert.equal(await handoffFor(1, 8), undefined)
    failWith = null

    await env.emitHostEvent('conversation.entry', { type: 'conversation.entry', conversationId: 1, entry: { id: 901, kind: 'helmx.rewind', data: { omittedEntryIds: [] } } })
    assert.equal(await handoffFor(1, 8), undefined)

    // Non-413 write failure does NOT hide behind in-memory fallback
    await env.runProviderTurn({ conversationId: 1, agentId: 'agy', prompt: 'fourth look' })
    failWith = new HelmxError('store_flush_failed', 'disk is failing', 500)
    assert.ok((await handoffFor(1, 9)) !== undefined)
    assert.deepEqual(handedTo(1), [3, 5, undefined, undefined])
    failWith = null
    assert.ok((await handoffFor(1, 9)) !== undefined)
    assert.deepEqual(handedTo(1), [3, 5, undefined, 9])

    // Fork inherits archived turns unannounced and tracks its own hand-over
    await env.emitHostEvent('conversation.upsert', {
      type: 'conversation.upsert',
      conversation: { ...env.conversations.get(2)!, completionSeq: 0, forkedFrom: { conversationId: 1 } },
    })
    assert.deepEqual(handedTo(2), [undefined, undefined, undefined, undefined])
    assert.ok((await handoffFor(2, 0)) !== undefined)
    assert.deepEqual(handedTo(2), [0, 0, 0, 0])
    assert.equal(await handoffFor(2, 1), undefined)
  })

  test('capacity LRU idle eviction, 409 acp_agent_busy, conversation.deleted cleanup, and archive park', async (t) => {
    const env = await createAcpHostHarness({ t })
    await env.saveAgent({ id: 'cap1', env: { FAKE_ACP_DELAY_MS: '350' }, maxConcurrentSessions: 1, selectedModels: [{ id: 'fake-model-1' }] })

    const firstTurn = env.runProviderTurn({ conversationId: 1, agentId: 'cap1', prompt: 'slot 1' })
    await waitRunning(env, 1)

    // Archiving upsert while running MUST NOT interrupt in-flight turn
    await env.emitHostEvent('conversation.upsert', { type: 'conversation.upsert', conversation: { ...env.conversations.get(1)!, tags: ['swarm-worker-archived'] } })
    assert.equal(env.getRuntime(1)?.activeTurn?.status, 'running')

    await assertRejectsCode(() => env.host.invokeAction(ACP_PLUGIN_ID, 'remove', { id: 'cap1' }), 'acp_agent_busy', 409)
    await assertRejectsCode(() => env.saveAgent({ id: 'cap1', name: 'Cap 1 Renamed', maxConcurrentSessions: 2, selectedModels: [{ id: 'fake-model-1' }] }), 'acp_agent_busy', 409)

    assert.equal((await firstTurn).stopReason, 'stop')
    // LRU evicts idle slot 1 for conv 2
    assert.equal((await env.runProviderTurn({ conversationId: 2, agentId: 'cap1', prompt: 'slot 2 after idle' })).stopReason, 'stop')

    // Archiving upsert immediately parks warm idle slot 2
    assert.equal(env.getRuntime(2)?.processState, 'warm')
    await env.emitHostEvent('conversation.upsert', { type: 'conversation.upsert', conversation: { ...env.conversations.get(2)!, completionSeq: 1, tags: ['swarm-worker-archived'] } })
    assert.equal(env.getRuntime(2)?.processState, 'standby')
    assert.equal((await env.listStatus()).warmIdleProcesses, 0)

    // conversation.deleted cleans warm slot
    assert.equal((await env.runProviderTurn({ conversationId: 2, agentId: 'cap1', prompt: 'slot 2 warm again' })).stopReason, 'stop')
    await env.emitHostEvent('conversation.deleted', { type: 'conversation.deleted', conversationId: 2 })
    assert.equal((await env.listStatus()).warmIdleProcesses, 0)

    // Warm idle processes do NOT block plugin disable
    assert.equal((await env.runProviderTurn({ conversationId: 1, agentId: 'cap1', prompt: 'warm before disable' })).stopReason, 'stop')
    await env.host.disable(ACP_PLUGIN_ID)
    assert.equal(env.host.list().find((p) => p.id === ACP_PLUGIN_ID)?.enabled, false)
  })

  test('silent turns run without an arbitrary inactivity cutoff and FIFO capacity waiters drain on slot release or abort', async (t) => {
    const env = await createAcpHostHarness({ t })
    await env.saveAgent({ id: 'unlimited-agent', env: { FAKE_ACP_DELAY_MS: '250' }, maxConcurrentSessions: 1, selectedModels: [{ id: 'fake-model-1' }] })

    const turn1 = env.runProviderTurn({ conversationId: 1, agentId: 'unlimited-agent', prompt: 'first long silent turn' })
    await waitRunning(env, 1)
    const turn2 = env.runProviderTurn({ conversationId: 2, agentId: 'unlimited-agent', prompt: 'queued behind slot 1' })
    const [res1, res2] = await Promise.all([turn1, turn2])
    assert.equal(res1.stopReason, 'stop')
    assert.equal(res2.stopReason, 'stop')

    const turn3 = env.runProviderTurn({ conversationId: 1, agentId: 'unlimited-agent', prompt: 'hold slot again' })
    await waitRunning(env, 1)
    const abortCtrl = new AbortController()
    const turn4 = env.runProviderTurn({ conversationId: 2, agentId: 'unlimited-agent', prompt: 'abort while queued', signal: abortCtrl.signal })
    abortCtrl.abort()
    assert.equal((await turn4).stopReason, 'aborted')
    assert.equal((await turn3).stopReason, 'stop')
  })

  test('scoped form elicitation advertisement, retry-noise suppression, and broken-slot self-healing on session loss', async (t) => {
    const env = await createAcpHostHarness({ t })
    const stateFile = join(env.tmp, 'heal-state.json')

    await env.host.invokeAction(ACP_PLUGIN_ID, 'probe', {
      nodeId: 'local', command: process.execPath, args: [FAKE_ACP_CLI_PATH], env: { FAKE_ACP_STATE_FILE: stateFile },
    })
    await env.saveAgent({
      id: 'heal-agent',
      env: { FAKE_ACP_STATE_FILE: stateFile, FAKE_ACP_RETRY_NOISE: '1', FAKE_ACP_SESSION_LOST_ON_TURN_2: '1' },
      selectedModels: [{ id: 'fake-model-1' }],
    })

    const msg1 = await env.runProviderTurn({ conversationId: 1, agentId: 'heal-agent', prompt: 'hello one' })
    assert.equal(msg1.stopReason, 'stop')
    assert.equal(assistantTextOf(msg1).includes('Model produced invalid output'), false)
    assert.match(assistantTextOf(msg1), /echo=hello one/)

    const history = [{ role: 'user' as const, content: 'hello one', timestamp: Date.now() }, msg1]
    const msg2 = await env.runProviderTurn({ conversationId: 1, agentId: 'heal-agent', prompt: 'hello two', history })
    assert.equal(msg2.stopReason, 'error')
    assert.match(msg2.errorMessage ?? '', /Failed to rebuild agent/)
    assert.equal(env.getBinding(1), null, 'poisoned session binding must be cleared on session loss')

    const msg3 = await env.runProviderTurn({ conversationId: 1, agentId: 'heal-agent', prompt: 'hello three', history })
    assert.equal(msg3.stopReason, 'stop')
    assert.match(assistantTextOf(msg3), /turn=1 .*<conversation_history_handoff>/)

    const inits = readAcpTrace(stateFile).filter((e) => e['event'] === 'initialize') as Array<{ pid: number; clientCapabilities?: Record<string, unknown> }>
    assert.equal(inits.length, 3)
    assert.equal('elicitation' in (inits[0]!.clientCapabilities ?? {}), false)
    assert.deepEqual(inits[1]!.clientCapabilities?.['elicitation'], { form: {} })
    assert.deepEqual(inits[2]!.clientCapabilities?.['elicitation'], { form: {} })
    assert.notEqual(inits[1]!.pid, inits[2]!.pid)
  })
})
