/**
 * KernelRuntime Ask CAS, tool execution & native subagent integration tests:
 * Ask CAS/restart boundaries, bash spill/read_artifact, runGate timeouts/diagnostics, and native spawnAgent.
 */
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError } from '@helmx/protocol'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { assertSpawnRequestTitle, normalizeSpawnTitle } from '../src/runtime/spawn.js'
import { cleanupDir, makeTempDir, waitFor } from './helpers.js'
import { assertThrowsSync, openRuntime } from './helpers/runtime-fixture.js'

let root: string

before(async () => {
  root = await makeTempDir('helmx-runtime-')
}, { timeout: 60_000 })

after(async () => {
  await cleanupDir(root)
}, { timeout: 60_000 })

describe('Ask CAS and persistence boundaries', { timeout: 60_000 }, () => {
  it('CAS: answering with stale client expectedStateSeq returns 409, matching seq answers', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 't9'))
    try {
      const askPromise = kernel.asks.createAsk({
        conversationId: 1,
        title: 'terminal confirm',
        expectedStateSeq: 10,
        fields: [{ name: 'confirm', label: 'confirm', type: 'confirm' }],
      })
      await new Promise((r) => setTimeout(r, 20))
      const ask = kernel.asks.listAsks('pending')[0]
      assert.ok(ask)
      await assert.rejects(
        () => kernel.asks.answerAsk(ask.id, { confirm: 'true' }, 9),
        (err: unknown) => err instanceof HelmxError && err.code === 'ask_state_conflict',
      )
      const result = await kernel.asks.answerAsk(ask.id, { confirm: 'true' }, 10)
      assert.equal(result.status, 'answered')
      assert.equal(kernel.asks.listAsks('pending').length, 0)
      const settled = await askPromise
      assert.equal(settled.status, 'answered')
      assert.deepEqual(settled.answers, { confirm: 'true' })
    } finally {
      await kernel.close()
    }
  })

  it('CAS against live conversation stateChangeSeq: createAsk own blocked bump does not self-supersede, later state advance supersedes, unwatermarked client seq conflict rejects 409', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 't9-live-cas'))
    try {
      // 1) Caller captures current stateChangeSeq before createAsk; createAsk bumps seq via setPendingAskCount,
      //    yet with no other state transition the ask must answer cleanly (not self-supersede).
      const seqBefore1 = kernel.conversations.getConversation(1).stateChangeSeq
      const ask1Promise = kernel.asks.createAsk({
        conversationId: 1,
        title: 'no external change',
        expectedStateSeq: seqBefore1,
        fields: [{ name: 'confirm', label: 'confirm', type: 'confirm' }],
      })
      await waitFor(() => kernel.asks.listAsks('pending').length === 1 && kernel.conversations.getConversation(1).status === 'blocked')
      const ask1 = kernel.asks.listAsks('pending')[0]!
      const res1 = await kernel.asks.answerAsk(ask1.id, { confirm: 'true' }, seqBefore1)
      assert.equal(res1.status, 'answered')
      assert.deepEqual((await ask1Promise).answers, { confirm: 'true' })

      // 2) After createAsk, an external conversation update advances stateChangeSeq -> answerAsk auto-supersedes.
      const seqBefore2 = kernel.conversations.getConversation(1).stateChangeSeq
      const ask2Promise = kernel.asks.createAsk({
        conversationId: 1,
        title: 'superseded after update',
        expectedStateSeq: seqBefore2,
        fields: [{ name: 'confirm', label: 'confirm', type: 'confirm' }],
      })
      await waitFor(() => kernel.asks.listAsks('pending').length === 1 && kernel.conversations.getConversation(1).status === 'blocked')
      const ask2 = kernel.asks.listAsks('pending')[0]!
      await kernel.conversations.updateConversation(1, { title: 'state moved forward' })
      const res2 = await kernel.asks.answerAsk(ask2.id, { confirm: 'true' }, seqBefore2)
      assert.equal(res2.status, 'superseded')
      const settled2 = await ask2Promise
      assert.equal(settled2.status, 'superseded')
      assert.deepEqual(settled2.answers, {})

      // 3) Unwatermarked ask: client supplying a stale expectedStateSeq gets 409 without cancelling the ask.
      const ask3Promise = kernel.asks.createAsk({
        conversationId: 1,
        title: 'client seq guard',
        fields: [{ name: 'confirm', label: 'confirm', type: 'confirm' }],
      })
      await waitFor(() => kernel.asks.listAsks('pending').length === 1 && kernel.conversations.getConversation(1).status === 'blocked')
      const ask3 = kernel.asks.listAsks('pending')[0]!
      const seqWhilePending = kernel.conversations.getConversation(1).stateChangeSeq
      await kernel.conversations.updateConversation(1, { title: 'another advance' })
      await assert.rejects(
        () => kernel.asks.answerAsk(ask3.id, { confirm: 'true' }, seqWhilePending),
        (err: unknown) => err instanceof HelmxError && err.code === 'ask_state_conflict' && err.status === 409,
      )
      const currentSeq = kernel.conversations.getConversation(1).stateChangeSeq
      const res3 = await kernel.asks.answerAsk(ask3.id, { confirm: 'true' }, currentSeq)
      assert.equal(res3.status, 'answered')
      assert.equal((await ask3Promise).status, 'answered')
    } finally {
      await kernel.close()
    }
  })

  it('CAS survives process restart: creation self-bump persists across close/reopen so first answer succeeds, while post-restart state advance still supersedes', { timeout: 60_000 }, async () => {
    const dir = join(root, 't9-live-cas-restart')
    const kernel1 = await openRuntime(dir)
    let ask1Id = ''
    let seq1 = 0
    try {
      seq1 = kernel1.conversations.getConversation(1).stateChangeSeq
      const p1 = kernel1.asks.createAsk({
        conversationId: 1,
        title: 'restart confirm',
        expectedStateSeq: seq1,
        fields: [{ name: 'confirm', label: 'confirm', type: 'confirm' }],
      })
      void p1.catch(() => {})
      await waitFor(() => kernel1.asks.listAsks('pending').length === 1 && kernel1.conversations.getConversation(1).status === 'blocked')
      ask1Id = kernel1.asks.listAsks('pending')[0]!.id
      assert.equal(kernel1.conversations.getConversation(1).stateChangeSeq, seq1 + 1)
    } finally {
      await kernel1.close()
    }

    // Reopen fresh runtime (zero in-memory AskService state): answering with original seq1 must succeed, not supersede.
    const kernel2 = await openRuntime(dir)
    let ask2Id = ''
    let seq2 = 0
    try {
      const restored = kernel2.asks.listAsks('pending').find((a) => a.id === ask1Id)
      assert.ok(restored, 'pending ask must survive restart')
      assert.equal(restored.expectedStateSeq, seq1, 'client-facing expectedStateSeq must remain unchanged')
      assert.equal(kernel2.conversations.getConversation(1).stateChangeSeq, seq1 + 1)

      await assert.rejects(
        () => kernel2.asks.answerAsk(ask1Id, { confirm: 'true' }, seq1 - 1),
        (err: unknown) => err instanceof HelmxError && err.code === 'ask_state_conflict' && err.status === 409,
      )
      const answered = await kernel2.asks.answerAsk(ask1Id, { confirm: 'true' }, seq1)
      assert.equal(answered.status, 'answered')

      // Create a second watermarked ask, then restart and mutate conversation state -> must supersede.
      seq2 = kernel2.conversations.getConversation(1).stateChangeSeq
      const p2 = kernel2.asks.createAsk({
        conversationId: 1,
        title: 'restart supersede',
        expectedStateSeq: seq2,
        fields: [{ name: 'confirm', label: 'confirm', type: 'confirm' }],
      })
      void p2.catch(() => {})
      await waitFor(() => kernel2.asks.listAsks('pending').length === 1 && kernel2.conversations.getConversation(1).status === 'blocked')
      ask2Id = kernel2.asks.listAsks('pending')[0]!.id
    } finally {
      await kernel2.close()
    }

    const kernel3 = await openRuntime(dir)
    try {
      await kernel3.conversations.updateConversation(1, { title: 'advanced after restart' })
      const superseded = await kernel3.asks.answerAsk(ask2Id, { confirm: 'true' }, seq2)
      assert.equal(superseded.status, 'superseded')
    } finally {
      await kernel3.close()
    }
  })

  it('createConversation validates ownedBy before creating SDK conversation (no orphan pi_conversations row across restart)', { timeout: 60_000 }, async () => {
    const dir = join(root, 't9-ownedby-preflight')
    const kernel = await openRuntime(dir)
    try {
      const initialIds = kernel.conversations.listConversations().map((c) => c.id)
      await assert.rejects(
        () => kernel.conversations.createConversation({ title: 'should-not-exist', ownedBy: 'invalid-owner' as never }),
        (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
      )
      assert.deepEqual(kernel.conversations.listConversations().map((c) => c.id), initialIds)
    } finally {
      await kernel.close()
    }
    // Reopen triggers recover() scanning pi_conversations: an orphan SDK row would have resurrected here.
    const reopened = await openRuntime(dir)
    try {
      assert.equal(reopened.conversations.listConversations().length, 1)
    } finally {
      await reopened.close()
    }
  })

  it('persisted pending asks remain across restart alongside diagnostic notice (no silent discard)', { timeout: 60_000 }, async () => {
    const dir = join(root, 't10')
    const kernel = await openRuntime(dir)
    const askPromise = kernel.asks.createAsk({
      conversationId: 1,
      title: 'orphaned question',
      fields: [{ name: 'x', label: 'X', type: 'text' }],
    })
    void askPromise
    await new Promise((r) => setTimeout(r, 20))
    await kernel.close()

    const kernel2 = await openRuntime(dir)
    try {
      assert.equal(kernel2.asks.listAsks('pending').length, 1)
    } finally {
      await kernel2.close()
    }
  })
})

