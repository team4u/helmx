/**
 * builtin:btw unit tests:
 * pure contracts, config normalizers, title promotion, post-baseline extraction, client models/copy,
 * and BtwRunner lifecycle (zero-XML prompt, anti-nested fork, keep/dismiss, Plan Mode & agent_spawn guards,
 * idle TTL auto-reap, KV hydration/reconcile/stopAll, cross-profile ask, join, and agent_turn model guard).
 */
import assert from 'node:assert/strict'
import { describe, test } from 'vitest'
import {
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID, HelmxError, type ConversationEntry, type ConversationSummary,
  type HelmxPluginContext, type ModelCatalog, type PluginKvHandle, type PluginSessionDocHandle,
} from '@helmx/protocol'
import {
  BTW_DEFAULT_IDLE_TTL_MS, BTW_JOIN_REPORT_RENDERER,
  BTW_MAX_IDLE_TTL_MS, BTW_MAX_TIMEOUT_MS, BTW_MIN_IDLE_TTL_MS, BTW_MIN_TIMEOUT_MS,
  BTW_PLUGIN_ID, BTW_TAG, buildCrossProfileBtwPrompt,
  extractBtwTurnSnapshot, extractEntryToolUpdates, extractBtwTurns,
  formatBtwJoinPayload, formatBtwTempTitle, mergeToolCalls, normalizeBtwIdleTtlMs,
  normalizeBtwModel, normalizeBtwTimeoutMs, parseBtwAskQuery, parseUpstreamPlanView,
  resolvePromotedBtwTitle, sliceEntriesAfterBaseline, type BtwKvRecord, type BtwSessionState,
} from '../src/btw.js'
import { PROJECT_CONTEXT_CAPABILITY_ID } from '../src/contracts.js'
import { BtwRunner } from '../src/btw/runner.js'
import {
  btwParentTrayStatusLight, deriveBtwTraySnippet, extractBtwConversationId,
  isBtwConversation,
  parseBtwJoinReportEntry, parseBtwParentPointer, parseBtwSessionState, parseBtwSlashArgs,
  resolveBtwCrossProfileId, shouldShowBtwParentTray,
} from '../src/btw/client/models.ts'
import { BTW_COPY, btwActionFailedNotice, btwTrayOpenAria } from '../src/btw/client/copy.ts'
import { assertRejectsCode, makeConversationSummary } from './helpers/plugin-test-env.js'
import { mixedSourceEntries } from './notes-evidence-samples.js'

const makeConv = (id: number, over: Partial<ConversationSummary> = {}) =>
  makeConversationSummary({ id, title: `Conv #${id}`, cwd: '/repo', model: 'faux/faux-1', completionSeq: 1, createdAt: 1_000, updatedAt: 1_000, ...over })

function createFakeTimers() {
  let seq = 0
  const timers: Array<{ id: number; ms: number; fn: () => void; cleared: boolean }> = []
  return {
    scheduleTimer: (fn: () => void, ms: number): ReturnType<typeof setTimeout> => {
      const e = { id: ++seq, ms, fn, cleared: false }; timers.push(e); return e as unknown as ReturnType<typeof setTimeout>
    },
    clearScheduledTimer: (h: ReturnType<typeof setTimeout>) => { (h as unknown as { cleared: boolean }).cleared = true },
    activeTimers: () => timers.filter((t) => !t.cleared),
    fireLatest: (ms?: number) => {
      const t = timers.filter((x) => !x.cleared && (ms === undefined || x.ms === ms)).at(-1)
      if (!t) throw new Error(`no active timer (ms=${String(ms)})`)
      t.cleared = true; t.fn()
    },
  }
}

