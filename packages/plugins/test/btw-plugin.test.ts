/**
 * builtin:btw unit tests:
 * - Pure contracts, config normalizers, title promotion, and post-baseline extraction
 * - Client pure parsers, attention-gated parent tray visibility, status lights, snippets, zero Emoji
 * - BtwRunner lifecycle: clean zero-XML prompt, anti-nested fork, replace old #btw,
 *   in-place keep promotion, dismiss cleanup, multi-turn agent_spawn & Plan Mode guards,
 *   deterministic idle TTL auto-reap & activity renewal, CLI default keepOpen:false reap,
 *   reconcileOrphanedSessions, and stopAll.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  HelmxError,
  type ConversationEntry,
  type ConversationLive,
  type ConversationSummary,
  type HelmxPluginContext,
  type PluginKvHandle,
  type PluginSessionDocHandle,
} from '@helmx/protocol'
import {
  BTW_DEFAULT_IDLE_TTL_MS,
  BTW_DISALLOWED_SIDE_EFFECT_TOOLS,
  BTW_MAX_IDLE_TTL_MS,
  BTW_MAX_TIMEOUT_MS,
  BTW_MIN_IDLE_TTL_MS,
  BTW_MIN_TIMEOUT_MS,
  BTW_PLAN_MODE_SECTION_ID,
  BTW_PLUGIN_ID,
  BTW_TAG,
  extractBtwTurnSnapshot,
  extractEntryToolUpdates,
  formatBtwTempTitle,
  mergeToolCalls,
  normalizeBtwIdleTtlMs,
  normalizeBtwModel,
  normalizeBtwTimeoutMs,
  resolvePromotedBtwTitle,
  sliceEntriesAfterBaseline,
  type BtwKvRecord,
  type BtwSessionState,
} from '../src/btw.js'
import { BtwRunner } from '../src/btw/runner.js'
import {
  btwParentTrayStatusLight,
  deriveBtwTraySnippet,
  extractBtwConversationId,
  isBtwConversation,
  parseBtwParentPointer,
  parseBtwSessionState,
  shouldShowBtwParentTray,
} from '../src/btw/client/models.ts'
import { BTW_COPY, btwActionFailedNotice, btwTrayOpenAria } from '../src/btw/client/copy.ts'

const TIMEOUT = { timeout: 60_000 } as const

function makeConv(id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id,
    title: `Conv #${id}`,
    profileId: 'assistant',
    tags: [],
    cwd: '/repo',
    model: 'faux/faux-1',
    thinkingLevel: '',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 1,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  }
}

interface FakeTimerEntry {
  id: number
  ms: number
  fn: () => void
  cleared: boolean
}

function createFakeTimers() {
  let seq = 0
  const timers: FakeTimerEntry[] = []
  return {
    timers,
    scheduleTimer: (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
      seq += 1
      const entry: FakeTimerEntry = { id: seq, ms, fn, cleared: false }
      timers.push(entry)
      return entry as unknown as ReturnType<typeof setTimeout>
    },
    clearScheduledTimer: (handle: ReturnType<typeof setTimeout>): void => {
      const entry = handle as unknown as FakeTimerEntry
      entry.cleared = true
    },
    activeTimers: () => timers.filter((t) => !t.cleared),
    fireLatest: (ms?: number) => {
      const active = timers.filter((t) => !t.cleared && (ms === undefined || t.ms === ms))
      const target = active.at(-1)
      if (!target) throw new Error(`no active timer found (ms=${String(ms)})`)
      target.cleared = true
      target.fn()
    },
  }
}

describe('btw-plugin pure helpers & client models', () => {
  test('normalizers, title promotion, and disallowed side-effect tool set', TIMEOUT, () => {
    assert.equal(normalizeBtwTimeoutMs(undefined, 90_000), 90_000)
    assert.equal(normalizeBtwTimeoutMs(100), BTW_MIN_TIMEOUT_MS)
    assert.equal(normalizeBtwTimeoutMs(999_999), BTW_MAX_TIMEOUT_MS)

    assert.equal(normalizeBtwIdleTtlMs(undefined), BTW_DEFAULT_IDLE_TTL_MS)
    assert.equal(normalizeBtwIdleTtlMs(1_000), BTW_MIN_IDLE_TTL_MS)
    assert.equal(normalizeBtwIdleTtlMs(999_999_999), BTW_MAX_IDLE_TTL_MS)

    assert.equal(normalizeBtwModel('   '), undefined)
    assert.equal(normalizeBtwModel(' openai/gpt-5 '), 'openai/gpt-5')

    const tempTitle = formatBtwTempTitle('  check\nlogs  ')
    assert.equal(tempTitle, 'btw: check logs')
    assert.equal(resolvePromotedBtwTitle(tempTitle, tempTitle), 'check logs')
    assert.equal(resolvePromotedBtwTitle('User Renamed Investigation', tempTitle), 'User Renamed Investigation')

    const longTitle = formatBtwTempTitle('x'.repeat(80))
    assert.ok(longTitle.endsWith('…'))
    assert.ok(longTitle.length <= 53)

    for (const toolName of [
      'ask_user',
      'update_steps',
      'plan_save',
      'plan_propose',
      'subagent',
      'SubagentWorkflow',
      'swarm_create_group',
      'swarm_dispatch_worker',
    ]) {
      assert.ok(BTW_DISALLOWED_SIDE_EFFECT_TOOLS.has(toolName), `expected ${toolName} to be disallowed`)
    }
  })

  test('sliceEntriesAfterBaseline and extractBtwTurnSnapshot redact secrets & aggregate tools/usage', TIMEOUT, () => {
    const entries: ConversationEntry[] = [
      { id: 'e1', kind: 'helmx.input' },
      { id: 'e2', kind: 'pi.assistant' },
      { id: 'e3', kind: 'helmx.input' },
      { id: 'e4', kind: 'pi.assistant' },
    ]
    assert.deepEqual(sliceEntriesAfterBaseline(entries, 'e2'), { found: true, entries: [entries[2]!, entries[3]!] })
    assert.deepEqual(sliceEntriesAfterBaseline(entries, 'missing'), { found: false, entries })
    assert.deepEqual(sliceEntriesAfterBaseline(entries, undefined), { found: true, entries })

    const secret = 'sk-secret-token-999'
    const redact = (s: string): string => s.replaceAll(secret, '[REDACTED]')
    const turnEntries: ConversationEntry[] = [
      { id: 'e3', kind: 'helmx.input', data: { text: 'inspect package.json' } },
      {
        id: 'e4',
        kind: 'pi.assistant',
        model: [
          {
            role: 'assistant',
            stopReason: 'error',
            errorMessage: `upstream key=${secret} expired`,
            content: [{ type: 'text', text: 'abandoned text' }],
          },
          {
            role: 'assistant',
            stopReason: 'toolUse',
            usage: { input: 100, cacheRead: 90, output: 15, totalTokens: 205 },
            content: [
              { type: 'text', text: `Checking config ${secret}` },
              { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'package.json' } },
            ],
          },
        ],
      },
      {
        id: 'e5',
        kind: 'pi.tool-result',
        model: [
          {
            role: 'toolResult',
            toolCallId: 'c1',
            toolName: 'read',
            isError: false,
            content: [{ type: 'text', text: `name: helmx\ntoken=${secret}` }],
          },
        ],
      },
      {
        id: 'e6',
        kind: 'pi.assistant',
        model: [
          {
            role: 'assistant',
            stopReason: 'stop',
            usage: { input: 20, cacheRead: 110, output: 30, totalTokens: 160 },
            content: [{ type: 'text', text: 'The version is 0.8.0.' }],
          },
        ],
      },
    ]

    const snap = extractBtwTurnSnapshot(turnEntries, redact)
    assert.equal(snap.answer, 'Checking config [REDACTED]\n\nThe version is 0.8.0.')
    assert.ok(!snap.answer.includes(secret))
    assert.equal(snap.error, 'upstream key=[REDACTED] expired')
    assert.deepEqual(snap.toolCalls, [
      { callId: 'c1', name: 'read', status: 'done', summary: 'name: helmx token=[REDACTED]' },
    ])
    assert.deepEqual(snap.usage, { input: 120, cacheRead: 200, output: 45, totalTokens: 365 })

    const step1 = extractEntryToolUpdates(turnEntries[1]!, redact)
    const step2 = extractEntryToolUpdates(turnEntries[2]!, redact)
    assert.deepEqual(mergeToolCalls(step1, step2), snap.toolCalls)
  })

  test('client models: pointer parser, attention gating, snippets, and zero Emoji copy', TIMEOUT, () => {
    assert.equal(parseBtwSessionState(null), null)
    assert.equal(parseBtwSessionState({ id: 'bad' }), null)

    const ptr: BtwSessionState = {
      id: 'run-1',
      parentConversationId: 10,
      btwConversationId: 88,
      question: 'where is cache checked?',
      readOnly: false,
      startedAt: 1_000,
    }
    assert.deepEqual(parseBtwSessionState(ptr), ptr)
    assert.deepEqual(parseBtwParentPointer(ptr, 10), ptr)
    assert.equal(parseBtwParentPointer(ptr, 99), null)
    assert.equal(extractBtwConversationId({ btwConversationId: 88 }), 88)
    assert.equal(extractBtwConversationId({}), undefined)

    assert.equal(isBtwConversation(makeConv(88, { ownedBy: 'helmx', tags: [BTW_TAG] })), true)
    assert.equal(isBtwConversation(makeConv(88, { ownedBy: 'human', tags: [BTW_TAG] })), false)
    assert.equal(isBtwConversation(makeConv(88, { ownedBy: 'helmx', tags: [] })), false)

    // Attention-gating matrix
    assert.equal(shouldShowBtwParentTray(undefined), false)
    assert.equal(shouldShowBtwParentTray(makeConv(88, { status: 'idle', unread: false })), false)
    assert.equal(shouldShowBtwParentTray(makeConv(88, { status: 'idle', unread: true })), true)
    assert.equal(shouldShowBtwParentTray(makeConv(88, { status: 'working', unread: false })), true)
    assert.equal(shouldShowBtwParentTray(makeConv(88, { status: 'blocked', unread: false })), true)
    assert.equal(shouldShowBtwParentTray(makeConv(88, { status: 'error', unread: false })), true)

    assert.equal(btwParentTrayStatusLight(makeConv(88, { status: 'working' })), 'running')
    assert.equal(btwParentTrayStatusLight(makeConv(88, { status: 'blocked' })), 'blocked')
    assert.equal(btwParentTrayStatusLight(makeConv(88, { status: 'error' })), 'error')
    assert.equal(btwParentTrayStatusLight(makeConv(88, { status: 'idle', unread: true })), 'done')

    const live: ConversationLive = {
      conversationId: 88,
      text: 'Line one\nChecking HookBridge now.',
      tools: [{ callId: 'c1', toolName: 'read', status: 'running' }],
      updatedAt: 2_000,
    }
    assert.equal(
      deriveBtwTraySnippet(ptr, makeConv(88, { status: 'working', doing: 'Reading hook-bridge.ts' }), live, 'en'),
      'Reading hook-bridge.ts',
    )
    assert.equal(
      deriveBtwTraySnippet(ptr, makeConv(88, { status: 'working' }), live, 'en'),
      'Checking HookBridge now.',
    )
    assert.equal(
      deriveBtwTraySnippet(ptr, makeConv(88, { status: 'error', lastError: 'Rate limited' }), undefined, 'en'),
      'Rate limited',
    )
    assert.equal(
      deriveBtwTraySnippet(ptr, makeConv(88, { status: 'idle', unread: true }), undefined, 'en'),
      'where is cache checked?',
    )

    assert.ok(btwTrayOpenAria('check logs', 'zh-CN').includes('check logs'))
    assert.ok(btwActionFailedNotice('keep', 'denied', 'en').includes('denied'))
    assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(JSON.stringify(BTW_COPY)))
  })
})

describe('BtwRunner lifecycle & guards', () => {
  function createRunnerHarness(opts: { parentReadOnly?: boolean; idleTtlMs?: number } = {}) {
    const kvMap = new Map<string, BtwKvRecord>()
    const docMap = new Map<number, BtwSessionState | null>()
    const convs = new Map<number, ConversationSummary>([[10, makeConv(10, { title: 'Parent' })]])
    let nextChildId = 700
    let nowValue = 5_000
    let parentReadOnly = opts.parentReadOnly === true

    const submitted: Array<{ id: number; text: string }> = []
    const forkParents: number[] = []
    const deletedIds: number[] = []
    const abortedIds: number[] = []
    const ownershipChanges: Array<{ id: number; owner: 'human' | 'helmx' }> = []
    const updatedPatches: Array<{ id: number; patch: Record<string, unknown> }> = []
    const managedLocks = new Map<number, number>()
    const fakeTimers = createFakeTimers()

    const kv: PluginKvHandle<BtwKvRecord> = {
      get: (k) => kvMap.get(k),
      set: (k, v) => { kvMap.set(k, v) },
      delete: (k) => kvMap.delete(k),
      list: () => ({ items: [...kvMap.entries()].map(([key, value]) => ({ key, value, updatedAt: nowValue })) }),
      clear: () => kvMap.clear(),
      flush: async () => {},
    }
    const btwDoc: PluginSessionDocHandle<BtwSessionState | null> = {
      get: (cid) => docMap.get(cid) ?? null,
      set: (cid, val) => { docMap.set(cid, val) },
      update: (cid, fn) => { docMap.set(cid, fn(docMap.get(cid) ?? null)) },
      delete: (cid) => { docMap.delete(cid) },
      listConversationIds: () => [...docMap.keys()],
      flush: async () => {},
    }

    const fakeCtx = {
      pluginId: BTW_PLUGIN_ID,
      consume: () =>
        parentReadOnly
          ? [
              {
                pluginId: 'builtin:plan',
                impl: {
                  assertActionAllowed() {
                    throw new HelmxError('action_read_only_violation', 'plan mode active', 403)
                  },
                },
              },
            ]
          : [],
      host: {
        redact: (s: string) => s,
        getConversation: (id: number) => {
          const c = convs.get(id)
          if (!c) throw new HelmxError('not_found', `missing #${id}`, 404)
          return c
        },
        forkConversation: async (parentId: number, forkOpts?: { title?: string; ownedBy?: 'human' | 'helmx' }) => {
          forkParents.push(parentId)
          const id = ++nextChildId
          const parent = convs.get(parentId)!
          const child = makeConv(id, {
            title: forkOpts?.title ?? `btw #${id}`,
            ownedBy: forkOpts?.ownedBy ?? 'helmx',
            forkedFrom: { conversationId: parentId },
            model: parent.model,
            status: 'working',
          })
          convs.set(id, child)
          return child
        },
        manageConversation: (id: number) => {
          managedLocks.set(id, (managedLocks.get(id) ?? 0) + 1)
          return () => {
            const cur = managedLocks.get(id) ?? 0
            if (cur <= 1) managedLocks.delete(id)
            else managedLocks.set(id, cur - 1)
          }
        },
        updateConversation: async (id: number, patch: Record<string, unknown>) => {
          updatedPatches.push({ id, patch })
          const prev = convs.get(id)!
          const next = { ...prev, ...patch } as ConversationSummary
          convs.set(id, next)
          return next
        },
        updateConversationGuarded: async (id: number, patch: Record<string, unknown>) => {
          updatedPatches.push({ id, patch })
          const prev = convs.get(id)!
          const next = { ...prev, ...patch } as ConversationSummary
          convs.set(id, next)
          return next
        },
        markConversationOwnership: (id: number, owner: 'human' | 'helmx') => {
          ownershipChanges.push({ id, owner })
          const prev = convs.get(id)
          if (prev) convs.set(id, { ...prev, ownedBy: owner })
        },
        getConversationDetail: async (id: number) => ({
          ...(convs.get(id) ?? makeConv(id)),
          entries: [],
        }),
        submitInputGuarded: async (id: number, text: string) => {
          submitted.push({ id, text })
        },
        abortConversationGuarded: async (id: number) => {
          abortedIds.push(id)
        },
        deleteConversationGuarded: async (id: number) => {
          deletedIds.push(id)
          if (!convs.has(id)) throw new HelmxError('not_found', `missing #${id}`, 404)
          convs.delete(id)
        },
      },
    } as unknown as HelmxPluginContext

    const runner = new BtwRunner({
      ctx: fakeCtx,
      kv,
      btwDoc,
      getConfig: () => ({}),
      now: () => nowValue,
      ...(opts.idleTtlMs !== undefined ? { idleTtlMs: opts.idleTtlMs } : {}),
      scheduleTimer: fakeTimers.scheduleTimer,
      clearScheduledTimer: fakeTimers.clearScheduledTimer,
    })

    return {
      runner,
      kvMap,
      docMap,
      convs,
      submitted,
      forkParents,
      deletedIds,
      abortedIds,
      ownershipChanges,
      updatedPatches,
      managedLocks,
      fakeTimers,
      setNow: (v: number) => { nowValue = v },
      setParentReadOnly: (v: boolean) => { parentReadOnly = v },
    }
  }

  test('clean zero-XML prompt, anti-nested fork, replace old #btw, and CLI keepOpen:false reap', TIMEOUT, async () => {
    const h = createRunnerHarness()

    // 1. CLI default keepOpen:false submits raw trimmed question (no XML wrapper) and reaps on settle
    const cliPromise = h.runner.ask(10, { question: '  why did ci fail?  ' })
    await Promise.resolve()
    // Wait a tick for async ask setup
    while (h.submitted.length === 0) await new Promise((r) => setImmediate(r))
    assert.equal(h.submitted[0]!.text, 'why did ci fail?')
    const cliBtwId = h.submitted[0]!.id
    assert.equal(h.docMap.get(10) ?? null, null, 'keepOpen:false must not populate parent btwDoc pointer')

    h.runner.handleTurnSettled(cliBtwId, 'completed', undefined, 'Because a lint rule failed.')
    const cliRes = await cliPromise
    assert.equal(cliRes.status, 'completed')
    assert.equal(cliRes.keepOpen, false)
    assert.equal(cliRes.btwConversationId, undefined, 'keepOpen:false omits btwConversationId after reap')
    assert.equal(cliRes.answer, 'Because a lint rule failed.')
    assert.equal(h.convs.has(cliBtwId), false)
    assert.equal(h.kvMap.size, 0)
    assert.equal(h.managedLocks.size, 0)

    // 2. Web keepOpen:true + wait:false writes lightweight pointer and keeps #btw open after settle
    const openRes1 = await h.runner.ask(10, { question: 'first side question', keepOpen: true, wait: false })
    assert.equal(openRes1.status, 'working')
    assert.equal(openRes1.keepOpen, true)
    const firstBtwId = openRes1.btwConversationId!
    assert.ok(firstBtwId > 0)
    assert.equal(h.docMap.get(10)?.btwConversationId, firstBtwId)
    assert.equal(h.docMap.get(firstBtwId)?.btwConversationId, firstBtwId)
    assert.deepEqual(h.runner.liveTaskLabels(), [`btw:10->${firstBtwId}`])

    // Calling ask targeting #btw itself resolves to parent #10, replaces #firstBtwId, never forks #btw->#btw
    const openRes2 = await h.runner.ask(firstBtwId, { question: 'second side question', keepOpen: true, wait: false })
    const secondBtwId = openRes2.btwConversationId!
    assert.notEqual(secondBtwId, firstBtwId)
    assert.deepEqual(h.forkParents, [10, 10, 10], 'all forks must originate from parent #10, never from #btw')
    assert.equal(h.convs.has(firstBtwId), false, 'prior #btw must be deleted when replaced')
    assert.equal(h.docMap.get(10)?.btwConversationId, secondBtwId)
  })

  test('keep promotes in-place (strips prefix or preserves edited title) and lifts guards; dismiss deletes #btw', TIMEOUT, async () => {
    const h = createRunnerHarness({ idleTtlMs: 30_000 })

    // Case A: default temp title gets 'btw: ' stripped on keep
    const r1 = await h.runner.ask(10, { question: 'check auth flow', keepOpen: true, wait: false })
    const btw1 = r1.btwConversationId!
    h.runner.handleTurnSettled(btw1, 'completed', undefined, 'Done')
    await new Promise((r) => setImmediate(r))
    assert.equal(h.managedLocks.has(btw1), false, 'manageConversation lock must release once idle')
    assert.deepEqual(h.runner.liveTaskLabels(), [])

    // While managed, agent_spawn is blocked with 409 btw_spawn_forbidden
    assert.throws(
      () => h.runner.assertAgentSpawnAllowed(btw1),
      (err: unknown) => err instanceof HelmxError && err.code === 'btw_spawn_forbidden' && err.status === 409,
    )

    const kept1 = await h.runner.keep(btw1)
    assert.deepEqual(kept1, { kept: true, conversationId: btw1, title: 'check auth flow' })
    assert.equal(h.convs.get(btw1)?.ownedBy, 'human')
    assert.equal(h.convs.get(btw1)?.tags.includes(BTW_TAG), false)
    assert.equal(h.docMap.get(10) ?? null, null)
    assert.equal(h.kvMap.size, 0)
    // After promotion, agent_spawn guard no longer applies
    assert.doesNotThrow(() => h.runner.assertAgentSpawnAllowed(btw1))

    // Case B: user-edited title is preserved verbatim on keep (callable from #parent too)
    const r2 = await h.runner.ask(10, { question: 'another check', keepOpen: true, wait: false })
    const btw2 = r2.btwConversationId!
    h.convs.set(btw2, { ...h.convs.get(btw2)!, title: 'Custom Deep Dive', status: 'idle' })
    const kept2 = await h.runner.keep(10)
    assert.deepEqual(kept2, { kept: true, conversationId: btw2, title: 'Custom Deep Dive' })
    assert.equal(h.convs.get(btw2)?.title, 'Custom Deep Dive')

    // Case C: dismiss works while running (aborts, deletes #btw, clears doc & KV)
    const r3 = await h.runner.ask(10, { question: 'abortable thread', keepOpen: true, wait: false })
    const btw3 = r3.btwConversationId!
    const dis = await h.runner.dismiss(btw3)
    assert.deepEqual(dis, { dismissed: true, btwConversationId: btw3 })
    assert.ok(h.abortedIds.includes(btw3))
    assert.equal(h.convs.has(btw3), false)
    assert.equal(h.docMap.get(10) ?? null, null)
    assert.equal(h.kvMap.size, 0)
  })

  test('idle TTL auto-reaps idle #btw, resets on activity, and enforces multi-turn Plan Mode guard', TIMEOUT, async () => {
    const h = createRunnerHarness({ parentReadOnly: false, idleTtlMs: 30_000 })

    const r = await h.runner.ask(10, { question: 'idle test', keepOpen: true, wait: false })
    const btwId = r.btwConversationId!
    h.convs.set(btwId, { ...h.convs.get(btwId)!, status: 'idle' })
    h.runner.handleTurnSettled(btwId, 'completed', undefined, 'Turn 1')
    await new Promise((r2) => setImmediate(r2))

    // Idle timer armed at 30_000ms
    const armed1 = h.fakeTimers.activeTimers().filter((t) => t.ms === 30_000)
    assert.equal(armed1.length, 1)

    // Activity on #btw renews lastActivityAt and re-arms timer
    h.setNow(15_000)
    h.runner.handleConversationEntry({
      type: 'conversation.entry',
      conversationId: btwId,
      entry: { id: 'e-follow', kind: 'helmx.input' },
    })
    assert.equal(h.kvMap.get(String(btwId))?.lastActivityAt, 15_000)
    assert.equal(armed1[0]!.cleared, true, 'old idle timer must be replaced on activity')
    assert.equal(h.fakeTimers.activeTimers().filter((t) => t.ms === 30_000).length, 1)

    // Parent enters Plan Mode dynamically -> turn 2 on #btw dynamically enforces read-only tools & section
    h.setParentReadOnly(true)
    assert.equal(h.runner.isReadOnlyBtwConversation(btwId), true)
    const filtered = h.runner.filterBeforeTurn({
      conversation: { id: btwId },
      tools: [{ name: 'read' }, { name: 'write' }, { name: 'subagent' }, { name: 'run_action' }],
      sections: [{ id: 'base', text: 'base' }],
    })
    assert.ok(filtered !== undefined)
    assert.deepEqual(
      filtered.tools.map((t) => t.name),
      ['read', 'run_action'],
    )
    assert.ok(filtered.sections.some((s) => s.id === BTW_PLAN_MODE_SECTION_ID))

    // Fire idle TTL timer -> automatically deletes #btw, clears doc & KV
    h.fakeTimers.fireLatest(30_000)
    await new Promise((r2) => setImmediate(r2))
    assert.equal(h.convs.has(btwId), false, 'idle TTL expiry must reap #btw')
    assert.equal(h.docMap.get(10) ?? null, null)
    assert.equal(h.kvMap.size, 0)
  })

  test('reconcileOrphanedSessions cleans crash-left KV records and stopAll cleans idle kept sessions', TIMEOUT, async () => {
    const h = createRunnerHarness({ idleTtlMs: 30_000 })
    h.convs.set(801, makeConv(801, { ownedBy: 'helmx', tags: [BTW_TAG] }))
    h.kvMap.set('801', {
      runId: 'orphan-1',
      parentConversationId: 10,
      btwConversationId: 801,
      readOnly: false,
      keepOpen: true,
      startedAt: 100,
      lastActivityAt: 100,
      initialTempTitle: 'btw: orphan',
    })
    h.kvMap.set('802', {
      runId: 'orphan-missing',
      parentConversationId: 10,
      btwConversationId: 802,
      readOnly: false,
      keepOpen: true,
      startedAt: 100,
      lastActivityAt: 100,
      initialTempTitle: 'btw: gone',
    })

    await h.runner.reconcileOrphanedSessions()
    assert.deepEqual(h.deletedIds, [801, 802])
    assert.equal(h.kvMap.size, 0)

    const openRes = await h.runner.ask(10, { question: 'kept until stopAll', keepOpen: true, wait: false })
    const keptId = openRes.btwConversationId!
    h.convs.set(keptId, { ...h.convs.get(keptId)!, status: 'idle' })
    h.runner.handleTurnSettled(keptId, 'completed', undefined, 'ok')
    await new Promise((r) => setImmediate(r))
    assert.equal(h.convs.has(keptId), true)

    await h.runner.stopAll()
    assert.equal(h.convs.has(keptId), false, 'stopAll must clean up idle kept #btw sessions')
    assert.equal(h.kvMap.size, 0)
  })
})