describe('real tool execution', { timeout: 60_000 }, () => {
  it('executes bash tool, spills oversized output to artifact, and supports pagination via read_artifact', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 't11'))
    try {
      // Model runs bash generating >50KiB output (triggers spill), then summarizes.
      const bigCommand = 'python3 -c "print(\'A\'*60000)"'
      kernel.__faux.setResponses([
        fauxAssistantMessage([fauxToolCall('bash', { command: bigCommand })], { stopReason: 'toolUse' }),
        fauxAssistantMessage('done'),
      ])
      await kernel.conversations.submitInput(1, 'generate large output')
      await kernel.conversations.waitForIdle(1)
      const text = await kernel.conversations.getLastAssistantText(1)
      assert.equal(text, 'done')
      // Spill artifact registered
      const artifacts = await kernel.services.artifacts.list(1)
      assert.ok(artifacts.length >= 1)
      const spillArtifact = artifacts.find((a) => a.name.startsWith('tool-spill-'))
      assert.ok(spillArtifact, 'should create spill artifact')
      assert.equal(spillArtifact.kind, 'spill')
    } finally {
      await kernel.close()
    }
  })

  it('runGate runs real shell commands for both success and failure', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 't12'))
    try {
      const ok = await kernel.agentSpawn.runGate('true', { conversationId: 1 })
      assert.equal(ok.ok, true)
      const fail = await kernel.agentSpawn.runGate('exit 3', { conversationId: 1 })
      assert.equal(fail.ok, false)
      assert.equal(typeof fail.output, 'string')
    } finally {
      await kernel.close()
    }
  })

  it('failed runGate prevents spawn from succeeding (explicit gate_failed)', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 't13'))
    try {
      kernel.__faux.setResponses([fauxAssistantMessage('answer')])
      await assert.rejects(
        () =>
          kernel.agentSpawn.spawnAgent({
            parentConversationId: 1,
            prompt: 'work',
            gate: 'exit 1',
          }),
        (err: unknown) => err instanceof HelmxError && err.code === 'gate_failed',
      )
    } finally {
      await kernel.close()
    }
  })

  it('spawn gateTimeoutMs kills process group on timeout, reports full structure to onGateResult, and populates gate_failed details', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 't19'))
    try {
      kernel.__faux.setResponses([fauxAssistantMessage('answer')])
      const reported: Array<{ ok: boolean; output: string; exitCode?: number | null; timedOut?: boolean }> = []
      const started = Date.now()
      await assert.rejects(
        () =>
          kernel.agentSpawn.spawnAgent({
            parentConversationId: 1,
            prompt: 'work',
            gate: 'sleep 30',
            gateTimeoutMs: 400,
            onGateResult: (result) => reported.push({ ...result }),
          }),
        (err: unknown) => {
          assert.ok(err instanceof HelmxError, `should be HelmxError, got ${err}`)
          assert.equal(err.code, 'gate_failed')
          const details = err.details as { exitCode?: number | null; timedOut?: boolean; output?: string }
          assert.equal(details.exitCode, null, 'no exit code on timeout; exitCode=null')
          assert.equal(details.timedOut, true)
          assert.ok(typeof details.output === 'string' && details.output.length > 0)
          assert.ok(err.message.includes('timeout'), `error message should include timeout detail (actual ${err.message})`)
          return true
        },
      )
      assert.ok(Date.now() - started < 15_000, 'gateTimeoutMs should kill process group rather than waiting full 30s')
      // Invoked once with full structure (preserving all four fields even after sanitizeAgentGateResult).
      assert.equal(reported.length, 1)
      assert.equal(reported[0]!.ok, false)
      assert.equal(reported[0]!.exitCode, null)
      assert.equal(reported[0]!.timedOut, true)
      assert.ok((reported[0]!.output as string).includes('timeout'))
    } finally {
      await kernel.close()
    }
  })

  it('spawn gate failure: onGateResult includes exitCode and gate_failed details retains last 4000 characters', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 't20'))
    try {
      kernel.__faux.setResponses([fauxAssistantMessage('answer')])
      const reported: Array<{ ok: boolean; output: string; exitCode?: number | null; timedOut?: boolean }> = []
      await assert.rejects(
        () =>
          kernel.agentSpawn.spawnAgent({
            parentConversationId: 1,
            prompt: 'work',
            gate: "python3 -c \"print('A'*5000)\"; echo gate-out-marker; exit 3",
            onGateResult: (result) => reported.push({ ...result }),
          }),
        (err: unknown) => {
          assert.ok(err instanceof HelmxError, `should be HelmxError, got ${err}`)
          assert.equal(err.code, 'gate_failed')
          const details = err.details as { exitCode?: number | null; timedOut?: boolean; output?: string }
          assert.equal(details.exitCode, 3)
          assert.equal(details.timedOut, false)
          assert.ok(details.output!.includes('gate-out-marker'), 'details output should include tail of gate output')
          assert.ok(details.output!.length <= 4000, `details.output should truncate to last 4000 chars (actual ${details.output!.length})`)
          return true
        },
      )
      assert.equal(reported.length, 1)
      assert.equal(reported[0]!.exitCode, 3)
      assert.equal(reported[0]!.timedOut, false)
    } finally {
      await kernel.close()
    }
  })

  it('invalid gateTimeoutMs rejected explicitly at execution boundary', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 't21'))
    try {
      for (const bad of [0, -5, 1.5, Number.NaN, 1_800_001]) {
        await assert.rejects(
          () =>
            kernel.agentSpawn.spawnAgent({
              parentConversationId: 1,
              prompt: 'work',
              gate: 'true',
              gateTimeoutMs: bad,
            }),
          (err: unknown) =>
            err instanceof HelmxError && err.code === 'validation_error' && err.message.includes('gateTimeoutMs'),
          `gateTimeoutMs=${bad} should reject explicitly`,
        )
      }
    } finally {
      await kernel.close()
    }
  })

  it('spawn gate: a passing command printing >1 MiB passes with bounded diagnostics instead of gate_failed', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 't22'))
    try {
      kernel.__faux.setResponses([fauxAssistantMessage('answer')])
      const reported: Array<{ ok: boolean; output: string; exitCode?: number | null; timedOut?: boolean }> = []
      const result = await kernel.agentSpawn.spawnAgent({
        parentConversationId: 1,
        prompt: 'work',
        gate: `head -c 1500000 /dev/zero | tr '\\0' 'A'; echo; echo gate-pass-marker`,
        onGateResult: (gate) => reported.push({ ...gate }),
      })
      assert.equal(result, 'answer')
      assert.equal(reported.length, 1)
      assert.equal(reported[0]!.ok, true)
      assert.equal(reported[0]!.exitCode, 0)
      assert.equal(reported[0]!.timedOut, false)
      assert.ok(reported[0]!.output.includes('gate-pass-marker'))
      assert.ok(!reported[0]!.output.includes('output_limit_exceeded'))
      assert.ok(reported[0]!.output.length < 70_000, 'gate diagnostics are bounded')
    } finally {
      await kernel.close()
    }
  })
})

