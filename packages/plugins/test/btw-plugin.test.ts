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
import { describe, test } from 'vitest'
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
  BTW_JOIN_REPORT_RENDERER,
  BTW_MAX_IDLE_TTL_MS,
  BTW_MAX_TIMEOUT_MS,
  BTW_MIN_IDLE_TTL_MS,
  BTW_MIN_TIMEOUT_MS,
  BTW_PLAN_MODE_SECTION_ID,
  BTW_PLUGIN_ID,
  BTW_TAG,
  buildCrossProfileBtwPrompt,
  extractBtwTurnSnapshot,
  extractEntryToolUpdates,
  extractLatestSettledAssistantReply,
  formatBtwJoinPayload,
  formatBtwTempTitle,
  mergeToolCalls,
  normalizeBtwIdleTtlMs,
  normalizeBtwModel,
  normalizeBtwTimeoutMs,
  parseBtwAskQuery,
  parseUpstreamPlanView,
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
  extractLatestBtwReplyFromDetail,
  extractMarkdownChecklistItems,
  isBtwConversation,
  parseBtwJoinReportEntry,
  parseBtwParentPointer,
  parseBtwSessionState,
  parseBtwSlashArgs,
  resolveBtwCrossProfileId,
  shouldShowBtwParentTray,
} from '../src/btw/client/models.ts'
import { BTW_COPY, btwActionFailedNotice, btwTrayOpenAria } from '../src/btw/client/copy.ts'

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
  test('normalizers, title promotion, and disallowed side-effect tool set', () => {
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

    const crossTitle = formatBtwTempTitle('audit lock order', 'reviewer')
    assert.equal(crossTitle, 'btw(@reviewer): audit lock order')
    assert.equal(resolvePromotedBtwTitle(crossTitle, crossTitle), 'audit lock order')
    assert.equal(resolvePromotedBtwTitle('Manual Review Note', crossTitle), 'Manual Review Note')

    // @<profileId> query parsing
    assert.deepEqual(parseBtwAskQuery('plain question'), { question: 'plain question' })
    assert.deepEqual(parseBtwAskQuery('  @reviewer   Check lock order  '), {
      profileId: 'reviewer',
      question: 'Check lock order',
    })
    assert.deepEqual(parseBtwAskQuery('@helmx/protocol where is s.object?'), {
      question: '@helmx/protocol where is s.object?',
    })
    assert.deepEqual(parseBtwAskQuery('@Deprecated why?'), {
      question: '@Deprecated why?',
    })
    assert.deepEqual(parseBtwAskQuery('@reviewer literal text', 'planner'), {
      profileId: 'planner',
      question: '@reviewer literal text',
    })
    assert.throws(
      () => parseBtwAskQuery('@reviewer'),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    assert.throws(
      () => parseBtwAskQuery('check this', 'tier/strong'),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )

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

  test('sliceEntriesAfterBaseline and extractBtwTurnSnapshot redact secrets & aggregate tools/usage', () => {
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

  test('client models: pointer parser, attention gating, snippets, and zero Emoji copy', () => {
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
    assert.ok(btwActionFailedNotice('join', 'busy', 'en').includes('busy'))
    assert.ok(!/[\u{1F300}-\u{1FAFF}]/u.test(JSON.stringify(BTW_COPY)))

    // Cross-profile client helpers & checklist extraction
    assert.deepEqual(parseBtwSlashArgs('@reviewer check race'), { profileId: 'reviewer', question: 'check race' })
    assert.deepEqual(parseBtwSlashArgs('@helmx/ui button'), { question: '@helmx/ui button' })
    assert.equal(
      resolveBtwCrossProfileId({ ...ptr, profileId: 'reviewer', parentProfileId: 'assistant' }),
      'reviewer',
    )
    assert.equal(
      resolveBtwCrossProfileId({ ...ptr, profileId: 'assistant', parentProfileId: 'assistant' }),
      undefined,
    )

    const mdReply = [
      'Findings:',
      '- First race in queue',
      '* [x] Second issue with lock',
      '1. Third numbered item',
      '```ts',
      '- not a checklist item inside code fence',
      '```',
      '- Fourth item after fence',
    ].join('\n')
    assert.deepEqual(extractMarkdownChecklistItems(mdReply), [
      'First race in queue',
      'Second issue with lock',
      'Third numbered item',
      'Fourth item after fence',
    ])

    const detailWithBaseline = {
      ...makeConv(88),
      entries: [
        {
          id: 'p1',
          kind: 'pi.assistant',
          model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Parent old answer' }] }],
        },
        { id: 'b1', kind: 'helmx.input', data: { text: 'Question' } },
      ],
    }
    assert.equal(
      extractLatestBtwReplyFromDetail(detailWithBaseline, { ...ptr, baselineEntryId: 'p1' }),
      '',
      'must not mistake parent entries before baselineEntryId for a #btw reply',
    )
    const parsedJoin = parseBtwJoinReportEntry({
      id: 'j1',
      kind: 'helmx.input',
      data: {
        text: '<peer_assist from="@reviewer">Body</peer_assist>',
        meta: {
          renderer: BTW_JOIN_REPORT_RENDERER,
          fromProfileId: 'reviewer',
          btwConversationId: 88,
          question: 'Audit locks',
          note: 'Focus on item 1',
          selected: ['Fix lock A', 'Release in finally'],
          excerpt: '- Fix lock A\n- Release in finally',
          summary: 'Focus on item 1',
          dismissed: false,
        },
      },
    })
    assert.equal(parsedJoin.fromProfileId, 'reviewer')
    assert.equal(parsedJoin.btwConversationId, 88)
    assert.deepEqual(parsedJoin.selected, ['Fix lock A', 'Release in finally'])
  })

  test('cross-profile upstream context builder and peer_assist join formatter', () => {
    const secret = 'sk-top-secret-42'
    const redact = (s: string): string => s.replaceAll(secret, '[REDACTED]')
    const plan = parseUpstreamPlanView({
      mode: 'planning',
      awaitingApproval: false,
      draft: {
        title: `Migration ${secret}`,
        markdown: `1. Step A\n2. Token ${secret}`,
        version: 2,
        updatedAt: 1_000,
      },
      approved: {
        title: 'Previous Approved',
        version: 1,
        artifactId: 'art-1',
        artifactName: 'plan.md',
        approvedAt: 900,
        handoffUsed: false,
      },
    })
    assert.ok(plan !== undefined)
    assert.equal(plan.mode, 'planning')
    assert.equal(plan.approvedArtifactId, 'art-1')

    const parentEntries: ConversationEntry[] = [
      { id: 'old-1', kind: 'helmx.input', data: { origin: 'human', text: 'PRE_RESET_LEAK' } },
      { id: 'rst-1', kind: 'pi.reset' },
      { id: 'u1', kind: 'helmx.input', data: { origin: 'human', text: `Use key ${secret}` } },
      {
        id: 'a1',
        kind: 'pi.assistant',
        model: [
          { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: `Parent claims ${secret} is safe` }] },
        ],
      },
    ]

    const prompt = buildCrossProfileBtwPrompt({
      parentConversationId: 10,
      parentProfileId: 'assistant',
      targetProfileId: 'reviewer',
      parentEntries,
      plan,
      question: 'Is this lock order safe?',
      redact,
    })

    assert.ok(prompt.includes('parent_conversation_id="10"'))
    assert.ok(prompt.includes('parent_profile="assistant"'))
    assert.ok(prompt.includes('target_profile="reviewer"'))
    assert.ok(prompt.includes('<active_plan mode="planning" title="Migration [REDACTED]">'))
    assert.ok(prompt.includes('<approved_plan title="Previous Approved" artifact_id="art-1" artifact_name="plan.md" />'))
    assert.ok(prompt.includes('[User]: Use key [REDACTED]'))
    assert.ok(prompt.includes('[Parent @assistant]: Parent claims [REDACTED] is safe'))
    assert.ok(!prompt.includes('PRE_RESET_LEAK'), 'entries prior to pi.reset must not leak')
    assert.ok(!prompt.includes(secret), 'secrets must be redacted from upstream context')
    assert.ok(prompt.endsWith('\n\nIs this lock order safe?'))

    const latestReply = extractLatestSettledAssistantReply(
      [
        {
          id: 'e1',
          kind: 'pi.assistant',
          model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: `First ${secret}` }] }],
        },
        {
          id: 'e2',
          kind: 'pi.assistant',
          model: [{ role: 'assistant', stopReason: 'error', errorMessage: 'boom', content: [{ type: 'text', text: 'bad' }] }],
        },
      ],
      redact,
    )
    assert.equal(latestReply, 'First [REDACTED]')

    const joinPayload = formatBtwJoinPayload({
      fromProfileId: 'reviewer',
      btwConversationId: 88,
      question: 'Check locks',
      body: 'Full body',
      note: 'Apply point 1 first',
      selected: ['Fix lock order', 'Add unit test'],
    })
    assert.ok(joinPayload.includes('<peer_assist from="@reviewer" btw_conversation_id="88" question="Check locks">'))
    assert.ok(joinPayload.includes('<human_note>\nApply point 1 first\n</human_note>'))
    assert.ok(joinPayload.includes('<selected_points count="2">\n- Fix lock order\n- Add unit test\n</selected_points>'))
  })
})