describe('btw-plugin pure helpers & client models', () => {
  test('cross-profile context retains visible upstream messages and labels published background replies', () => {
    const prompt = buildCrossProfileBtwPrompt({
      parentConversationId: 1, parentProfileId: 'assistant', targetProfileId: 'reviewer',
      parentEntries: mixedSourceEntries(), question: 'Check the evidence', redact: text => text,
    })
    for (const line of [
      '[User]: Human requirement', '[Input]: Agent proposal', '[Input]: Scheduled check',
      '[Parent @assistant]: Assistant observation', '[Public background reply: Work report & check]: Published result',
    ]) assert.ok(prompt.includes(line), line)
    assert.doesNotMatch(prompt, /INTERNAL|Tests passed/)
    assert.ok(prompt.endsWith('\n\nCheck the evidence'))
  })

  test('normalizers, query/title helpers, snapshot extraction, client models, and cross-profile builders', () => {
    assert.deepEqual([normalizeBtwTimeoutMs(undefined, 90_000), normalizeBtwTimeoutMs(100), normalizeBtwTimeoutMs(999_999)], [90_000, BTW_MIN_TIMEOUT_MS, BTW_MAX_TIMEOUT_MS])
    assert.deepEqual([normalizeBtwIdleTtlMs(undefined), normalizeBtwIdleTtlMs(1_000), normalizeBtwIdleTtlMs(999_999_999)], [BTW_DEFAULT_IDLE_TTL_MS, BTW_MIN_IDLE_TTL_MS, BTW_MAX_IDLE_TTL_MS])
    assert.deepEqual([normalizeBtwModel('   '), normalizeBtwModel(' openai/gpt-5 ')], [undefined, 'openai/gpt-5'])

    const tmpT = formatBtwTempTitle('  check\nlogs  ')
    assert.deepEqual([tmpT, resolvePromotedBtwTitle(tmpT, tmpT), resolvePromotedBtwTitle('Custom', tmpT)], ['btw: check logs', 'check logs', 'Custom'])
    const crossT = formatBtwTempTitle('audit lock', 'reviewer')
    assert.deepEqual([crossT, resolvePromotedBtwTitle(crossT, crossT)], ['btw(@reviewer): audit lock', 'audit lock'])
    assert.ok(formatBtwTempTitle('x'.repeat(80)).endsWith('…') && formatBtwTempTitle('x'.repeat(80)).length <= 53)

    for (const [q, pid, exp] of [
      ['plain', undefined, { question: 'plain' }],
      ['  @reviewer   Check lock  ', undefined, { profileId: 'reviewer', question: 'Check lock' }],
      ['@helmx/protocol where?', undefined, { question: '@helmx/protocol where?' }],
      ['@Deprecated why?', undefined, { question: '@Deprecated why?' }],
      ['@reviewer literal', 'planner', { profileId: 'planner', question: '@reviewer literal' }],
    ] as const) assert.deepEqual(parseBtwAskQuery(q, pid), exp)
    for (const [q, pid] of [['@reviewer', undefined], ['check', 'tier/strong']] as const) {
      assert.throws(() => parseBtwAskQuery(q, pid), (e: unknown) => e instanceof HelmxError && e.code === 'validation_error' && e.status === 400)
    }
    // sliceEntriesAfterBaseline + extractBtwTurnSnapshot
    const entries: ConversationEntry[] = [{ id: 1, kind: 'helmx.input' }, { id: 2, kind: 'pi.assistant' }, { id: 3, kind: 'helmx.input' }, { id: 4, kind: 'pi.assistant' }]
    assert.deepEqual(sliceEntriesAfterBaseline(entries, 2), { found: true, entries: [entries[2]!, entries[3]!] })
    assert.equal(sliceEntriesAfterBaseline(entries, 999).found, false)

    const sec = 'sk-secret-999'; const redact = (s: string) => s.replaceAll(sec, '[REDACTED]')
    const turnEntries: ConversationEntry[] = [
      { id: 3, kind: 'helmx.input', data: { text: 'inspect' } },
      { id: 4, kind: 'pi.assistant', model: [
        { role: 'assistant', stopReason: 'error', errorMessage: `key=${sec}`, content: [{ type: 'text', text: 'abandoned' }] },
        { role: 'assistant', stopReason: 'toolUse', usage: { input: 100, cacheRead: 90, output: 15, totalTokens: 205 }, content: [{ type: 'text', text: `Check ${sec}` }, { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'p.json' } }] },
      ] },
      { id: 5, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'c1', toolName: 'read', isError: false, content: [{ type: 'text', text: `tok=${sec}` }] }] },
      { id: 6, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', usage: { input: 20, cacheRead: 110, output: 30, totalTokens: 160 }, content: [{ type: 'text', text: '0.8.0' }] }] },
    ]
    const snap = extractBtwTurnSnapshot(turnEntries, redact)
    assert.deepEqual({ ans: snap.answer, err: snap.error, usage: snap.usage, tc: snap.toolCalls }, {
      ans: 'Check [REDACTED]\n\n0.8.0', err: 'key=[REDACTED]', usage: { input: 120, cacheRead: 200, output: 45, totalTokens: 365 },
      tc: [{ callId: 'c1', name: 'read', status: 'done', summary: 'tok=[REDACTED]' }],
    })
    assert.deepEqual(mergeToolCalls(extractEntryToolUpdates(turnEntries[1]!, redact), extractEntryToolUpdates(turnEntries[2]!, redact)), snap.toolCalls)

    // Client models, attention gating, snippets, copy hygiene
    const ptr: BtwSessionState = { id: 'r1', parentConversationId: 10, btwConversationId: 88, question: 'where cache?', readOnly: false, startedAt: 1_000 }
    assert.deepEqual([parseBtwSessionState(null), parseBtwParentPointer(ptr, 10), parseBtwParentPointer(ptr, 99), extractBtwConversationId({ btwConversationId: 88 })], [null, ptr, null, 88])
    assert.deepEqual([isBtwConversation(makeConv(88, { ownedBy: 'helmx', tags: [BTW_TAG] })), isBtwConversation(makeConv(88, { ownedBy: 'human', tags: [BTW_TAG] })), isBtwConversation(makeConv(88, { ownedBy: 'helmx', tags: [] }))], [true, false, false])
    for (const [conv, show] of [[undefined, false], [makeConv(88, { status: 'idle', unread: false }), false], [makeConv(88, { status: 'idle', unread: true }), true], [makeConv(88, { status: 'working' }), true], [makeConv(88, { status: 'blocked' }), true], [makeConv(88, { status: 'error' }), true]] as const) {
      assert.equal(shouldShowBtwParentTray(conv), show)
    }
    assert.deepEqual(['working', 'blocked', 'error', 'idle'].map((s) => btwParentTrayStatusLight(makeConv(88, { status: s as ConversationSummary['status'], unread: true }))), ['running', 'blocked', 'error', 'done'])
    assert.equal(deriveBtwTraySnippet(ptr, makeConv(88, { status: 'idle' }), 'en'), 'where cache?')
    assert.equal(deriveBtwTraySnippet(ptr, makeConv(88, { status: 'error', lastError: 'Rate limited' }), 'en'), 'Rate limited')
    assert.ok(btwTrayOpenAria('logs', 'zh-CN').includes('logs') && btwActionFailedNotice('join', 'busy', 'en').includes('busy') && !/[\u{1F300}-\u{1FAFF}]/u.test(JSON.stringify(BTW_COPY)))
    assert.deepEqual(parseBtwSlashArgs('@reviewer check race'), { profileId: 'reviewer', question: 'check race' })
    assert.equal(resolveBtwCrossProfileId({ ...ptr, profileId: 'reviewer', parentProfileId: 'assistant' }), 'reviewer')
    assert.equal(resolveBtwCrossProfileId({ ...ptr, profileId: 'assistant', parentProfileId: 'assistant' }), undefined)
    assert.equal(parseBtwSessionState({ ...ptr, interruption: 'unknown' }), null)
    assert.equal(shouldShowBtwParentTray(makeConv(88, { status: 'idle' }), { ...ptr, interruption: 'timeout' }), true)
    assert.equal(deriveBtwTraySnippet({ ...ptr, interruption: 'aborted' }, makeConv(88, { status: 'idle' }), 'zh-CN'), '已停止 · 发消息继续')
    const turns = [{ id: 3, question: 'Q', answer: 'A' }]
    assert.deepEqual(parseBtwJoinReportEntry({ id: 1, kind: 'helmx.input', data: { meta: { renderer: BTW_JOIN_REPORT_RENDERER, fromProfileId: 'reviewer', btwConversationId: 88, turns } } }).turns, turns)

    // Cross-profile prompt & join payload
    const plan = parseUpstreamPlanView({ mode: 'planning', awaitingApproval: false, draft: { title: `Mig ${sec}`, markdown: `Tok ${sec}`, version: 2, updatedAt: 1 }, approved: { title: 'Prev', version: 1, artifactId: 'a1', artifactName: 'p.md', approvedAt: 1, handoffUsed: false } })!
    const prompt = buildCrossProfileBtwPrompt({
      parentConversationId: 10, parentProfileId: 'assistant', targetProfileId: 'reviewer', plan, question: 'Safe?', redact,
      parentEntries: [{ id: 1, kind: 'helmx.input', data: { origin: 'human', text: 'PRE_RESET' } }, { id: 2, kind: 'pi.reset' }, { id: 1, kind: 'helmx.input', data: { origin: 'human', text: `Key ${sec}` } }, { id: 1, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: `Safe ${sec}` }] }] }],
    })
    assert.ok(prompt.includes('parent_conversation_id="10"') && prompt.includes('Migration [REDACTED]'.replace('Migration', 'Mig')) && prompt.includes('artifact_id="a1"') && !prompt.includes('PRE_RESET') && !prompt.includes(sec) && prompt.endsWith('\n\nSafe?'))
    const session = { runId: 'r1', question: `Review ${sec}` }
    const start = { id: 3, kind: 'helmx.input', data: { id: 'btw:r1', origin: 'agent', text: '<upstream_context>private</upstream_context>' } }
    const done = { id: 6, question: 'Review [REDACTED]', answer: '0.8.0' }
    assert.deepEqual(extractBtwTurns([start, ...turnEntries.slice(1, -1)], session, redact), [])
    assert.deepEqual(extractBtwTurns([start, ...turnEntries.slice(1),
      { id: 7, kind: 'helmx.input', data: { origin: 'human', text: 'Later?' } },
      { id: 8, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'aborted', content: [{ type: 'text', text: 'partial' }] }] },
    ], session, redact), [done])
    assert.deepEqual(extractBtwTurns([start, ...turnEntries.slice(1), { id: 7, kind: 'pi.reset' }], session, redact), [])
    const jp = formatBtwJoinPayload({ fromProfileId: 'reviewer', btwConversationId: 88, turns: [done], note: 'N <x>' })
    assert.ok(jp.includes('<peer_assist from="@reviewer" btw_conversation_id="88"') && jp.includes('<human_note>N &lt;x&gt;</human_note>') && jp.includes('<question>Review [REDACTED]</question>\n<answer>0.8.0</answer>'))
    assert.throws(() => formatBtwJoinPayload({ fromProfileId: 'reviewer', btwConversationId: 88, turns: [{ ...done, answer: 'x'.repeat(32_000) }] }), /exceeds/)

  })
})

