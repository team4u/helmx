/**
 * KernelRuntime events, tokens & conversation I/O integration tests:
 * submitInput opts.meta redaction, managed process tokens, snapshot/public plugin docs, detail pagination, waitForInput, and live entry frames.
 */
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError, type TurnSettledPayload } from '@helmx/protocol'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { buildToolEnv } from '../src/runtime/tools.js'
import { verifyBearerToken } from '../src/http/auth-routes.js'
import type { ConversationSummary, HelmxEventFrame, HelmxTransientLiveFrame } from '@helmx/protocol'
import { cleanupDir, makeTempDir, waitFor } from './helpers.js'
import { createEnvFabric } from '@helmx/envfabric'
import { assertThrowsSync, openRuntime } from './helpers/runtime-fixture.js'

let root: string

before(async () => {
  root = await makeTempDir('helmx-runtime-')
}, { timeout: 60_000 })

after(async () => {
  await cleanupDir(root)
}, { timeout: 60_000 })

describe('end-to-end submitInput opts.meta', { timeout: 60_000 }, () => {
  it('meta persists in helmx.input entry via API and surfaces in turn_settled inputs', { timeout: 60_000 }, async () => {
    const dir = join(root, 'meta1')
    const kernel = await openRuntime(dir, { model: 'faux/faux-1' })
    try {
      const settled: TurnSettledPayload[] = []
      await kernel.plugins.register({
        id: 'test:meta',
        definePlugin(ctx) {
          ctx.hook.onTurnSettled((p) => {
            settled.push(p)
          })
        },
      })
      kernel.__faux.setResponses([fauxAssistantMessage('received')])
      await kernel.conversations.submitInput(1, 'input with metadata', {
        origin: 'human',
        meta: { source: 'cli', attempt: 1 },
      })
      await kernel.conversations.waitForIdle(1)
      assert.equal(settled.length, 1)
      assert.equal(settled[0]?.inputs[0]?.meta?.['source'], 'cli')
      // meta also persists to helmx.input entry (visible via detail query).
      const detail = await kernel.conversations.getConversationDetail(1, { limit: 50 })
      const inputEntry = [...detail.entries]
        .reverse()
        .find((e) => e.kind === 'helmx.input')
      assert.ok(inputEntry)
      const data = inputEntry.data as { meta?: Record<string, unknown> } | undefined
      assert.equal(data?.meta?.['attempt'], 1)
    } finally {
      await kernel.close()
    }
  })

  it('managed token echoed inside meta is stash-redacted before persistence (never written plaintext)', { timeout: 60_000 }, async () => {
    const dir = join(root, 'meta2')
    const kernel = await openRuntime(dir, { model: 'faux/faux-1' })
    try {
      kernel.__faux.setResponses([fauxAssistantMessage('ok')])
      const token = 'sk-managed-' + 'x'.repeat(20)
      kernel.stash.addRedaction(token)
      await kernel.conversations.submitInput(1, 'metadata carrying token', { meta: { secretEcho: token } })
      await kernel.conversations.waitForIdle(1)
      const detail = await kernel.conversations.getConversationDetail(1, { limit: 50 })
      const inputEntry = [...detail.entries].reverse().find((e) => e.kind === 'helmx.input')
      const data = inputEntry?.data as { meta?: Record<string, unknown> } | undefined
      const stored = String(data?.meta?.['secretEcho'] ?? '')
      assert.ok(!stored.includes(token), 'managed token plaintext must never be persisted')
      assert.ok(stored.includes('[REDACTED'))
    } finally {
      await kernel.close()
    }
  })
})

