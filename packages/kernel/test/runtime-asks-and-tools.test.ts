/**
 * KernelRuntime Ask CAS, tool execution & native subagent integration tests:
 * Ask CAS/restart boundaries, runGate timeouts/diagnostics, and native spawnAgent.
 */
import { rejectsCode, throwsCode } from './helpers/errors.js'
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { type AgentGateResult, type HelmxEvent } from '@helmx/protocol'
import { spawnChild } from './helpers/spawn-fixture.js'
import { assertSpawnRequestTitle, normalizeSpawnTitle } from '../src/runtime/spawn.js'
import { withResource, assertRejectsCode, useTempDir, waitFor } from './helpers.js'
import { submitAndWait, openRuntime, openTestRuntime, waitForPendingAsk } from './helpers/runtime-fixture.js'
import { makeTestPlugin } from './helpers/plugin-fixture.js'

const CONFIRM_SCHEMA = { type: 'object', additionalProperties: false, properties: { confirm: { type: 'boolean', title: 'confirm' } } }

describe('Ask CAS and persistence boundaries', () => {
  it('CAS: stale seq 409, creation self-bump does not self-supersede, later advance supersedes, unwatermarked conflict 409', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-ask-cas-' })

    // 1. Explicit expectedStateSeq: stale 9 -> 409, matching 10 -> answered
    const p0 = kernel.asks.createAsk({ conversationId: 1, title: 'terminal confirm', expectedStateSeq: 10, kind: 'approval' as const, inputSchema: CONFIRM_SCHEMA })
    const ask0 = await waitForPendingAsk(kernel)
    await assertRejectsCode(() => kernel.asks.answerAsk(ask0.id, { answers: { confirm: true }, expectedStateSeq: 9 }), 'ask_state_conflict', 409)
    assert.equal((await kernel.asks.answerAsk(ask0.id, { answers: { confirm: true }, expectedStateSeq: 10 })).status, 'answered')
    assert.equal(kernel.asks.listAsks('pending').length, 0)
    assert.deepEqual((await p0).answers, { confirm: true })

    // 2. Live stateChangeSeq: createAsk own blocked bump does not self-supersede
    const seq1 = kernel.conversations.getConversation(1).stateChangeSeq
    const p1 = kernel.asks.createAsk({ conversationId: 1, title: 'no external change', expectedStateSeq: seq1, kind: 'approval' as const, inputSchema: CONFIRM_SCHEMA })
    const ask1 = await waitForPendingAsk(kernel, 1)
    assert.equal((await kernel.asks.answerAsk(ask1.id, { answers: { confirm: true }, expectedStateSeq: seq1 })).status, 'answered')
    assert.deepEqual((await p1).answers, { confirm: true })

    // 3. External conversation update advances seq -> answerAsk auto-supersedes
    const seq2 = kernel.conversations.getConversation(1).stateChangeSeq
    const p2 = kernel.asks.createAsk({ conversationId: 1, title: 'superseded after update', expectedStateSeq: seq2, kind: 'approval' as const, inputSchema: CONFIRM_SCHEMA })
    const ask2 = await waitForPendingAsk(kernel, 1)
    await kernel.conversations.updateConversation(1, { title: 'state moved forward' })
    await assertRejectsCode(() => kernel.asks.answerAsk(ask2.id, { answers: { confirm: true }, expectedStateSeq: seq2 }), 'ask_state_conflict', 409)
    const s2 = await p2
    assert.equal(s2.status, 'superseded')
    assert.deepEqual(s2.answers, {})

    // 4. Unwatermarked ask: stale client seq -> 409 without cancelling; current seq -> answered
    const p3 = kernel.asks.createAsk({ conversationId: 1, title: 'client seq guard', kind: 'approval' as const, inputSchema: CONFIRM_SCHEMA })
    const ask3 = await waitForPendingAsk(kernel, 1)
    const seqWhilePending = kernel.conversations.getConversation(1).stateChangeSeq
    await kernel.conversations.updateConversation(1, { title: 'another advance' })
    await assertRejectsCode(() => kernel.asks.answerAsk(ask3.id, { answers: { confirm: true }, expectedStateSeq: seqWhilePending }), 'ask_state_conflict', 409)
    assert.equal((await kernel.asks.answerAsk(ask3.id, { answers: { confirm: true }, expectedStateSeq: kernel.conversations.getConversation(1).stateChangeSeq })).status, 'answered')
    assert.equal((await p3).status, 'answered')
  })

  it('keeps sibling approvals current through creation, settlement and restart while real state changes still expire older requests', async (t) => {
    const dir = useTempDir(t, 'helmx-ask-siblings-')
    const bSeq = await withResource(openRuntime(dir), async (kernel) => {
      const a = kernel.asks.createAsk({ id: 'a', kind: 'approval', conversationId: 1, title: 'A', inputSchema: CONFIRM_SCHEMA,
        expectedStateSeq: kernel.conversations.getConversation(1).stateChangeSeq })
      await waitFor(() => kernel.conversations.getConversation(1).pendingAskCount === 1)
      const b = kernel.asks.createAsk({ id: 'b', kind: 'approval', conversationId: 1, title: 'B', inputSchema: CONFIRM_SCHEMA,
        expectedStateSeq: kernel.conversations.getConversation(1).stateChangeSeq })
      await waitFor(() => kernel.conversations.getConversation(1).pendingAskCount === 2)
      const aSeq = kernel.asks.getAsk('a')!.expectedStateSeq!
      const bSeq = kernel.asks.getAsk('b')!.expectedStateSeq!
      assert.ok(bSeq > aSeq)
      await assertRejectsCode(() => kernel.asks.answerAsk('a', { answers: { confirm: true }, expectedStateSeq: bSeq }), 'ask_state_conflict', 409)
      assert.equal((await kernel.asks.answerAsk('a', { answers: { confirm: true }, expectedStateSeq: aSeq })).status, 'answered')
      assert.equal((await a).status, 'answered')
      assert.equal(kernel.asks.getAsk('b')?.expectedStateSeq, bSeq)
      const volatile = kernel.asks.createAsk({ id: 'restart-volatile', kind: 'approval', conversationId: 1, title: 'Restart only',
        inputSchema: CONFIRM_SCHEMA, cancelOnRestart: true, expectedStateSeq: kernel.conversations.getConversation(1).stateChangeSeq })
      void volatile.catch(() => {})
      await waitFor(() => kernel.conversations.getConversation(1).pendingAskCount === 2)
      assert.equal(kernel.asks.listAsks('pending').find(({ id }) => id === 'restart-volatile')?.cancelOnRestart, true)
      void b.catch(() => {})
      return bSeq
    })

    const kernel = await openTestRuntime(t, { dir })
    assert.equal(kernel.asks.getAsk('restart-volatile')?.status, 'superseded')
    assert.equal(kernel.conversations.getConversation(1).status, 'blocked')
    assert.equal(kernel.conversations.getConversation(1).pendingAskCount, 1)
    assert.equal(kernel.conversations.getConversation(1).pendingAskSince, kernel.asks.getAsk('b')?.createdAt)
    assert.equal((await kernel.asks.answerAsk('b', { answers: { confirm: true }, expectedStateSeq: bSeq })).status, 'answered')
    const old = kernel.asks.createAsk({ id: 'old', kind: 'approval', conversationId: 1, title: 'Old', inputSchema: CONFIRM_SCHEMA,
      expectedStateSeq: kernel.conversations.getConversation(1).stateChangeSeq })
    await waitFor(() => kernel.conversations.getConversation(1).pendingAskCount === 1)
    await kernel.conversations.updateConversation(1, { title: 'A real conversation change' })
    const current = kernel.asks.createAsk({ id: 'current', kind: 'approval', conversationId: 1, title: 'Current', inputSchema: CONFIRM_SCHEMA,
      expectedStateSeq: kernel.conversations.getConversation(1).stateChangeSeq })
    await waitFor(() => kernel.conversations.getConversation(1).pendingAskCount === 2)
    await assertRejectsCode(() => kernel.asks.answerAsk('old', { answers: { confirm: true }, expectedStateSeq: kernel.asks.getAsk('old')!.expectedStateSeq }), 'ask_state_conflict', 409)
    assert.deepEqual((await old).answers, {})
    assert.equal((await kernel.asks.answerAsk('current', { answers: { confirm: true }, expectedStateSeq: kernel.asks.getAsk('current')!.expectedStateSeq })).status, 'answered')
    assert.equal((await current).status, 'answered')
  })

  it('CAS survives process restart: creation self-bump persists, post-restart state advance supersedes, pending asks retained', async (t) => {
    const dir = useTempDir(t, 'helmx-cas-restart-')
    const { ask1Id, seq1 } = await withResource(openRuntime(dir), async (k1) => {
      const seq1 = k1.conversations.getConversation(1).stateChangeSeq
      void k1.asks.createAsk({ conversationId: 1, title: 'restart confirm', expectedStateSeq: seq1, kind: 'approval' as const, inputSchema: CONFIRM_SCHEMA }).catch(() => {})
      const ask1Id = (await waitForPendingAsk(k1, 1)).id
      assert.equal(k1.conversations.getConversation(1).stateChangeSeq, seq1 + 1)
      return { ask1Id, seq1 }
    })

    const { ask2Id, seq2 } = await withResource(openRuntime(dir), async (k2) => {
      const restored = k2.asks.listAsks('pending').find((a) => a.id === ask1Id)
      assert.ok(restored)
      assert.equal(restored.expectedStateSeq, seq1)
      const conv = k2.conversations.getConversation(1)
      assert.equal(conv.stateChangeSeq, seq1 + 1)
      assert.equal(conv.status, 'blocked')
      assert.equal(conv.pendingAskCount, 1)
      assert.equal(conv.pendingAskSince, restored.createdAt)
      assert.deepEqual(k2.events.currentSnapshot().pendingAsks.map(({ id }) => id), [ask1Id])

      await assertRejectsCode(() => k2.asks.answerAsk(ask1Id, { answers: { confirm: true }, expectedStateSeq: seq1 - 1 }), 'ask_state_conflict', 409)
      assert.equal((await k2.asks.answerAsk(ask1Id, { answers: { confirm: true }, expectedStateSeq: seq1 })).status, 'answered')

      const seq2 = k2.conversations.getConversation(1).stateChangeSeq
      void k2.asks.createAsk({ conversationId: 1, title: 'restart supersede', expectedStateSeq: seq2, kind: 'approval' as const, inputSchema: CONFIRM_SCHEMA }).catch(() => {})
      const ask2Id = (await waitForPendingAsk(k2, 1)).id
      return { ask2Id, seq2 }
    })

    const k3 = await openTestRuntime(t, { dir })
    assert.equal(k3.asks.listAsks('pending').length, 1)
    await k3.conversations.updateConversation(1, { title: 'advanced after restart' })
    await assertRejectsCode(() => k3.asks.answerAsk(ask2Id, { answers: { confirm: true }, expectedStateSeq: seq2 }), 'ask_state_conflict', 409)
  })

  it('drops an approval when a schema value becomes secret between persistence and first publication', async (t) => {
    const dir = useTempDir(t, 'helmx-ask-late-secret-')
    const id = 'late-registration'
    const secret = 'LATE_REGISTERED_SCHEMA_DEFAULT'
    await withResource(openRuntime(dir), async (kernel) => {
      const events: HelmxEvent[] = []
      let duringRegistration: unknown
      kernel.events.subscribe(({ event }) => {
        events.push(event)
        if (event.type === 'conversation.upsert' && 'conversation' in event && event.conversation.pendingAskCount === 1) {
          kernel.stash.addRedaction(secret)
          duringRegistration = [kernel.asks.getAsk(id), kernel.asks.listAsks('pending'), kernel.events.currentSnapshot().pendingAsks]
        }
      })
      await assertRejectsCode(() => kernel.asks.createAsk({
        id, conversationId: 1, kind: 'approval', title: 'Confirm',
        inputSchema: { type: 'object', properties: { value: { type: 'string', default: secret } } },
      }), 'validation_error', 400)
      assert.deepEqual(duringRegistration, [undefined, [], []])
      assert.deepEqual(events.filter((event) => event.type.startsWith('ask.')), [
        { type: 'ask.resolved', askId: id, status: 'cancelled', answers: {} },
      ])
      assert.equal(kernel.conversations.getConversation(1).pendingAskCount, 0)
      await assertRejectsCode(() => kernel.asks.answerAsk(id, { answers: {} }), 'not_found', 404)
    })
    const reopened = await openTestRuntime(t, { dir })
    assert.equal(reopened.asks.getAsk(id), undefined)
    assert.deepEqual(reopened.asks.listAsks('pending'), [])
  })

  it('createConversation validates ownedBy before creating SDK conversation (no orphan row across restart)', async (t) => {
    const dir = useTempDir(t, 'helmx-ownedby-preflight-')
    await withResource(openRuntime(dir), async (k1) => {
      const initialIds = k1.conversations.listConversations().map((c) => c.id)
      await assertRejectsCode(
        () => k1.conversations.createConversation({ title: 'should-not-exist', ownedBy: 'invalid-owner' as never }),
        'validation_error',
        400,
      )
      assert.deepEqual(k1.conversations.listConversations().map((c) => c.id), initialIds)
    })
    const reopened = await openTestRuntime(t, { dir })
    assert.equal(reopened.conversations.listConversations().length, 1)
  })
})