describe('BtwRunner lifecycle & guards', () => {
  function createRunnerHarness(opts: {
    project?: { resolve: (id: number) => { id: string } | undefined; onCreate?: () => void }
    forkModel?: string
    onCopy?: (targetId: number) => void
    parentReadOnly?: boolean; idleTtlMs?: number; isClosing?: boolean
    config?: { model?: string; timeoutMs?: number; idleTtlMs?: number }
    profiles?: Record<string, { id: string; name?: string; managedByPlugin?: string; model?: string }>
    plugins?: Array<{ id: string; enabled: boolean }>; modelCatalog?: ModelCatalog
    planView?: unknown; resolveSpawnError?: Error; redact?: (s: string) => string
  } = {}) {
    const kvMap = new Map<string, BtwKvRecord>()
    const docMap = new Map<number, BtwSessionState | null>()
    const convs = new Map<number, ConversationSummary>([[10, makeConv(10, { title: 'Parent' })]])
    const entriesByConv = new Map<number, ConversationEntry[]>()
    const profilesMap = new Map(Object.entries(opts.profiles ?? { assistant: { id: 'assistant', name: 'Assistant' }, reviewer: { id: 'reviewer', name: 'Reviewer', model: 'faux/reviewer-1' } }))
    const pluginsList = opts.plugins ?? [{ id: BTW_PLUGIN_ID, enabled: true }, { id: 'builtin:plan', enabled: opts.planView !== undefined }]
    let nextChildId = 700; let nowValue = 5_000; let parentReadOnly = opts.parentReadOnly === true; let isClosing = opts.isClosing === true; let kvFlushCount = 0

    const submitted: Array<{ id: number; text: string; kvSnapshotAtSubmit?: BtwKvRecord }> = []
    const forkParents: number[] = []; const createdInits: Array<Record<string, unknown>> = []; const resolvedTargets: Array<Record<string, unknown>> = []
    const deliveredReports: Array<{ conversationId: number; text: string; opts: Record<string, unknown> }> = []
    const deletedIds: number[] = []; const abortedIds: number[] = []; const managedLocks = new Map<number, number>()
    const fakeTimers = createFakeTimers()

    const kv: PluginKvHandle<BtwKvRecord> = {
      get: (k) => kvMap.get(k), set: (k, v) => { kvMap.set(k, v) }, delete: (k) => kvMap.delete(k),
      list: () => ({ items: [...kvMap.entries()].map(([key, value]) => ({ key, value, updatedAt: nowValue })) }),
      clear: () => kvMap.clear(), flush: async () => { kvFlushCount += 1 },
    }
    const btwDoc: PluginSessionDocHandle<BtwSessionState | null> = {
      get: (cid) => docMap.get(cid) ?? null, set: (cid, val) => { docMap.set(cid, val) },
      update: (cid, fn) => { docMap.set(cid, fn(docMap.get(cid) ?? null)) },
      delete: (cid) => { docMap.delete(cid) }, listConversationIds: () => [...docMap.keys()], flush: async () => {},
    }
    const updateConv = async (id: number, patch: Record<string, unknown>) => {
      const next = { ...convs.get(id)!, ...patch } as ConversationSummary; convs.set(id, next); return next
    }
    const fakeCtx = {
      pluginId: BTW_PLUGIN_ID,
      consume(id: string) {
        if (id === PROJECT_CONTEXT_CAPABILITY_ID) return [{ pluginId: 'test:projects', impl: { resolve: opts.project?.resolve ?? (() => ({ id: 'personal' })) } }]
        if (id !== CONVERSATION_ACTION_GUARD_CAPABILITY_ID || !parentReadOnly) return []
        return [{ pluginId: 'builtin:plan', impl: { assertActionAllowed() { throw new HelmxError('action_read_only_violation', 'plan', 403) } } }]
      },
      host: {
        get isClosing() { return isClosing },
        captureDelegation: () => ({ subjects: ['user:owner'], query: false }),
        withDelegation: (_: unknown, fn: () => unknown) => fn(),
        guardConversationAccess: () => () => {},
        readArtifact: async (conversationId: number, id: string) => ({ metadata: { conversationId, id, kind: 'upload', name: 'input.txt', mimeType: 'text/plain' }, bytes: Buffer.from('input') }),
        createArtifact: async (id: number) => { opts.onCopy?.(id); return { id: 'copied' } },
        redact: opts.redact ?? ((s: string) => s),
        ...(opts.modelCatalog ? { listModels: async () => opts.modelCatalog! } : {}),
        getConversation: (id: number) => { const c = convs.get(id); if (!c) throw new HelmxError('not_found', `missing #${id}`, 404); return c },
        forkConversation: async (parentId: number, forkOpts?: { title?: string; ownedBy?: 'human' | 'helmx' }) => {
          forkParents.push(parentId)
          const id = ++nextChildId
          const child = makeConv(id, { title: forkOpts?.title ?? `btw #${id}`, ownedBy: forkOpts?.ownedBy ?? 'helmx', forkedFrom: { conversationId: parentId }, model: opts.forkModel ?? convs.get(parentId)!.model, status: 'working' })
          convs.set(id, child)
          if (entriesByConv.get(parentId)?.length) entriesByConv.set(id, [...entriesByConv.get(parentId)!])
          return child
        },
        manageConversation: (id: number) => { managedLocks.set(id, (managedLocks.get(id) ?? 0) + 1); return () => { const c = managedLocks.get(id) ?? 0; if (c <= 1) managedLocks.delete(id); else managedLocks.set(id, c - 1) } },
        updateConversation: updateConv, updateConversationGuarded: updateConv,
        markConversationOwnership: (id: number, owner: 'human' | 'helmx') => { const p = convs.get(id); if (p) convs.set(id, { ...p, ownedBy: owner }) },
        getConversationDetail: async (id: number) => ({ ...(convs.get(id) ?? makeConv(id)), entries: entriesByConv.get(id) ?? [] }),
        createConversation: async (init: Record<string, unknown>) => {
          createdInits.push(init)
          opts.project?.onCreate?.()
          const id = ++nextChildId
          const child = makeConv(id, { title: (init['title'] as string) ?? `btw #${id}`, profileId: (init['profileId'] as string) ?? 'assistant', cwd: (init['cwd'] as string) ?? '/repo', nodeId: (init['nodeId'] as string) ?? 'local', model: (init['model'] as string) ?? 'faux/faux-1', tags: Array.isArray(init['tags']) ? [...(init['tags'] as string[])] : [], ownedBy: (init['ownedBy'] as 'human' | 'helmx') ?? 'helmx', status: 'working' })
          convs.set(id, child); return child
        },
        profiles: { get: async (id: string) => profilesMap.get(id), list: async () => [...profilesMap.values()] },
        listPlugins: () => pluginsList,
        resolveSpawnTarget: async (input: { parentConversationId: number; profileId?: string; fork?: boolean }) => {
          resolvedTargets.push(input)
          if (opts.resolveSpawnError) throw opts.resolveSpawnError
          const parent = convs.get(input.parentConversationId)!
          return { nodeId: parent.nodeId ?? 'local', sourceCwd: parent.cwd, parentCwd: parent.cwd }
        },
        invokeAction: async (pid: string, aid: string) => {
          if (pid === 'builtin:plan' && aid === 'get') return opts.planView
          throw new HelmxError('not_found', 'unknown', 404)
        },
        deliverAgentReport: async (conversationId: number, text: string, reportOpts: Record<string, unknown>) => { deliveredReports.push({ conversationId, text, opts: reportOpts }) },
        submitInputGuarded: async (id: number, text: string) => { const snap = kvMap.get(String(id)); submitted.push({ id, text, ...(snap ? { kvSnapshotAtSubmit: { ...snap } } : {}) }) },
        abortConversationGuarded: async (id: number) => { abortedIds.push(id) },
        deleteConversationGuarded: async (id: number) => { deletedIds.push(id); if (!convs.has(id)) throw new HelmxError('not_found', 'missing', 404); convs.delete(id) },
      },
    } as unknown as HelmxPluginContext

    const makeRunner = () => new BtwRunner({ ctx: fakeCtx, kv, btwDoc, getConfig: () => opts.config ?? {}, now: () => nowValue, ...(opts.idleTtlMs !== undefined ? { idleTtlMs: opts.idleTtlMs } : {}), scheduleTimer: fakeTimers.scheduleTimer, clearScheduledTimer: fakeTimers.clearScheduledTimer })
    const runner = makeRunner()
    const open = (question: string, options: { profileId?: string; timeoutMs?: number } = {}, target = 10) =>
      runner.ask(target, { question, keepOpen: true, wait: false, ...options })
    return {
      runner, open, makeRunner, kvMap, docMap, convs, entriesByConv, submitted, forkParents, createdInits, resolvedTargets,
      deliveredReports, deletedIds, abortedIds, managedLocks, fakeTimers,
      getKvFlushCount: () => kvFlushCount, setNow: (v: number) => { nowValue = v },
      setParentReadOnly: (v: boolean) => { parentReadOnly = v }, setIsClosing: (v: boolean) => { isClosing = v },
    }
  }

  test('a stale expected scope cannot replace the open side question or create a peer', async () => {
    const h = createRunnerHarness({ project: { resolve: () => ({ id: 'beta' }) } })
    const input = { question: 'Review', keepOpen: true, wait: false }
    const scope = { pluginId: 'test:projects', id: 'beta' }
    await h.runner.ask(10, { ...input, expectedScope: scope })
    for (const expectedScope of [{ ...scope, id: 'alpha' }, { ...scope, pluginId: 'other' }]) {
      await assertRejectsCode(() => h.runner.ask(10, { ...input, expectedScope }), 'project_membership_changed', 409)
    }
    assert.deepEqual(h.forkParents, [10])
    assert.deepEqual(h.createdInits, [])
    assert.deepEqual(h.deletedIds, [])
    assert.equal(h.submitted.length, 1)
    await h.runner.stopAll()
  })

  test('project initialization failure or concurrent move rolls back /btw without submitting input', async () => {
    const forked = createRunnerHarness({ project: {
      resolve: id => ({ id: id === 10 ? 'alpha' : 'beta' }),
    } })
    await assertRejectsCode(() => forked.open('Project?'), 'project_membership_changed', 409)
    assert.deepEqual([...forked.convs.keys()], [10])
    assert.deepEqual(forked.submitted, [])
    for (const fail of [true, false]) {
      let parentProject = 'alpha'
      const h = createRunnerHarness({ project: {
        resolve: id => ({ id: id === 10 ? parentProject : 'alpha' }),
        onCreate() {
          if (fail) throw new HelmxError('project_not_found', 'deleted', 404)
          parentProject = 'beta'
        },
      } })
      await assertRejectsCode(() => h.open('Project?', { profileId: 'reviewer' }),
        fail ? 'project_not_found' : 'project_membership_changed', fail ? 404 : 409)
      assert.deepEqual(h.createdInits[0]!['scope'], { pluginId: 'test:projects', id: 'alpha' })
      assert.deepEqual([...h.convs.keys()], [10])
      assert.deepEqual(h.submitted, [])
      assert.ok(!h.kvMap.size && !h.managedLocks.size && !h.docMap.size)
    }
  })

  test('a project move during attachment copy rolls back the side conversation before submission', async () => {
    for (const moveSource of [true, false]) {
      let moved: number | undefined
      const h = createRunnerHarness({
        project: { resolve: id => ({ id: id === moved ? 'beta' : 'alpha' }) },
        onCopy: targetId => { moved = moveSource ? 10 : targetId },
      })
      await assertRejectsCode(() => h.runner.ask(10, {
        question: 'Review', wait: false, keepOpen: true, attachments: ['source'],
        expectedScope: { pluginId: 'test:projects', id: 'alpha' },
      }), 'project_membership_changed', 409)
      assert.ok(moved !== undefined)
      assert.deepEqual(h.submitted, [])
      assert.deepEqual([...h.convs.keys()], [10])
      assert.ok(!h.kvMap.size && !h.managedLocks.size && !h.docMap.size)
    }
  })

  test('CLI reap, keepOpen replace/keep/dismiss, idle TTL, activity renewal, Plan Mode & spawn guards', async () => {
    const h = createRunnerHarness({ idleTtlMs: 30_000 })
    const cliP = h.runner.ask(10, { question: '  why did ci fail?  ' })
    while (h.submitted.length === 0) await new Promise((r) => setImmediate(r))
    assert.equal(h.submitted[0]!.text, 'why did ci fail?')
    const cliBtwId = h.submitted[0]!.id
    h.runner.handleTurnSettled(cliBtwId, 'completed', undefined, 'Lint failed.')
    const cliRes = await cliP
    assert.deepEqual({ st: cliRes.status, ko: cliRes.keepOpen, id: cliRes.btwConversationId, ans: cliRes.answer }, { st: 'completed', ko: false, id: undefined, ans: 'Lint failed.' })
    assert.ok(!h.convs.has(cliBtwId) && h.kvMap.size === 0 && h.managedLocks.size === 0)

    // keepOpen + anti-nested replace + keep (strip prefix & preserve custom title) + dismiss
    const b1 = (await h.open('check auth flow')).btwConversationId!
    const b2 = (await h.open('check auth v2', {}, b1)).btwConversationId!
    assert.ok(b2 !== b1 && !h.convs.has(b1) && h.forkParents.every((p) => p === 10))
    h.runner.handleTurnSettled(b2, 'completed', undefined, 'Done')
    await new Promise((r) => setImmediate(r))
    assert.throws(() => h.runner.assertAgentSpawnAllowed(b2), (e: unknown) => e instanceof HelmxError && e.code === 'btw_spawn_forbidden' && e.status === 409)
    assert.deepEqual(await h.runner.keep(b2), { kept: true, conversationId: b2, title: 'check auth v2' })
    assert.ok(h.convs.get(b2)?.ownedBy === 'human' && !h.convs.get(b2)?.tags.includes(BTW_TAG))
    assert.doesNotThrow(() => h.runner.assertAgentSpawnAllowed(b2))

    const r3 = await h.open('another')
    h.convs.set(r3.btwConversationId!, { ...h.convs.get(r3.btwConversationId!)!, title: 'Custom Dive', status: 'idle' })
    assert.equal((await h.runner.keep(10)).title, 'Custom Dive')

    const r4 = await h.open('abortable')
    assert.deepEqual(await h.runner.dismiss(r4.btwConversationId!), { dismissed: true, btwConversationId: r4.btwConversationId! })
    assert.ok(h.abortedIds.includes(r4.btwConversationId!) && !h.convs.has(r4.btwConversationId!))

    // Idle TTL renewal, dynamic Plan Mode filter, and TTL expiry reap
    const r5 = await h.open('idle test')
    const b5 = r5.btwConversationId!
    h.convs.set(b5, { ...h.convs.get(b5)!, status: 'idle' })
    h.runner.handleTurnSettled(b5, 'completed', undefined, 'Turn 1')
    await new Promise((r) => setImmediate(r))
    const t1 = h.fakeTimers.activeTimers().find((t) => t.ms === 30_000)!
    h.setNow(15_000)
    h.runner.handleConversationEntry({ type: 'conversation.entry', conversationId: b5, entry: { id: 10, kind: 'helmx.input' } })
    assert.ok(t1.cleared && h.kvMap.get(String(b5))?.lastActivityAt === 15_000)

    assert.equal(h.runner.isManagedBtwConversation(10), false)
    assert.equal(h.runner.toolPolicy(b5).allowsTool('write'), true)
    h.setParentReadOnly(true)
    const policy = h.runner.toolPolicy(b5)
    assert.deepEqual(['read', 'write', 'custom_probe', 'run_action'].filter(policy.allowsTool), ['read', 'run_action'])
    assert.equal(policy.readOnlyActions, true)

    h.fakeTimers.fireLatest(30_000)
    await new Promise((r) => setImmediate(r))
    assert.ok(!h.convs.has(b5) && h.kvMap.size === 0)
  })

  test('interactive turns run without a deadline, including blocked and resumed turns, while one-shot calls time out', async () => {
    const h = createRunnerHarness({ config: { timeoutMs: 7_000 }, isClosing: true })
    const w = await h.open('Long question')
    const id = w.btwConversationId!
    assert.deepEqual(h.fakeTimers.activeTimers(), [])
    h.setNow(500_000)
    h.convs.set(id, { ...h.convs.get(id)!, status: 'blocked' })
    await h.runner.stopAll()
    const restored = h.makeRunner()
    restored.hydrateFromKv()
    assert.deepEqual(h.fakeTimers.activeTimers(), [])
    assert.equal(h.managedLocks.get(id), 1)
    h.convs.set(id, { ...h.convs.get(id)!, status: 'idle' })
    restored.handleTurnSettled(id, 'aborted')
    assert.equal(h.docMap.get(id)?.interruption, 'aborted')
    assert.deepEqual(h.fakeTimers.activeTimers().map(t => t.ms), [BTW_DEFAULT_IDLE_TTL_MS])
    await restored.dismiss(10)
    const oneShot = restored.ask(10, { question: 'Short question' })
    while (h.submitted.length < 2) await new Promise(resolve => setImmediate(resolve))
    const cliId = h.submitted.at(-1)!.id
    h.fakeTimers.fireLatest(7_000)
    assert.deepEqual(h.abortedIds, [cliId])
    restored.handleTurnSettled(cliId, 'aborted')
    assert.equal((await oneShot).status, 'timeout')
    assert.ok(!h.convs.has(cliId))
  })

  test('explicit first-turn timeout survives restart with remaining budget and clears on the next turn', async () => {
    const h = createRunnerHarness({ isClosing: true })
    const w = await h.open('Bounded', { timeoutMs: 8_000 })
    const id = w.btwConversationId!
    assert.deepEqual(h.fakeTimers.activeTimers().map(t => t.ms), [8_000])
    await h.runner.stopAll()
    h.setNow(11_000)
    const restored = h.makeRunner()
    restored.hydrateFromKv()
    h.fakeTimers.fireLatest(2_000)
    assert.deepEqual(h.abortedIds, [id])
    h.convs.set(id, { ...h.convs.get(id)!, status: 'idle', completionSeq: 2 })
    restored.handleTurnSettled(id, 'aborted')
    assert.equal(h.docMap.get(10)?.interruption, 'timeout')
    assert.equal(h.kvMap.get(String(id))?.timeout, undefined)
    await restored.stopAll()
    const resumed = h.makeRunner()
    resumed.hydrateFromKv()
    assert.equal(h.docMap.get(id)?.interruption, 'timeout')
    resumed.handleConversationUpsert({ conversation: { ...h.convs.get(id), status: 'working' } })
    assert.equal(h.docMap.get(10)?.interruption, undefined)
    assert.deepEqual(h.fakeTimers.activeTimers(), [])
    resumed.handleTurnSettled(id, 'completed')
    assert.equal(h.docMap.get(id)?.interruption, undefined)
    assert.equal(h.managedLocks.has(id), false)
  })

  test('KV persistence before submit, hydrateFromKv (idle + in-flight), reconcileOrphanedSessions, and stopAll', async () => {
    const sec = 'sk-secret-btw-kv'
    const h = createRunnerHarness({ idleTtlMs: 30_000, config: { timeoutMs: 45_000 }, redact: (s) => s.replaceAll(sec, '[REDACTED]') })
    h.convs.set(20, makeConv(20, { title: 'Parent 20' }))
    h.entriesByConv.set(10, [{ id: 10, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Pre-fork' }] }] }])

    // Persists redacted question & initialBaselineEntryId BEFORE submitInputGuarded
    const res = await h.open(`Inspect ${sec}`)
    const bId = res.btwConversationId!
    assert.deepEqual({ q: h.submitted.at(-1)?.kvSnapshotAtSubmit?.question, base: h.submitted.at(-1)?.kvSnapshotAtSubmit?.initialBaselineEntryId }, { q: 'Inspect [REDACTED]', base: 10 })
    h.convs.set(bId, { ...h.convs.get(bId)!, status: 'idle' })
    h.runner.handleTurnSettled(bId, 'completed', undefined, 'ok')
    await new Promise((r) => setImmediate(r))

    // stopAll on disable (isClosing=false) marks orphaned:true without calling deleteConversationGuarded; re-enable reaps
    const delBefore = h.deletedIds.length
    await h.runner.stopAll()
    assert.ok(h.deletedIds.length === delBefore && h.kvMap.get(String(bId))?.orphaned === true)
    const rAfterDis = h.makeRunner(); rAfterDis.hydrateFromKv()
    assert.equal(rAfterDis.isManagedBtwConversation(bId), false)
    await rAfterDis.reconcileOrphanedSessions()
    assert.ok(!h.convs.has(bId) && h.kvMap.size === 0)

    // Graceful shutdown (isClosing=true) preserves KV without orphaned:true & flushes
    const rShut = h.makeRunner()
    const sRes = await rShut.ask(10, { question: 'survive', keepOpen: true, wait: false })
    const sId = sRes.btwConversationId!
    h.convs.set(sId, { ...h.convs.get(sId)!, status: 'idle' })
    rShut.handleTurnSettled(sId, 'completed', undefined, 'saved')
    await new Promise((r) => setImmediate(r))
    h.setIsClosing(true); const fl0 = h.getKvFlushCount()
    await rShut.stopAll()
    assert.ok(h.convs.has(sId) && h.kvMap.get(String(sId))?.orphaned === undefined && h.getKvFlushCount() > fl0)
    h.kvMap.clear()

    // hydrateFromKv matrix: dedup (901 vs 902), keepOpen:false (903), blank q (904), missing parent (905), human (906), expired (907), in-flight working (950) & blocked (951)
    const seedKv = (id: number, over: Partial<BtwKvRecord> = {}, convOver: Partial<ConversationSummary> = {}) => {
      if (id !== 902_999) h.convs.set(id, makeConv(id, { ownedBy: 'helmx', status: 'idle', tags: [BTW_TAG], ...convOver }))
      h.kvMap.set(String(id), { delegation: { subjects: ['user:owner'], query: false }, runId: `r-${id}`, parentConversationId: 20, btwConversationId: id, question: `q-${id}`, readOnly: false, keepOpen: true, startedAt: 1_000, lastActivityAt: 4_500, initialTempTitle: `btw: q-${id}`, ...over })
    }
    seedKv(901, { parentConversationId: 10, lastActivityAt: 2_000 })
    seedKv(902, { parentConversationId: 10, lastActivityAt: 12_000, readOnly: true, profileId: 'reviewer', parentProfileId: 'assistant', initialBaselineEntryId: 10 }, { profileId: 'reviewer' })
    h.entriesByConv.set(902, [{ id: 10, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Pre-fork' }] }] }])
    seedKv(903, { keepOpen: false })
    seedKv(904, { question: '   ' })
    seedKv(905, { parentConversationId: 999 })
    seedKv(906, {}, { ownedBy: 'human', tags: [] })
    seedKv(907, { lastActivityAt: 2_000 })
    seedKv(950, { parentConversationId: 20, readOnly: true, lastActivityAt: 1_000 }, { status: 'working' })
    h.setNow(32_000)

    const fresh = h.makeRunner()
    fresh.hydrateFromKv()
    assert.ok(fresh.isManagedBtwConversation(902) && fresh.isReadOnlyBtwConversation(902) && fresh.isManagedBtwConversation(950))
    for (const bad of [901, 903, 904, 905, 906, 907]) assert.equal(fresh.isManagedBtwConversation(bad), false)
    assert.ok(fresh.hasToolPolicy(903) && !fresh.toolPolicy(903).allowsTool('write') && !fresh.hasToolPolicy(906))
    assert.throws(() => fresh.assertAgentSpawnAllowed(903), { code: 'btw_spawn_forbidden' })
    assert.equal(h.managedLocks.get(950), 1)
    assert.deepEqual(fresh.liveTaskLabels(), ['btw:20->950'])
    await assertRejectsCode(() => fresh.join(902), 'btw_no_reply', 409)
    h.deletedIds.length = 0
    await fresh.reconcileOrphanedSessions()
    assert.deepEqual([...h.deletedIds].sort((a, b) => a - b), [901, 903, 904, 905, 907])
    assert.ok(h.convs.has(906) && h.convs.has(902) && h.convs.has(950))
    assert.ok(!fresh.hasToolPolicy(903))

    // Only the idle session has a timer. Resuming a live interactive turn must not impose the one-shot timeout.
    assert.deepEqual(h.fakeTimers.activeTimers().map(t => t.ms), [10_000])
    assert.ok(!h.abortedIds.includes(950))
    h.convs.set(950, { ...h.convs.get(950)!, status: 'idle' })
    fresh.handleTurnSettled(950, 'aborted'); await new Promise((r) => setImmediate(r))
    assert.equal(h.managedLocks.has(950), false)
    h.fakeTimers.fireLatest(10_000); await new Promise((r) => setImmediate(r))
    assert.equal(h.convs.has(902), false)
  })

  test('cross-profile ask and join guardrails', async () => {
    const h = createRunnerHarness({
      profiles: {
        assistant: { id: 'assistant', name: 'Assistant' },
        reviewer: { id: 'reviewer', name: 'Reviewer', model: 'faux/rev-1' },
        'disabled-prof': { id: 'disabled-prof', name: 'Disabled', managedByPlugin: 'ext:disabled' },
      },
      plugins: [{ id: BTW_PLUGIN_ID, enabled: true }, { id: 'builtin:plan', enabled: true }, { id: 'ext:disabled', enabled: false }],
      planView: { mode: 'planning', awaitingApproval: false, draft: { title: 'Lock Refactor', markdown: '1. A->B', version: 1, updatedAt: 100 } },
    })
    h.entriesByConv.set(10, [{ id: 1, kind: 'helmx.input', data: { origin: 'human', text: 'Plan locks' } }, { id: 1, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'Lock B then A.' }] }] }])

    // Same-profile fast path + validation failures don't destroy existing #btw
    const same = await h.open('same', { profileId: 'assistant' })
    assert.ok(!same.crossProfile && h.forkParents.length === 1)
    await assertRejectsCode(() => h.open('@missing-role x'), 'not_found', 404)
    await assertRejectsCode(() => h.open('x', { profileId: 'disabled-prof' }), 'profile_owner_inactive', 409)
    assert.equal(h.convs.has(same.btwConversationId!), true)

    // Cross-profile ask builds <upstream_context> + <active_plan>
    const cross = await h.open('@reviewer Check lock ordering')
    assert.ok(cross.crossProfile && cross.profileId === 'reviewer')
    assert.partialDeepStrictEqual(h.createdInits[0], { nodeId: 'local', cwd: '/repo', scope: { pluginId: 'test:projects', id: 'personal' } })
    assert.ok(h.submitted.at(-1)!.text.includes('<upstream_context') && h.submitted.at(-1)!.text.includes('<active_plan') && h.submitted.at(-1)!.text.endsWith('\n\nCheck lock ordering'))

    // Offline node fails fast
    const offH = createRunnerHarness({ resolveSpawnError: new HelmxError('node_offline', 'offline', 409) })
    await assertRejectsCode(() => offH.open('@reviewer x'), 'node_offline', 409)
    assert.equal(offH.createdInits.length, 0)

    // Join guardrails (in_flight -> no_reply -> full join -> selective join + dismiss)
    const btwId = cross.btwConversationId!
    await assertRejectsCode(() => h.runner.join(btwId), 'btw_in_flight', 409)
    h.convs.set(btwId, { ...h.convs.get(btwId)!, status: 'idle' })
    h.runner.handleTurnSettled(btwId, 'aborted'); await new Promise((r) => setImmediate(r))
    await assertRejectsCode(() => h.runner.join(btwId), 'btw_no_reply', 409)
    const reply = (id: number, text: string): ConversationEntry => ({ id, kind: 'pi.assistant', model: [{ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] }] })
    h.entriesByConv.set(btwId, [
      { id: 2, kind: 'helmx.input', data: { id: `btw:${cross.id}`, origin: 'agent', text: 'upstream packet' } }, reply(3, '- Fix lock\n- Add test'),
      { id: 4, kind: 'helmx.input', data: { origin: 'human', text: 'Extra?' } }, reply(5, 'Use CAS'),
    ])
    h.runner.handleTurnSettled(btwId, 'completed')
    assert.deepEqual((await h.runner.turns(10)).turns.map(t => t.id), [3, 5])
    await assertRejectsCode(() => h.runner.join(btwId, { turnIds: [3, 99], dismiss: true }), 'btw_turns_changed', 409)
    await assertRejectsCode(() => h.runner.join(btwId, { turnIds: [3, 3] }), 'validation_error', 400)
    assert.equal(h.deliveredReports.length, 0)
    const j1 = await h.runner.join(10, { note: 'Review' })
    assert.ok(j1.joined && !j1.dismissed && h.convs.has(btwId) && h.deliveredReports[0]!.text.includes('Use CAS') && !h.deliveredReports[0]!.text.includes('Fix lock'))
    const j2 = await h.runner.join(btwId, { turnIds: [5, 3], dismiss: true })
    assert.equal(h.deliveredReports[0]!.opts['whenBusy'], undefined)
    const report = h.deliveredReports[1]!.text
    assert.ok(j2.joined && j2.turnCount === 2 && j2.dismissed && !h.convs.has(btwId))
    assert.ok(report.includes('Check lock ordering') && !report.includes('upstream packet') && report.indexOf('Fix lock') < report.indexOf('Use CAS'))
  })

  test('external session and first-turn models are rejected before replacing a side question', async () => {
    const modelCatalog: ModelCatalog = {
      models: [{ provider: 'acp', modelId: 'fake/m1', available: true, executionMode: 'agent_turn' }, { provider: 'openai', modelId: 'gpt-4o-mini', available: true }],
      thinkingLevels: {}, defaultModel: 'acp/fake/m1', modelTiers: [{ id: 'coding', model: 'acp/fake/m1', available: true, executionMode: 'agent_turn' }],
    }
    const planned = createRunnerHarness({ modelCatalog, parentReadOnly: true })
    const existing = await planned.open('Keep this question')
    for (const profileId of ['assistant', 'reviewer']) {
      for (const [model, nextTurnModel] of [
        ['openai/gpt-4o-mini', 'acp/fake/m1'], ['openai/gpt-4o-mini', 'tier/coding'], ['tier/coding', 'openai/gpt-4o-mini'],
      ] as const) {
        await assertRejectsCode(() => planned.runner.ask(10, { question: 'Explain', profileId, model, nextTurnModel, wait: false }),
          'btw_agent_turn_model_unsupported', 409)
      }
    }
    assert.ok(existing.readOnly && planned.convs.has(existing.btwConversationId!))
    assert.equal(planned.submitted.length, 1)
    assert.equal(planned.createdInits.length, 0)
    await planned.runner.stopAll()

    const realigned = createRunnerHarness({ modelCatalog, forkModel: 'acp/fake/m1' })
    await assertRejectsCode(() => realigned.runner.ask(10, {
      question: 'Explain', nextTurnModel: 'openai/gpt-4o-mini', wait: false, keepOpen: true,
    }), 'btw_agent_turn_model_unsupported', 409)
    assert.deepEqual(realigned.forkParents, [10])
    assert.deepEqual(realigned.submitted, [])
    assert.deepEqual([...realigned.convs.keys()], [10])
    const hAcp = createRunnerHarness({ modelCatalog })
    hAcp.convs.set(10, makeConv(10, { model: 'tier/coding' }))
    await assertRejectsCode(() => hAcp.runner.ask(10, { question: 'Explain' }), 'btw_agent_turn_model_unsupported', 409)
    assert.equal((await hAcp.runner.ask(10, { question: 'Explain', model: 'openai/gpt-4o-mini', wait: false })).status, 'working')
    const hCfg = createRunnerHarness({ modelCatalog, config: { model: 'openai/gpt-4o-mini' } })
    hCfg.convs.set(10, makeConv(10, { model: 'acp/fake/m1' }))
    assert.equal((await hCfg.runner.ask(10, { question: 'Check', wait: false })).status, 'working')
  })
})