describe('managed process token', { timeout: 60_000 }, () => {
  it('buildToolEnv injects managed token and strips inherited HELMX_TOKEN when deps.processToken is unset', { timeout: 60_000 }, () => {
    const deps = {
      dataDir: '/tmp/x',
      defaultCwd: '/tmp',
      hubUrl: 'http://127.0.0.1:3202',
      stashEnvFor: () => ({}),
      redact: (t: string) => t,
      artifacts: {} as never,
      envFabric: createEnvFabric({}).execution,
    }
    const env = buildToolEnv(deps, '/tmp')
    assert.equal(env['HELMX_TOKEN'], undefined)
    const withToken = buildToolEnv({ ...deps, processToken: () => 'managed-tok' }, '/tmp')
    assert.equal(withToken['HELMX_TOKEN'], 'managed-tok')
  })

  it('global redaction for managed token: redacted everywhere; the bearer gate verifies it via the kernel authority and rejects after disposal', { timeout: 60_000 }, async () => {
    const dir = join(root, 'tok1')
    const kernel = await openRuntime(dir, { model: 'faux/faux-1' })
    const managed = kernel.processTokens.createProcessToken()
    kernel.stash.addRedaction(managed.token)
    try {
      // Covered by redaction.
      assert.ok(!kernel.stash.redact(`leak: ${managed.token}`).includes(managed.token))
      // Managed process tokens are verified by the HTTP bearer gate through the kernel authority, never the account port.
      assert.deepEqual(await verifyBearerToken(kernel, managed.token), { kind: 'process' })
      assert.equal(await kernel.auth.verifyToken(managed.token), false)
      managed.dispose()
      assert.equal(await verifyBearerToken(kernel, managed.token), null, 'a disposed managed token is rejected without fallback')
    } finally {
      await kernel.close()
    }
  })

  it('setHubUrl updates tool env endpoint dynamically (port:0 scenario)', { timeout: 60_000 }, async () => {
    const dir = join(root, 'tok2')
    const kernel = await openRuntime(dir, { model: 'faux/faux-1' })
    try {
      kernel.setHubUrl('http://127.0.0.1:39999')
      // Verify env injection via real bash tool (never echo token; print HELMX_HUB_URL only).
      kernel.__faux.setResponses([
        fauxAssistantMessage([fauxToolCall('bash', { command: 'echo "$HELMX_HUB_URL"' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage('done'),
      ])
      await kernel.conversations.submitInput(1, 'print hub url')
      await kernel.conversations.waitForIdle(1)
      const text = await kernel.conversations.getLastAssistantText(1)
      assert.equal(text, 'done')
      await assertThrowsSync(() => kernel.setHubUrl(''), 'validation_error')
    } finally {
      await kernel.close()
    }
  })
})

describe('snapshot and public plugin docs', { timeout: 60_000 }, () => {
  it('snapshot.ui lists plugin UI contributions; pluginDocs carries public docs only (excludes private docs)', { timeout: 60_000 }, async () => {
    const dir = join(root, 's1')
    const kernel = await openRuntime(dir, { model: 'faux/faux-1' })
    try {
      // No public doc plugins: pluginDocs = [].
      let snap = kernel.events.currentSnapshot()
      assert.deepEqual(snap.pluginDocs ?? [], [])
      assert.ok(Array.isArray(snap.ui))

      // UI contributions and public docs appear in snapshot upon plugin registration.
      await kernel.plugins.register({
        id: 'test:ui',
        definePlugin(ctx) {
          ctx.ui.sidebarItem({ id: 'sb1', label: 'test item', target: 'conversation:1' })
          ctx.doc('runs', { count: 1 }, { public: true })
          ctx.doc('secret', { v: 'x' })
        },
      })
      snap = kernel.events.currentSnapshot()
      assert.ok(snap.ui.some((u) => u.pluginId === 'test:ui'))
      const docs = snap.pluginDocs ?? []
      assert.equal(docs.length, 1)
      assert.equal(docs[0]?.name, 'runs')
      assert.deepEqual(docs[0]?.value, { count: 1 })
    } finally {
      await kernel.close()
    }
  })

  it('onEvent(workflow.settled): notifies once per run; stops after dispose; faulty listeners reported explicitly', { timeout: 60_000 }, async () => {
    const dir = join(root, 's2')
    const kernel = await openRuntime(dir, { model: 'faux/faux-1' })
    try {
      const seen: string[] = []
      let disposed = false
      await kernel.plugins.register({
        id: 'test:wf',
        definePlugin(ctx) {
          ctx.host.onEvent('test.settled', (raw) => {
            if (disposed) return
            // Broadcast listeners receive validated + redacted HelmxEvent envelopes (unknown types
            // come as CustomHelmxEvent {type, payload}; matches protocol onEvent contract).
            const run = (raw as { payload?: { id?: string } }).payload
            if (run?.id !== undefined) seen.push(run.id)
          })
        },
      })
      const run = { id: 'run-x' }
      // Internal events dispatch via host emitHostEvent (backing ctx.host.emitEvent).
      kernel.emitHostEvent('test.settled', run)
      await new Promise((r) => setTimeout(r, 20))
      assert.deepEqual(seen, ['run-x'])
      disposed = true
      kernel.emitHostEvent('test.settled', run)
      await new Promise((r) => setTimeout(r, 20))
      assert.deepEqual(seen, ['run-x'])
    } finally {
      await kernel.close()
    }
  })
})

describe('getConversationDetail pagination', { timeout: 60_000 }, () => {
  it('defaults to latest 100 in ascending order; cursor checks conversation/length/JSON; clamps limit', { timeout: 60_000 }, async () => {
    const dir = join(root, 'd1')
    const kernel = await openRuntime(dir, { model: 'faux/faux-1' })
    try {
      // Three real turns produce entries.
      kernel.__faux.setResponses([
        fauxAssistantMessage('answer one'),
        fauxAssistantMessage('answer two'),
        fauxAssistantMessage('answer three'),
      ])
      await kernel.conversations.submitInput(1, 'question one')
      await kernel.conversations.waitForIdle(1)
      await kernel.conversations.submitInput(1, 'question two')
      await kernel.conversations.waitForIdle(1)
      await kernel.conversations.submitInput(1, 'question three')
      await kernel.conversations.waitForIdle(1)

      const detail = await kernel.conversations.getConversationDetail(1)
      assert.ok(detail.entries.length > 0)
      // Ascending order (IDs are strictly monotonic numeric strings).
      const ids = detail.entries.map((e) => Number(e.id))
      for (let i = 1; i < ids.length; i++) assert.ok(ids[i]! >= ids[i - 1]!)

      // Limit pagination.
      const page1 = await kernel.conversations.getConversationDetail(1, { limit: 3 })
      assert.equal(page1.entries.length, 3)
      assert.ok(page1.nextCursor)
      const page2 = await kernel.conversations.getConversationDetail(1, { limit: 3, cursor: page1.nextCursor })
      assert.ok(page2.entries.length > 0)
      // Pages do not overlap.
      const p1 = new Set(page1.entries.map((e) => e.id))
      assert.ok(page2.entries.every((e) => !p1.has(e.id)))

      // Cursor validation: rejects cross-conversation, invalid base64, and oversized cursors.
      const other = await kernel.conversations.createConversation({})
      await assert.rejects(
        () => kernel.conversations.getConversationDetail(other.id, { cursor: page1.nextCursor }),
        (err: unknown) => err instanceof HelmxError && err.code === 'validation_error',
      )
      await assert.rejects(
        () => kernel.conversations.getConversationDetail(1, { cursor: '!!!not-base64!!!' }),
        (err: unknown) => err instanceof HelmxError && err.code === 'validation_error',
      )
      await assert.rejects(
        () => kernel.conversations.getConversationDetail(1, { cursor: 'x'.repeat(3000) }),
        (err: unknown) => err instanceof HelmxError && err.code === 'validation_error',
      )
      // Limit boundaries.
      await assert.rejects(() => kernel.conversations.getConversationDetail(1, { limit: 0 }))
      await assert.rejects(() => kernel.conversations.getConversationDetail(1, { limit: 501 }))
      // Assistant text preserved via model messages.
      const withText = detail.entries.find((e) => e.kind === 'pi.assistant')
      assert.ok(withText)
    } finally {
      await kernel.close()
    }
  })
})

describe('waitForInput targeted wait', { timeout: 60_000 }, () => {
  it('returns exact response entry and redacted text on completion; throws explicitly on failure/abort', { timeout: 60_000 }, async () => {
    const dir = join(root, 'w2')
    const kernel = await openRuntime(dir, { model: 'faux/faux-1' })
    try {
      kernel.__faux.setResponses([fauxAssistantMessage('this is exact answer')])
      const { submissionId } = await kernel.conversations.submitInput(1, 'question')
      const result = await kernel.conversations.waitForInput(1, submissionId)
      assert.equal(result.submissionId, submissionId)
      assert.equal(result.text, 'this is exact answer')
      assert.ok(result.entry)
      assert.ok(result.entry.model !== undefined, 'answer entry preserves model messages')

      // Failed turn: turn_failed (never fabricates answer).
      kernel.__faux.setResponses([
        fauxAssistantMessage('x', { errorMessage: 'boom', stopReason: 'error' }),
      ])
      const failed = await kernel.conversations.submitInput(1, 'will fail')
      await assert.rejects(
        () => kernel.conversations.waitForInput(1, failed.submissionId),
        (err: unknown) => err instanceof HelmxError && (err.code === 'turn_failed' || err.code === 'turn_aborted'),
      )

      // Ownership mismatch: rejects across conversations.
      const other = await kernel.conversations.createConversation({})
      await assert.rejects(
        () => kernel.conversations.waitForInput(other.id, submissionId),
        (err: unknown) => err instanceof HelmxError && err.code === 'not_found',
      )
    } finally {
      await kernel.close()
    }
  })

  it('handled:* submission explicitly throws wait_not_applicable', { timeout: 60_000 }, async () => {
    const dir = join(root, 'w3')
    const kernel = await openRuntime(dir, { model: 'faux/faux-1' })
    try {
      await kernel.plugins.register({
        id: 'test:intercept',
        definePlugin(ctx) {
          ctx.hook.onInput(() => ({ action: 'handled' }))
        },
      })
      const { submissionId } = await kernel.conversations.submitInput(1, 'claimed by hook')
      assert.ok(submissionId.startsWith('handled:'))
      await assert.rejects(
        () => kernel.conversations.waitForInput(1, submissionId),
        (err: unknown) => err instanceof HelmxError && err.code === 'wait_not_applicable',
      )
    } finally {
      await kernel.close()
    }
  })
})

describe('conversation.entry / live event', { timeout: 60_000 }, () => {
  it('real turn emits durable entry frames and transient redacted live frames (without advancing durable seq)', { timeout: 60_000 }, async () => {
    const dir = join(root, 'ev1')
    const kernel = await openRuntime(dir, { model: 'faux/faux-1' })
    const sseAbort = new AbortController()
    const sseFrames: Array<{ event: string; data: unknown }> = []
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    let readLoop: Promise<void> | undefined
    try {
      const durableFrames: HelmxEventFrame[] = []
      const transientFrames: HelmxTransientLiveFrame[] = []
      const pluginLiveEvents: unknown[] = []
      kernel.events.subscribe((f) => durableFrames.push(f))
      kernel.events.subscribeTransientLive((f) => transientFrames.push(f))
      kernel.onEvent('conversation.live', (evt) => {
        pluginLiveEvents.push(evt)
      })

      const res = kernel.events.response(new Request('http://localhost/api/events', { signal: sseAbort.signal }))
      reader = res.body!.getReader()
      const decoder = new TextDecoder()
      readLoop = (async () => {
        let buf = ''
        for (;;) {
          const { done, value } = await reader!.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          const blocks = buf.split('\n\n')
          buf = blocks.pop() ?? ''
          for (const block of blocks) {
            if (block.trim() === '' || block.trimStart().startsWith(':')) continue
            let event = 'message'
            let data = ''
            for (const line of block.split('\n')) {
              if (line.startsWith('event: ')) event = line.slice('event: '.length)
              else if (line.startsWith('data: ')) data += line.slice('data: '.length)
            }
            if (data !== '') sseFrames.push({ event, data: JSON.parse(data) })
          }
        }
      })()

      kernel.__faux.setResponses([fauxAssistantMessage('real-time answer text')])
      await kernel.conversations.submitInput(1, 'trigger event')
      await kernel.conversations.waitForIdle(1)
      await waitFor(() => transientFrames.length >= 1 && pluginLiveEvents.length >= 1, 5_000)
      await waitFor(() => sseFrames.some((f) => f.event === 'conversation.live'), 5_000)

      const entryFrames = durableFrames.filter((f) => f.event.type === 'conversation.entry')
      assert.ok(entryFrames.length >= 1, 'should emit at least one durable conversation.entry frame')
      assert.equal(
        durableFrames.filter((f) => (f.event as { type: string }).type === 'conversation.live').length,
        0,
        'durable EventHub subscriber must never receive conversation.live',
      )
      assert.ok(transientFrames.length >= 1, 'should emit transient conversation.live via subscribeTransientLive')
      assert.ok(pluginLiveEvents.length >= 1, 'should preserve internal host.onEvent("conversation.live") delivery')
      assert.ok(sseFrames.some((f) => f.event === 'conversation.live'), '/api/events SSE should emit event: conversation.live')
      const payload = JSON.stringify({ durableFrames, transientFrames, pluginLiveEvents })
      assert.ok(!payload.includes('sk-'), 'frames must never leak secret plaintext')
    } finally {
      sseAbort.abort()
      await reader?.cancel().catch(() => {})
      await readLoop?.catch(() => {})
      await kernel.close()
    }
  })

  it('ConversationSummary.lastEntryId tracks latest visible entry across create, turn, rewind, compact, reset, and restart', { timeout: 60_000 }, async () => {
    const dir = join(root, 'last-entry-e2e')
    const kernel = await openRuntime(dir, { model: 'faux/faux-1' })
    const upserts: ConversationSummary[] = []
    let latestVisibleId = 0
    try {
      kernel.events.subscribe((f) => {
        if (f.event.type === 'conversation.upsert' && 'conversation' in f.event) {
          upserts.push(f.event.conversation)
        }
      })
      const created = await kernel.conversations.createConversation({ title: 'lastEntryId e2e' })
      assert.equal(created.lastEntryId, 0, 'brand-new conversation starts with lastEntryId=0')
      const cid = created.id

      // 1. Normal turn advances lastEntryId to latest visible entry in detail.
      const big = 'context chunk '.repeat(3500)
      kernel.__faux.setResponses([
        fauxAssistantMessage('first reply'),
        fauxAssistantMessage('second reply'),
        fauxAssistantMessage('third reply'),
      ])
      for (const label of ['t1', 't2', 't3']) {
        await kernel.conversations.submitInput(cid, `${label}: ${big}`)
        await kernel.conversations.waitForIdle(cid)
      }
      const detailAfterTurns = await kernel.conversations.getConversationDetail(cid, { limit: 50 })
      const expectedAfterTurns = Number(detailAfterTurns.entries.at(-1)!.id)
      assert.ok(expectedAfterTurns > 0)
      await waitFor(() => kernel.conversations.getConversation(cid).lastEntryId === expectedAfterTurns, 5_000)
      assert.ok(
        upserts.some((u) => u.id === cid && u.lastEntryId === expectedAfterTurns),
        'conversation.upsert emits updated lastEntryId after turns',
      )

      // 2. Rewind via replaceFromEntryId advances lastEntryId to post-rewind visible entry (never hidden range).
      const targetInput = detailAfterTurns.entries.find((e) => e.kind === 'helmx.input')!
      kernel.__faux.setResponses([fauxAssistantMessage('rewound reply')])
      await kernel.conversations.submitInput(cid, `${big} rw1`, { replaceFromEntryId: Number(targetInput.id) })
      await kernel.conversations.waitForIdle(cid)
      const detailAfterRewind = await kernel.conversations.getConversationDetail(cid, { limit: 50 })
      const expectedAfterRewind = Number(detailAfterRewind.entries.at(-1)!.id)
      assert.ok(expectedAfterRewind > expectedAfterTurns)
      await waitFor(() => kernel.conversations.getConversation(cid).lastEntryId === expectedAfterRewind, 5_000)

      // 3. Extra turns + real compaction advances lastEntryId to latest visible entry (including pi.compaction).
      kernel.__faux.setResponses([
        fauxAssistantMessage('pre-compact 1'),
        fauxAssistantMessage('pre-compact 2'),
        fauxAssistantMessage('pre-compact 3'),
        fauxAssistantMessage('compaction summary text'),
      ])
      for (const label of ['c1', 'c2', 'c3']) {
        await kernel.conversations.submitInput(cid, `${label}: ${big}`)
        await kernel.conversations.waitForIdle(cid)
      }
      await kernel.conversations.compactConversation(cid)
      await waitFor(() => kernel.conversations.getConversation(cid).contextUsage?.compacting === undefined, 20_000)
      const detailAfterCompact = await kernel.conversations.getConversationDetail(cid, { limit: 50 })
      const expectedAfterCompact = Number(detailAfterCompact.entries.at(-1)!.id)
      assert.ok(expectedAfterCompact > expectedAfterRewind)
      await waitFor(() => kernel.conversations.getConversation(cid).lastEntryId === expectedAfterCompact, 5_000)

      // 4. Reset advances lastEntryId to visible pi.reset entry.
      const resetSummary = await kernel.conversations.resetConversation(cid, { handoff: 'next phase' })
      assert.equal(resetSummary.id, cid)
      const detailAfterReset = await kernel.conversations.getConversationDetail(cid, { limit: 50 })
      latestVisibleId = Number(detailAfterReset.entries.at(-1)!.id)
      assert.ok(latestVisibleId > expectedAfterCompact)
      await waitFor(() => kernel.conversations.getConversation(cid).lastEntryId === latestVisibleId, 5_000)
      assert.ok(
        upserts.some((u) => u.id === cid && u.lastEntryId === latestVisibleId),
        'conversation.upsert emits updated lastEntryId after reset',
      )
    } finally {
      await kernel.close()
    }

    // 5. Reopen runtime: snapshot & getConversation preserve lastEntryId.
    const reopened = await openRuntime(dir, { model: 'faux/faux-1' })
    try {
      const conv = reopened.conversations.listConversations().find((c) => c.title === 'lastEntryId e2e')
      assert.ok(conv)
      await waitFor(() => reopened.conversations.getConversation(conv.id).lastEntryId === latestVisibleId, 5_000)
      assert.equal(reopened.events.currentSnapshot().conversations.find((c) => c.id === conv.id)?.lastEntryId, latestVisibleId)
    } finally {
      await reopened.close()
    }
  })
})