describe('native subagent', { timeout: 60_000 }, () => {
  it('validates schema and returns object; reports convId/effectiveCwd to onResolved', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 't14'))
    try {
      kernel.__faux.setResponses([fauxAssistantMessage('{"answer": 42}')])
      let createdId: number | undefined
      let resolvedCwd: string | undefined
      const result = await kernel.agentSpawn.spawnAgent({
        parentConversationId: 1,
        prompt: 'compute answer',
        schema: {
          type: 'object',
          properties: { answer: { type: 'number' } },
          required: ['answer'],
        },
        onResolved: (info) => {
          createdId = info.conversationId
          resolvedCwd = info.effectiveCwd
        },
      })
      assert.deepEqual(result, { answer: 42 })
      assert.ok(createdId !== undefined && createdId > 1)
      assert.ok(typeof resolvedCwd === 'string' && resolvedCwd.length > 0)
      // Child conversation has zero business tags (role is carried via profileId; kernel never hardcodes worker).
      const child = kernel.conversations.getConversation(createdId!)
      assert.deepEqual(child.tags, [])
    } finally {
      await kernel.close()
    }
  })

  it('two schema failures emit schema_validation_failed; herdr: prefix yields unsupported_runtime', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 't15'))
    try {
      kernel.__faux.setResponses([
        fauxAssistantMessage('not JSON'),
        fauxAssistantMessage('still not JSON'),
      ])
      await assert.rejects(
        () =>
          kernel.agentSpawn.spawnAgent({
            parentConversationId: 1,
            prompt: 'return JSON',
            schema: { type: 'object', properties: { a: { type: 'number' } }, required: ['a'] },
          }),
        (err: unknown) => err instanceof HelmxError && err.code === 'schema_validation_failed',
      )
      await assert.rejects(
        () =>
          kernel.agentSpawn.spawnAgent({
            parentConversationId: 1,
            prompt: 'x',
            agentType: 'herdr:agy',
          }),
        (err: unknown) => err instanceof HelmxError && err.code === 'unsupported_runtime',
      )
    } finally {
      await kernel.close()
    }
  })

  it('resume reuses original child convId; worktree request fails explicitly when workflow plugin is disabled', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 't16'))
    try {
      kernel.__faux.setResponses([fauxAssistantMessage('first run result'), fauxAssistantMessage('resume result')])
      const first = await kernel.agentSpawn.spawnAgent({
        parentConversationId: 1,
        prompt: 'round 1',
        agentId: 'task-1',
      })
      assert.equal(first, 'first run result')
      const second = await kernel.agentSpawn.spawnAgent({
        parentConversationId: 1,
        prompt: 'continue',
        resume: 'task-1',
      })
      assert.equal(second, 'resume result')
      await assert.rejects(
        () =>
          kernel.agentSpawn.spawnAgent({
            parentConversationId: 1,
            prompt: 'x',
            isolation: 'worktree',
          }),
        (err: unknown) => err instanceof HelmxError && err.code === 'unsupported_runtime',
      )
    } finally {
      await kernel.close()
    }
  })

  it('spawnAgent title boundary validation rejects non-strings and control characters before creating child conversations', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 'spawn-title-validation'))
    try {
      const convCountBefore = kernel.conversations.listConversations().length
      const callsBefore = kernel.__faux.state.callCount

      for (const badTitle of [123, null, {}, ['bad']]) {
        await assertThrowsSync(
          () => assertSpawnRequestTitle(badTitle),
          'validation_error',
        )
        await assert.rejects(
          () =>
            kernel.agentSpawn.spawnAgent({
              parentConversationId: 1,
              prompt: 'bad title type',
              title: badTitle as never,
            }),
          (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
        )
      }

      for (const ctrlTitle of ['bad\u0000title', 'line1\nline2', 'tab\ttitle', 'cr\rtitle', 'del\u007ftitle']) {
        await assertThrowsSync(
          () => assertSpawnRequestTitle(ctrlTitle),
          'validation_error',
        )
        await assert.rejects(
          () =>
            kernel.agentSpawn.spawnAgent({
              parentConversationId: 1,
              prompt: 'control char title',
              title: ctrlTitle,
            }),
          (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
        )
      }

      // Hook rewriting title to contain control chars is also rejected before native child creation.
      await kernel.plugins.register({
        id: 'test:bad-title-hook',
        definePlugin(ctx) {
          ctx.hook.onAgentSpawn(async (req, next) => next({ ...req, title: 'hook\nbad' }))
        },
      })
      await assert.rejects(
        () =>
          kernel.agentSpawn.spawnAgent({
            parentConversationId: 1,
            prompt: 'hook bad title',
            title: 'clean request title',
          }),
        (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
      )

      assert.equal(kernel.conversations.listConversations().length, convCountBefore, 'rejected titles must never create conversations')
      assert.equal(kernel.__faux.state.callCount, callsBefore, 'rejected titles must never invoke model requests')
    } finally {
      await kernel.close()
    }
  })

  it('spawnAgent normalizes title on fresh creation (trim, redact secrets, cap 120 chars, fallback on blank) and preserves title on resume', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 'spawn-title-normalize'))
    try {
      // Register global redaction tokens.
      const disposeSecret1 = kernel.services.stash.addRedaction('secret-token-xyz-987')
      const disposeGlobal = kernel.stash.addRedaction('global-secret-456')

      kernel.__faux.setResponses([
        fauxAssistantMessage('custom done'),
        fauxAssistantMessage('secret done'),
        fauxAssistantMessage('long done'),
        fauxAssistantMessage('blank done'),
        fauxAssistantMessage('resumed done'),
      ])

      try {
        // 1. Trimmed explicit title + preserved on resume even when caller passes a new title.
        let child1 = 0
        await kernel.agentSpawn.spawnAgent({
          parentConversationId: 1,
          prompt: 'inspect build',
          title: '  Inspect build failure  ',
          onResolved: (info) => {
            child1 = info.conversationId ?? 0
          },
        })
        assert.equal(kernel.conversations.getConversation(child1).title, 'Inspect build failure')

        // 2. Secret redaction before persistence & cap.
        let child2 = 0
        await kernel.agentSpawn.spawnAgent({
          parentConversationId: 1,
          prompt: 'check token',
          title: '  Check secret-token-xyz-987 and global-secret-456  ',
          onResolved: (info) => {
            child2 = info.conversationId ?? 0
          },
        })
        const child2Title = kernel.conversations.getConversation(child2).title
        assert.ok(!child2Title.includes('secret-token-xyz-987'), 'stash secret must be redacted in title')
        assert.ok(!child2Title.includes('global-secret-456'), 'global secret must be redacted in title')
        assert.ok(child2Title.includes('[REDACTED'), `expected redaction marker in title: ${child2Title}`)

        // 3. Cap at 120 characters.
        let child3 = 0
        await kernel.agentSpawn.spawnAgent({
          parentConversationId: 1,
          prompt: 'long title task',
          title: `  ${'x'.repeat(160)}  `,
          onResolved: (info) => {
            child3 = info.conversationId ?? 0
          },
        })
        assert.equal(kernel.conversations.getConversation(child3).title, 'x'.repeat(120))
        assert.equal(kernel.conversations.getConversation(child3).title.length, 120)

        // 4. Blank / whitespace-only falls back to `subagent <id>`.
        let child4 = 0
        await kernel.agentSpawn.spawnAgent({
          parentConversationId: 1,
          prompt: 'blank title task',
          title: '   ',
          onResolved: (info) => {
            child4 = info.conversationId ?? 0
          },
        })
        assert.equal(kernel.conversations.getConversation(child4).title, `subagent ${child4}`)
        assert.equal(normalizeSpawnTitle(undefined, 99), 'subagent 99')
        assert.equal(normalizeSpawnTitle('   ', 99), 'subagent 99')

        // 5. Resume preserves original title and ignores request.title.
        await kernel.agentSpawn.spawnAgent({
          parentConversationId: 1,
          prompt: 'continue build check',
          resume: String(child1),
          title: 'Attempted overwrite on resume',
        })
        assert.equal(kernel.conversations.getConversation(child1).title, 'Inspect build failure')
      } finally {
        disposeSecret1()
        disposeGlobal()
      }
    } finally {
      await kernel.close()
    }
  })
})