describe('real tool execution', () => {
  it('runGate executes ok/fail commands', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-tool-exec-' })
    assert.equal((await kernel.agentSpawn.runGate('true', { conversationId: 1 })).ok, true)
    const fail = await kernel.agentSpawn.runGate('exit 3', { conversationId: 1 })
    assert.equal(fail.ok, false)
    assert.equal(typeof fail.output, 'string')
  })

  it('spawn gate handles failures, timeout kill, 4000-char tail, invalid gateTimeoutMs, and >1 MiB passing output', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-gate-' })

    const spawn = (gate: string, reports: AgentGateResult[], gateTimeoutMs?: number) =>
      kernel.agentSpawn.spawnAgent({
        parentConversationId: 1, prompt: 'work', gate, gateTimeoutMs,
        onGateResult: (result) => reports.push({ ...result }),
      })
    for (const bad of [0, -5, 1.5, Number.NaN, 1_800_001]) {
      await rejectsCode(spawn('true', [], bad), 'validation_error', undefined, 'gateTimeoutMs')
    }
    kernel.__faux.setResponses([fauxAssistantMessage('answer')])
    await rejectsCode(kernel.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: 'work', gate: 'exit 1' }), 'gate_failed')

    // Both failure surfaces must retain exit status and bounded diagnostics.
    for (const [gate, timeout, exitCode, marker] of [
      ['sleep 30', 400, null, 'timeout'],
      [`python3 -c "print('A'*5000)"; echo gate-out-marker; exit 3`, undefined, 3, 'gate-out-marker'],
    ] as const) {
      const reports: AgentGateResult[] = []
      kernel.__faux.setResponses([fauxAssistantMessage('answer')])
      const started = Date.now()
      const err = await rejectsCode(spawn(gate, reports, timeout), 'gate_failed')
      const details = err.details as AgentGateResult
      assert.equal(reports.length, 1)
      assert.equal(reports[0]!.ok, false)
      for (const result of [details, reports[0]!]) {
        assert.deepEqual([result.exitCode, result.timedOut], [exitCode, exitCode === null])
        assert.ok(typeof result.output === 'string' && result.output.includes(marker))
      }
      if (timeout) {
        assert.ok(Date.now() - started < 15_000)
        assert.match(err.message, /timeout/)
      } else assert.ok(details.output.length <= 4000)
    }

    // Passing command >1 MiB passes with bounded diagnostics
    kernel.__faux.setResponses([fauxAssistantMessage('answer')])
    const passReports: AgentGateResult[] = []
    const passRes = await spawn(`head -c 1500000 /dev/zero | tr '\\0' 'A'; echo; echo gate-pass-marker`, passReports)
    assert.equal(passRes, 'answer')
    assert.deepEqual([passReports.length, passReports[0]!.ok, passReports[0]!.exitCode, passReports[0]!.timedOut], [1, true, 0, false])
    assert.ok(passReports[0]!.output.includes('gate-pass-marker') && !passReports[0]!.output.includes('output_limit_exceeded'))
    assert.ok(passReports[0]!.output.length < 70_000)
  })
})