describe('BtwRunner lifecycle & guards', () => {
  function createRunnerHarness(opts: {
    parentReadOnly?: boolean
    idleTtlMs?: number
    isClosing?: boolean
    config?: { model?: string; timeoutMs?: number; idleTtlMs?: number }
    profiles?: Record<string, { id: string; name?: string; managedByPlugin?: string; nodeId?: string; cwd?: string; model?: string }>
    plugins?: Array<{ id: string; enabled: boolean }>
    modelCatalog?: import('@helmx/protocol').ModelCatalog
    planView?: unknown
    resolveSpawnError?: Error
    redact?: (s: string) => string
  } = {}) {
    const kvMap = new Map<string, BtwKvRecord>()
    const docMap = new Map<number, BtwSessionState | null>()
    const convs = new Map<number, ConversationSummary>([[10, makeConv(10, { title: 'Parent' })]])
    const entriesByConv = new Map<number, ConversationEntry[]>()
    let nextChildId = 700
    let nowValue = 5_000
    let parentReadOnly = opts.parentReadOnly === true
    let isClosing = opts.isClosing === true
    let kvFlushCount = 0

    const profilesMap = new Map(
      Object.entries(
        opts.profiles ?? {
          assistant: { id: 'assistant', name: 'Assistant' },
          reviewer: { id: 'reviewer', name: 'Reviewer', cwd: '/review-repo', nodeId: 'remote-1', model: 'faux/reviewer-1' },
        },
      ),
    )
    const pluginsList = opts.plugins ?? [
      { id: BTW_PLUGIN_ID, enabled: true },
      { id: 'builtin:plan', enabled: opts.planView !== undefined },
    ]

    const submitted: Array<{ id: number; text: string; kvSnapshotAtSubmit?: BtwKvRecord }> = []
    const forkParents: number[] = []
    const createdInits: Array<Record<string, unknown>> = []
    const resolvedTargets: Array<Record<string, unknown>> = []
    const deliveredReports: Array<{ conversationId: number; text: string; opts: Record<string, unknown> }> = []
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
      flush: async () => { kvFlushCount += 1 },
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
        get isClosing() {
          return isClosing
        },
        redact: opts.redact ?? ((s: string) => s),
        ...(opts.modelCatalog !== undefined ? { listModels: async () => opts.modelCatalog! } : {}),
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
          const parentEntries = entriesByConv.get(parentId)
          if (parentEntries !== undefined && parentEntries.length > 0) {
            entriesByConv.set(id, [...parentEntries])
          }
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
          entries: entriesByConv.get(id) ?? [],
        }),
        createConversation: async (init: Record<string, unknown>) => {
          createdInits.push(init)
          const id = ++nextChildId
          const child = makeConv(id, {
            title: (init['title'] as string | undefined) ?? `btw #${id}`,
            profileId: (init['profileId'] as string | undefined) ?? 'assistant',
            cwd: (init['cwd'] as string | undefined) ?? '/repo',
            nodeId: (init['nodeId'] as string | undefined) ?? 'local',
            model: (init['model'] as string | undefined) ?? 'faux/faux-1',
            tags: Array.isArray(init['tags']) ? [...(init['tags'] as string[])] : [],
            ownedBy: (init['ownedBy'] as 'human' | 'helmx' | undefined) ?? 'helmx',
            status: 'working',
          })
          convs.set(id, child)
          return child
        },
        profiles: {
          get: async (id: string) => profilesMap.get(id),
          list: async () => [...profilesMap.values()],
        },
        listPlugins: () => pluginsList,
        resolveSpawnTarget: async (input: { parentConversationId: number; profileId?: string; fork?: boolean }) => {
          resolvedTargets.push(input)
          if (opts.resolveSpawnError !== undefined) throw opts.resolveSpawnError
          const prof = input.profileId !== undefined ? profilesMap.get(input.profileId) : undefined
          return {
            nodeId: prof?.nodeId ?? 'local',
            sourceCwd: prof?.cwd ?? '/repo',
            parentCwd: convs.get(input.parentConversationId)?.cwd,
          }
        },
        invokeAction: async (pluginId: string, actionId: string) => {
          if (pluginId === 'builtin:plan' && actionId === 'get') return opts.planView
          throw new HelmxError('not_found', `unknown action ${pluginId}.${actionId}`, 404)
        },
        deliverAgentReport: async (conversationId: number, text: string, reportOpts: Record<string, unknown>) => {
          deliveredReports.push({ conversationId, text, opts: reportOpts })
        },
        submitInputGuarded: async (id: number, text: string) => {
          const kvSnap = kvMap.get(String(id))
          submitted.push({ id, text, ...(kvSnap !== undefined ? { kvSnapshotAtSubmit: { ...kvSnap } } : {}) })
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

    const makeRunner = () =>
      new BtwRunner({
        ctx: fakeCtx,
        kv,
        btwDoc,
        getConfig: () => opts.config ?? {},
        now: () => nowValue,
        ...(opts.idleTtlMs !== undefined ? { idleTtlMs: opts.idleTtlMs } : {}),
        scheduleTimer: fakeTimers.scheduleTimer,
        clearScheduledTimer: fakeTimers.clearScheduledTimer,
      })

    const runner = makeRunner()

    return {
      runner,
      makeRunner,
      kvMap,
      docMap,
      convs,
      entriesByConv,
      submitted,
      forkParents,
      createdInits,
      resolvedTargets,
      deliveredReports,
      deletedIds,
      abortedIds,
      ownershipChanges,
      updatedPatches,
      managedLocks,
      fakeTimers,
      getKvFlushCount: () => kvFlushCount,
      setNow: (v: number) => { nowValue = v },
      setParentReadOnly: (v: boolean) => { parentReadOnly = v },
      setIsClosing: (v: boolean) => { isClosing = v },
    }
  }

  test('clean zero-XML prompt, anti-nested fork, replace old #btw, and CLI keepOpen:false reap', async () => {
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

  test('keep promotes in-place (strips prefix or preserves edited title) and lifts guards; dismiss deletes #btw', async () => {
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

  test('idle TTL auto-reaps idle #btw, resets on activity, and enforces multi-turn Plan Mode guard', async () => {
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

  test('reconcileOrphanedSessions cleans crash-left KV records, preserves human convs, and stopAll distinguishes isClosing vs disable', async () => {
    const h = createRunnerHarness({ idleTtlMs: 30_000 })
    h.convs.set(801, makeConv(801, { ownedBy: 'helmx', tags: [BTW_TAG] }))
    h.convs.set(803, makeConv(803, { ownedBy: 'human', tags: [] }))
    h.kvMap.set('801', {
      runId: 'orphan-1',
      parentConversationId: 10,
      btwConversationId: 801,
      question: 'orphan question',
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
      question: 'gone question',
      readOnly: false,
      keepOpen: true,
      startedAt: 100,
      lastActivityAt: 100,
      initialTempTitle: 'btw: gone',
    })
    h.kvMap.set('803', {
      runId: 'promoted-human',
      parentConversationId: 10,
      btwConversationId: 803,
      question: 'promoted question',
      readOnly: false,
      keepOpen: true,
      startedAt: 100,
      lastActivityAt: 100,
      initialTempTitle: 'btw: promoted',
    })

    await h.runner.reconcileOrphanedSessions()
    assert.deepEqual(h.deletedIds, [801], 'must only delete existing helmx conversation, never missing or human')
    assert.equal(h.convs.has(801), false)
    assert.equal(h.convs.has(803), true, 'externally promoted human conversation must never be deleted')
    assert.equal(h.kvMap.size, 0)

    // Explicit plugin disable (isClosing === false): stopAll must NOT call deleteConversationGuarded;
    // instead it marks KV orphaned:true so re-enable / next boot reaps cleanly in reconcile().
    const openRes = await h.runner.ask(10, { question: 'kept until disable', keepOpen: true, wait: false })
    const keptId = openRes.btwConversationId!
    h.convs.set(keptId, { ...h.convs.get(keptId)!, status: 'idle' })
    h.runner.handleTurnSettled(keptId, 'completed', undefined, 'ok')
    await new Promise((r) => setImmediate(r))
    assert.equal(h.convs.has(keptId), true)
    assert.deepEqual(h.runner.inUseItems(), [
      {
        kind: 'btw_session',
        id: String(keptId),
        label: `Temporary /btw session #${keptId} (parent #10)`,
      },
    ])

    h.setIsClosing(false)
    const deletedBeforeStop = h.deletedIds.length
    await h.runner.stopAll()
    assert.equal(h.deletedIds.length, deletedBeforeStop, 'stopAll must never call deleteConversationGuarded in stopWindow')
    assert.equal(h.convs.has(keptId), true)
    assert.equal(h.kvMap.get(String(keptId))?.orphaned, true)
    assert.equal(h.docMap.get(10) ?? null, null)

    // Re-enable -> prepare() rejects orphaned record, reconcile() reaps it
    const restartedAfterDisable = h.makeRunner()
    restartedAfterDisable.hydrateFromKv()
    assert.equal(restartedAfterDisable.isManagedBtwConversation(keptId), false)
    await restartedAfterDisable.reconcileOrphanedSessions()
    assert.equal(h.convs.has(keptId), false)
    assert.equal(h.kvMap.size, 0)

    // Graceful Hub shutdown (isClosing === true): stopAll preserves conversation & KV without orphaned:true
    const runner2 = h.makeRunner()
    const res2 = await runner2.ask(10, { question: 'survive shutdown', keepOpen: true, wait: false })
    const surviveId = res2.btwConversationId!
    h.convs.set(surviveId, { ...h.convs.get(surviveId)!, status: 'idle' })
    runner2.handleTurnSettled(surviveId, 'completed', undefined, 'saved')
    await new Promise((r) => setImmediate(r))

    h.setIsClosing(true)
    const flushBefore = h.getKvFlushCount()
    await runner2.stopAll()
    assert.equal(h.convs.has(surviveId), true, 'Hub shutdown must preserve #btw conversation')
    assert.equal(h.kvMap.get(String(surviveId))?.orphaned, undefined, 'Hub shutdown must NOT mark KV orphaned')
    assert.equal(h.kvMap.get(String(surviveId))?.question, 'survive shutdown')
    assert.ok(h.getKvFlushCount() > flushBefore, 'Hub shutdown must flush KV')
  })

  test('persists redacted question and initialBaselineEntryId to KV before submitInputGuarded and keeps them across activity', async () => {
    const secret = 'sk-secret-btw-kv'
    const h = createRunnerHarness({
      idleTtlMs: 30_000,
      redact: (s) => s.replaceAll(secret, '[REDACTED]'),
    })
    h.entriesByConv.set(10, [
      { id: 'parent-u1', kind: 'helmx.input', data: { text: 'Parent prompt' } },
      {
        id: 'parent-a1',
        kind: 'pi.assistant',
        model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Parent pre-fork answer' }] }],
      },
    ])

    const res = await h.runner.ask(10, {
      question: `Inspect token ${secret} carefully`,
      keepOpen: true,
      wait: false,
    })
    const btwId = res.btwConversationId!
    const submitSnap = h.submitted.at(-1)?.kvSnapshotAtSubmit
    assert.ok(submitSnap !== undefined)
    assert.equal(submitSnap.question, 'Inspect token [REDACTED] carefully')
    assert.equal(submitSnap.initialBaselineEntryId, 'parent-a1', 'initialBaselineEntryId must be in KV before submitInputGuarded')

    // Activity updates must preserve question and initialBaselineEntryId
    h.setNow(9_000)
    h.runner.handleConversationEntry({
      type: 'conversation.entry',
      conversationId: btwId,
      entry: { id: 'btw-u1', kind: 'helmx.input', data: { text: 'q' } },
    })
    const kvAfterEntry = h.kvMap.get(String(btwId))
    assert.equal(kvAfterEntry?.question, 'Inspect token [REDACTED] carefully')
    assert.equal(kvAfterEntry?.initialBaselineEntryId, 'parent-a1')
    assert.equal(kvAfterEntry?.lastActivityAt, 9_000)
  })

  test('hydrateFromKv restores idle sessions with remaining TTL, baselineEntryId, deduplication, and reaps invalid/expired records in reconcile', async () => {
    const h = createRunnerHarness({ idleTtlMs: 30_000 })
    h.convs.set(20, makeConv(20, { title: 'Second Parent', profileId: 'assistant' }))

    // 1. Valid idle session on parent #10 (with older duplicate #901 that must be reaped)
    h.convs.set(901, makeConv(901, { ownedBy: 'helmx', status: 'idle', tags: [BTW_TAG] }))
    h.convs.set(902, makeConv(902, { ownedBy: 'helmx', status: 'idle', tags: [BTW_TAG], profileId: 'reviewer' }))
    h.entriesByConv.set(902, [
      {
        id: 'parent-a1',
        kind: 'pi.assistant',
        model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Pre-fork parent answer' }] }],
      },
      { id: 'btw-u1', kind: 'helmx.input', data: { text: 'Hydrated question' } },
    ])
    h.kvMap.set('901', {
      runId: 'dup-old',
      parentConversationId: 10,
      btwConversationId: 901,
      question: 'older duplicate',
      readOnly: false,
      keepOpen: true,
      startedAt: 1_000,
      lastActivityAt: 2_000,
      initialTempTitle: 'btw: older duplicate',
    })
    h.kvMap.set('902', {
      runId: 'dup-new',
      parentConversationId: 10,
      btwConversationId: 902,
      question: 'newest hydrated question',
      readOnly: true,
      keepOpen: true,
      startedAt: 1_500,
      lastActivityAt: 4_000,
      initialTempTitle: 'btw(@reviewer): newest hydrated question',
      profileId: 'reviewer',
      parentProfileId: 'assistant',
      initialBaselineEntryId: 'parent-a1',
    })

    // 2. keepOpen:false -> must NOT hydrate, reaped in reconcile
    h.convs.set(903, makeConv(903, { ownedBy: 'helmx', status: 'idle', tags: [BTW_TAG] }))
    h.kvMap.set('903', {
      runId: 'cli-one-shot',
      parentConversationId: 20,
      btwConversationId: 903,
      question: 'cli question',
      readOnly: false,
      keepOpen: false,
      startedAt: 3_000,
      lastActivityAt: 4_500,
      initialTempTitle: 'btw: cli question',
    })

    // 3. Missing question (legacy/incomplete) -> must NOT hydrate, reaped
    h.convs.set(904, makeConv(904, { ownedBy: 'helmx', status: 'idle', tags: [BTW_TAG] }))
    h.kvMap.set('904', {
      runId: 'no-question',
      parentConversationId: 20,
      btwConversationId: 904,
      question: '   ',
      readOnly: false,
      keepOpen: true,
      startedAt: 3_000,
      lastActivityAt: 4_500,
      initialTempTitle: 'btw: legacy',
    })

    // 4. Parent missing -> must NOT hydrate, reaped
    h.convs.set(905, makeConv(905, { ownedBy: 'helmx', status: 'idle', tags: [BTW_TAG] }))
    h.kvMap.set('905', {
      runId: 'missing-parent',
      parentConversationId: 999,
      btwConversationId: 905,
      question: 'orphan parent',
      readOnly: false,
      keepOpen: true,
      startedAt: 3_000,
      lastActivityAt: 4_500,
      initialTempTitle: 'btw: orphan parent',
    })

    // 5. Externally promoted human -> must NOT hydrate, must NOT be deleted in reconcile (only KV cleared)
    h.convs.set(906, makeConv(906, { ownedBy: 'human', status: 'idle', tags: [] }))
    h.kvMap.set('906', {
      runId: 'human-owned',
      parentConversationId: 20,
      btwConversationId: 906,
      question: 'already promoted',
      readOnly: false,
      keepOpen: true,
      startedAt: 3_000,
      lastActivityAt: 4_500,
      initialTempTitle: 'btw: already promoted',
    })

    // 6. Expired idle session -> must NOT hydrate, reaped in reconcile
    h.convs.set(907, makeConv(907, { ownedBy: 'helmx', status: 'idle', tags: [BTW_TAG] }))
    h.kvMap.set('907', {
      runId: 'expired-idle',
      parentConversationId: 20,
      btwConversationId: 907,
      question: 'expired question',
      readOnly: false,
      keepOpen: true,
      startedAt: 1_000,
      lastActivityAt: 2_000,
      initialTempTitle: 'btw: expired question',
    })

    // Set clock to 24_000:
    // - #902 lastActivityAt=4_000 -> elapsed=20_000 -> remaining=10_000 (VALID)
    // - #907 lastActivityAt=2_000 -> elapsed=22_000 -> wait, make now=32_000 and #902 lastActivityAt=12_000
    h.kvMap.get('902')!.lastActivityAt = 12_000
    h.setNow(32_000) // #902 remaining = 30_000 - 20_000 = 10_000ms; #907 remaining = 30_000 - 30_000 = 0 -> expired

    const freshRunner = h.makeRunner()
    freshRunner.hydrateFromKv()

    assert.equal(freshRunner.isManagedBtwConversation(902), true)
    assert.equal(freshRunner.isReadOnlyBtwConversation(902), true)
    assert.equal(freshRunner.isManagedBtwConversation(901), false)
    assert.equal(freshRunner.isManagedBtwConversation(903), false)
    assert.equal(freshRunner.isManagedBtwConversation(904), false)
    assert.equal(freshRunner.isManagedBtwConversation(905), false)
    assert.equal(freshRunner.isManagedBtwConversation(906), false)
    assert.equal(freshRunner.isManagedBtwConversation(907), false)

    // btwDoc published for both parent #10 and #btw #902 with baselineEntryId & cross-profile fields
    assert.deepEqual(h.docMap.get(10), {
      id: 'dup-new',
      parentConversationId: 10,
      btwConversationId: 902,
      question: 'newest hydrated question',
      readOnly: true,
      startedAt: 1_500,
      profileId: 'reviewer',
      parentProfileId: 'assistant',
      baselineEntryId: 'parent-a1',
    })
    assert.deepEqual(h.docMap.get(902), h.docMap.get(10))
    assert.deepEqual(freshRunner.liveTaskLabels(), [])
    assert.deepEqual(freshRunner.inUseItems(), [
      { kind: 'btw_session', id: '902', label: 'Temporary /btw session #902 (parent #10)' },
    ])

    // Remaining TTL armed for 10_000ms (NOT reset to 30_000ms)
    const idleTimers = h.fakeTimers.activeTimers()
    assert.equal(idleTimers.length, 1)
    assert.equal(idleTimers[0]!.ms, 10_000)

    // btw.join after hydration MUST NOT mistake pre-fork parent-a1 reply for a #btw reply
    await assert.rejects(
      freshRunner.join(902),
      (err: unknown) => err instanceof HelmxError && err.code === 'btw_no_reply' && err.status === 409,
    )

    // Reconcile reaps 901, 903, 904, 905, 907; never deletes human 906; preserves hydrated 902
    await freshRunner.reconcileOrphanedSessions()
    assert.deepEqual([...h.deletedIds].sort((a, b) => a - b), [901, 903, 904, 905, 907])
    assert.equal(h.convs.has(906), true, 'human conversation must survive reconcile')
    assert.equal(h.convs.has(902), true, 'hydrated conversation must survive reconcile')
    assert.deepEqual([...h.kvMap.keys()], ['902'])

    // Firing the remaining 10_000ms TTL timer reaps #902 cleanly
    h.fakeTimers.fireLatest(10_000)
    await new Promise((r) => setImmediate(r))
    assert.equal(h.convs.has(902), false)
    assert.equal(h.docMap.get(10) ?? null, null)
    assert.equal(h.kvMap.size, 0)
  })

  test('hydrateFromKv arms manageLock, guards, and single-turn timeout safety for in-flight resumed turns, then releases lock and arms idleTimer on settle', async () => {
    const h = createRunnerHarness({
      idleTtlMs: 30_000,
      config: { timeoutMs: 45_000 },
    })
    h.convs.set(950, makeConv(950, { ownedBy: 'helmx', status: 'working', tags: [BTW_TAG] }))
    h.kvMap.set('950', {
      runId: 'inflight-1',
      parentConversationId: 10,
      btwConversationId: 950,
      question: 'in-flight question',
      readOnly: true,
      keepOpen: true,
      startedAt: 1_000,
      lastActivityAt: 1_000, // even if older than idleTtlMs, in-flight must still hydrate!
      initialTempTitle: 'btw: in-flight question',
      initialBaselineEntryId: 'parent-a1',
    })
    h.setNow(100_000)

    const freshRunner = h.makeRunner()
    freshRunner.hydrateFromKv()

    assert.equal(freshRunner.isManagedBtwConversation(950), true)
    assert.equal(h.managedLocks.get(950), 1, 'in-flight hydrated session must acquire manageConversation lock')
    assert.deepEqual(freshRunner.liveTaskLabels(), ['btw:10->950'])
    assert.deepEqual(freshRunner.inUseItems(), [], 'in-flight session is reported by liveTasks, not inUse')
    assert.throws(
      () => freshRunner.assertAgentSpawnAllowed(950),
      (err: unknown) => err instanceof HelmxError && err.code === 'btw_spawn_forbidden' && err.status === 409,
    )
    const filtered = freshRunner.filterBeforeTurn({
      conversation: { id: 950 },
      tools: [{ name: 'read' }, { name: 'write' }, { name: 'subagent' }],
      sections: [],
    })
    assert.deepEqual(filtered?.tools.map((t) => t.name), ['read'])

    // Single-turn resumed safety timer armed at configured timeoutMs (45_000)
    const safetyTimers = h.fakeTimers.activeTimers().filter((t) => t.ms === 45_000)
    assert.equal(safetyTimers.length, 1)

    // Firing safety timer calls abortConversationGuarded
    h.fakeTimers.fireLatest(45_000)
    await new Promise((r) => setImmediate(r))
    assert.deepEqual(h.abortedIds, [950])

    // When resumed turn settles, lock releases, liveTasks clears, inUse reports idle, and idleTimer arms
    h.convs.set(950, { ...h.convs.get(950)!, status: 'idle' })
    freshRunner.handleTurnSettled(950, 'aborted')
    await new Promise((r) => setImmediate(r))
    assert.equal(h.managedLocks.has(950), false)
    assert.deepEqual(freshRunner.liveTaskLabels(), [])
    assert.deepEqual(freshRunner.inUseItems(), [
      { kind: 'btw_session', id: '950', label: 'Temporary /btw session #950 (parent #10)' },
    ])
    assert.equal(h.fakeTimers.activeTimers().filter((t) => t.ms === 30_000).length, 1)

    // Also verify handleConversationUpsert(idle) clears safety timer & releases lock if upsert arrives first
    h.convs.set(951, makeConv(951, { ownedBy: 'helmx', status: 'blocked', tags: [BTW_TAG] }))
    h.kvMap.set('951', {
      runId: 'inflight-blocked',
      parentConversationId: 20,
      btwConversationId: 951,
      question: 'blocked question',
      readOnly: false,
      keepOpen: true,
      startedAt: 1_000,
      lastActivityAt: 1_000,
      initialTempTitle: 'btw: blocked question',
    })
    h.convs.set(20, makeConv(20, { title: 'Parent 20' }))

    const runner2 = h.makeRunner()
    runner2.hydrateFromKv()
    const blockedTimer = h.fakeTimers.activeTimers().find((t) => t.ms === 45_000)
    assert.ok(blockedTimer !== undefined)
    runner2.handleConversationUpsert({
      conversation: makeConv(951, { ownedBy: 'helmx', status: 'idle', tags: [BTW_TAG] }),
    })
    assert.equal(blockedTimer.cleared, true, 'upsert(idle) must clear resumed safety timer')
    assert.equal(h.managedLocks.has(951), false)
    assert.deepEqual(runner2.liveTaskLabels(), [])
    assert.ok(h.fakeTimers.activeTimers().some((t) => t.ms === 30_000))
  })

  test('cross-profile ask validates profile/owner/node, builds upstream_context with plan, and preserves same-profile fast path', async () => {
    const h = createRunnerHarness({
      profiles: {
        assistant: { id: 'assistant', name: 'Assistant' },
        reviewer: { id: 'reviewer', name: 'Reviewer', nodeId: 'node-r', cwd: '/review', model: 'faux/rev-1' },
        'disabled-prof': { id: 'disabled-prof', name: 'Disabled', managedByPlugin: 'ext:disabled-plugin' },
      },
      plugins: [
        { id: BTW_PLUGIN_ID, enabled: true },
        { id: 'builtin:plan', enabled: true },
        { id: 'ext:disabled-plugin', enabled: false },
      ],
      planView: {
        mode: 'planning',
        awaitingApproval: false,
        draft: { title: 'Lock Refactor', markdown: '1. Acquire A then B', version: 1, updatedAt: 100 },
      },
    })
    h.entriesByConv.set(10, [
      { id: 'p-u1', kind: 'helmx.input', data: { origin: 'human', text: 'Plan the lock refactor' } },
      {
        id: 'p-a1',
        kind: 'pi.assistant',
        model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Let us lock B then A.' }] }],
      },
    ])

    // 1. Explicit same-profile still takes fork fast path
    const sameRes = await h.runner.ask(10, {
      question: 'same profile check',
      profileId: 'assistant',
      keepOpen: true,
      wait: false,
    })
    assert.equal(sameRes.crossProfile, false)
    assert.equal(sameRes.profileId, 'assistant')
    assert.equal(sameRes.prefixInherited, true)
    assert.equal(h.forkParents.length, 1)
    assert.equal(h.createdInits.length, 0)
    const sameBtwId = sameRes.btwConversationId!

    // 2. Unknown profile fails fast with 404 without destroying existing #btw
    await assert.rejects(
      h.runner.ask(10, { question: '@missing-role check this', keepOpen: true, wait: false }),
      (err: unknown) => err instanceof HelmxError && err.code === 'not_found' && err.status === 404,
    )
    assert.equal(h.convs.has(sameBtwId), true, 'failed cross-profile validation must not destroy existing #btw')

    // 3. Profile managed by inactive plugin fails explicitly with 409
    await assert.rejects(
      h.runner.ask(10, { question: 'check', profileId: 'disabled-prof', keepOpen: true, wait: false }),
      (err: unknown) => err instanceof HelmxError && err.code === 'profile_owner_inactive' && err.status === 409,
    )

    // 4. Valid cross-profile via `/btw @reviewer ...` creates helmx conversation on resolved (nodeId, sourceCwd)
    const crossRes = await h.runner.ask(10, {
      question: '@reviewer Check lock ordering',
      keepOpen: true,
      wait: false,
    })
    assert.equal(crossRes.crossProfile, true)
    assert.equal(crossRes.profileId, 'reviewer')
    assert.equal(crossRes.prefixInherited, false)
    assert.equal(crossRes.question, 'Check lock ordering')
    assert.equal(h.createdInits.length, 1)
    assert.equal(h.createdInits[0]!['profileId'], 'reviewer')
    assert.equal(h.createdInits[0]!['nodeId'], 'node-r')
    assert.equal(h.createdInits[0]!['cwd'], '/review')
    assert.equal(h.createdInits[0]!['ownedBy'], 'helmx')
    assert.deepEqual(h.resolvedTargets[0], { parentConversationId: 10, profileId: 'reviewer', fork: false })

    // Verify submitted user message has anti-sycophancy <upstream_context> + <active_plan> + neutral <transcript>
    const submittedCross = h.submitted.at(-1)!
    assert.ok(submittedCross.text.includes('<upstream_context parent_conversation_id="10" parent_profile="assistant" target_profile="reviewer">'))
    assert.ok(submittedCross.text.includes('<active_plan mode="planning" title="Lock Refactor">'))
    assert.ok(submittedCross.text.includes('[Parent @assistant]: Let us lock B then A.'))
    assert.ok(submittedCross.text.endsWith('\n\nCheck lock ordering'))

    // SessionDoc projects profileId and parentProfileId
    const ptr = h.docMap.get(10)
    assert.equal(ptr?.profileId, 'reviewer')
    assert.equal(ptr?.parentProfileId, 'assistant')

    // Offline node fails fast honestly without falling back to local
    const offlineHarness = createRunnerHarness({
      resolveSpawnError: new HelmxError('node_offline', 'node remote-1 is offline', 409),
    })
    await assert.rejects(
      offlineHarness.runner.ask(10, { question: '@reviewer test offline', keepOpen: true, wait: false }),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_offline' && err.status === 409,
    )
    assert.equal(offlineHarness.createdInits.length, 0)
  })

  test('join enforces working/no-reply guardrails, delivers peer_assist report, supports selective points and optional dismiss', async () => {
    const h = createRunnerHarness()

    // No active #btw -> 404
    await assert.rejects(
      h.runner.join(10),
      (err: unknown) => err instanceof HelmxError && err.code === 'btw_not_found' && err.status === 404,
    )

    const cross = await h.runner.ask(10, { question: '@reviewer check edge cases', keepOpen: true, wait: false })
    const btwId = cross.btwConversationId!

    // Working -> 409 btw_in_flight
    await assert.rejects(
      h.runner.join(btwId),
      (err: unknown) => err instanceof HelmxError && err.code === 'btw_in_flight' && err.status === 409,
    )

    // Idle with NO settled assistant reply yet -> 409 btw_no_reply
    h.convs.set(btwId, { ...h.convs.get(btwId)!, status: 'idle' })
    h.runner.handleTurnSettled(btwId, 'aborted')
    await new Promise((r) => setImmediate(r))
    await assert.rejects(
      h.runner.join(btwId),
      (err: unknown) => err instanceof HelmxError && err.code === 'btw_no_reply' && err.status === 409,
    )

    // Add settled reply on #btw
    h.entriesByConv.set(btwId, [
      { id: 'u1', kind: 'helmx.input', data: { text: 'q' } },
      {
        id: 'a1',
        kind: 'pi.assistant',
        model: [
          {
            role: 'assistant',
            stopReason: 'stop',
            content: [{ type: 'text', text: '- Fix lock order\n- Guard empty input' }],
          },
        ],
      },
    ])

    // Full join (keeps #btw open)
    const res1 = await h.runner.join(10, { note: 'Please review' })
    assert.equal(res1.joined, true)
    assert.equal(res1.parentConversationId, 10)
    assert.equal(res1.btwConversationId, btwId)
    assert.equal(res1.fromProfileId, 'reviewer')
    assert.equal(res1.dismissed, false)
    assert.equal(h.convs.has(btwId), true, 'join without dismiss must keep #btw open')
    assert.equal(h.deliveredReports.length, 1)
    assert.equal(h.deliveredReports[0]!.conversationId, 10)
    assert.ok(h.deliveredReports[0]!.text.includes('<peer_assist from="@reviewer"'))
    assert.ok(h.deliveredReports[0]!.text.includes('Please review'))
    assert.equal(h.deliveredReports[0]!.opts['whenBusy'], 'followUp')
    assert.equal(
      (h.deliveredReports[0]!.opts['meta'] as Record<string, unknown>)['renderer'],
      BTW_JOIN_REPORT_RENDERER,
    )

    // Selective join with dismiss: true
    const res2 = await h.runner.join(btwId, {
      selected: ['Fix lock order'],
      dismiss: true,
    })
    assert.equal(res2.joined, true)
    assert.equal(res2.selectedCount, 1)
    assert.equal(res2.dismissed, true)
    assert.equal(h.convs.has(btwId), false, 'join with dismiss:true must delete #btw')
    assert.equal(h.docMap.get(10) ?? null, null)
    assert.ok(h.deliveredReports[1]!.text.includes('<selected_points count="1">\n- Fix lock order\n</selected_points>'))
  })

  test('T8 btw agent_turn guard: rejects /btw when parent effective model is agent_turn without dedicated LLM, and succeeds when dedicated btw LLM is configured', async () => {
    const modelCatalog: import('@helmx/protocol').ModelCatalog = {
      models: [
        { provider: 'acp', modelId: 'fake/m1', available: true, executionMode: 'agent_turn' },
        { provider: 'openai', modelId: 'gpt-4o-mini', available: true },
      ],
      thinkingLevels: {},
      defaultModel: 'acp/fake/m1',
      modelTiers: [
        { id: 'coding', model: 'acp/fake/m1', available: true, executionMode: 'agent_turn' },
      ],
    }

    // 1. Parent uses `acp/fake/m1` (or `tier/coding`) with no dedicated btw LLM -> explicit 409 error, no fork/create
    const h1 = createRunnerHarness({ modelCatalog })
    h1.convs.set(10, makeConv(10, { title: 'ACP Parent', model: 'tier/coding' }))
    await assert.rejects(
      () => h1.runner.ask(10, { question: 'Explain this file' }),
      (err: unknown) =>
        err instanceof HelmxError &&
        err.status === 409 &&
        err.code === 'btw_agent_turn_model_unsupported' &&
        err.message.includes('builtin:btw'),
    )
    assert.equal(h1.forkParents.length, 0)
    assert.equal(h1.createdInits.length, 0)

    // 2. Explicit LLM override via input.model succeeds on ACP parent
    const resOverride = await h1.runner.ask(10, {
      question: 'Explain this file',
      model: 'openai/gpt-4o-mini',
      wait: false,
    })
    assert.equal(resOverride.status, 'working')
    assert.ok(resOverride.btwConversationId !== undefined)

    // 3. Dedicated LLM configured in builtin:btw plugin config succeeds on ACP parent
    const h2 = createRunnerHarness({ modelCatalog, config: { model: 'openai/gpt-4o-mini' } })
    h2.convs.set(10, makeConv(10, { title: 'ACP Parent', model: 'acp/fake/m1' }))
    const resConfig = await h2.runner.ask(10, { question: 'Quick check', wait: false })
    assert.equal(resConfig.status, 'working')
    assert.ok(resConfig.btwConversationId !== undefined)
  })
})