describe('native subagent', () => {
  it('validates schema, reports onResolved, handles resume/failures/unsupported runtimes', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-spawn-' })
    kernel.__faux.setResponses([
      fauxAssistantMessage('{"answer": 42}'),
      fauxAssistantMessage('not JSON'),
      fauxAssistantMessage('still not JSON'),
      fauxAssistantMessage('first run result'),
      fauxAssistantMessage('resume result'),
    ])

    const { childId, result, resolved } = await spawnChild(kernel, {
      prompt: 'compute answer',
      schema: { type: 'object', properties: { answer: { type: 'number' } }, required: ['answer'] },
    })
    assert.deepEqual(result, { answer: 42 })
    assert.ok(childId > 1 && typeof resolved.effectiveCwd === 'string' && resolved.effectiveCwd.length > 0)
    assert.deepEqual(kernel.conversations.getConversation(childId).tags, [])

    await assertRejectsCode(
      () => kernel.agentSpawn.spawnAgent({
        parentConversationId: 1, prompt: 'return JSON',
        schema: { type: 'object', properties: { a: { type: 'number' } }, required: ['a'] },
      }),
      'schema_validation_failed',
    )
    for (const opts of [{ agentType: 'herdr:agy' }, { isolation: 'worktree' }] as const) {
      await rejectsCode(kernel.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: 'x', ...opts }), 'unsupported_runtime')
    }

    assert.equal(await kernel.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: 'round 1', agentId: 'task-1' }), 'first run result')
    assert.equal(await kernel.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: 'continue', resume: 'task-1' }), 'resume result')
  })

  it('title boundary validation rejects non-strings, control chars, and bad hook rewrites without creating convs', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-spawn-title-' })
    const convCountBefore = kernel.conversations.listConversations().length
    const callsBefore = kernel.__faux.state.callCount

    for (const badTitle of [123, null, {}, ['bad'], 'bad\u0000title', 'line1\nline2', 'tab\ttitle', 'cr\rtitle', 'del\u007ftitle']) {
      throwsCode(() => assertSpawnRequestTitle(badTitle), 'validation_error')
      await assertRejectsCode(
        () => kernel.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: 'bad title', title: badTitle as never }),
        'validation_error',
        400,
      )
    }

    await kernel.plugins.register(makeTestPlugin('test:bad-title-hook', (ctx) => { ctx.hook.onAgentSpawn(async (req, next) => next({ ...req, title: 'hook\nbad' })) }))
    await assertRejectsCode(
      () => kernel.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: 'hook bad', title: 'clean request title' }),
      'validation_error',
      400,
    )
    assert.equal(kernel.conversations.listConversations().length, convCountBefore)
    assert.equal(kernel.__faux.state.callCount, callsBefore)
  })

  it('normalizes title (trim, redact secrets, cap 120, blank fallback) and preserves title on resume', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-spawn-norm-' })
    const d1 = kernel.services.stash.addRedaction('secret-token-xyz-987')
    const d2 = kernel.stash.addRedaction('global-secret-456')
    t.onTestFinished(() => { d1(); d2() })

    kernel.__faux.setResponses([
      fauxAssistantMessage('custom done'),
      fauxAssistantMessage('secret done'),
      fauxAssistantMessage('long done'),
      fauxAssistantMessage('blank done'),
      fauxAssistantMessage('resumed done'),
    ])
    const { childId: child1 } = await spawnChild(kernel, { prompt: 'inspect build', title: '  Inspect build failure  ' })
    assert.equal(kernel.conversations.getConversation(child1).title, 'Inspect build failure')

    const { childId: child2 } = await spawnChild(kernel, { prompt: 'check token', title: '  Check secret-token-xyz-987 and global-secret-456  ' })
    const t2 = kernel.conversations.getConversation(child2).title
    assert.ok(!t2.includes('secret-token-xyz-987') && !t2.includes('global-secret-456') && t2.includes('[REDACTED'))

    const { childId: child3 } = await spawnChild(kernel, { prompt: 'long title', title: `  ${'x'.repeat(160)}  ` })
    assert.equal(kernel.conversations.getConversation(child3).title, 'x'.repeat(120))

    const { childId: child4 } = await spawnChild(kernel, { prompt: 'blank title', title: '   ' })
    assert.equal(kernel.conversations.getConversation(child4).title, `subagent ${child4}`)
    assert.equal(normalizeSpawnTitle(undefined, 99), 'subagent 99')
    assert.equal(normalizeSpawnTitle('   ', 99), 'subagent 99')

    await spawnChild(kernel, { prompt: 'continue build check', title: 'Attempted overwrite on resume', resume: String(child1) })
    assert.equal(kernel.conversations.getConversation(child1).title, 'Inspect build failure')
  })
})
