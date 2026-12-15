/**
 * Core closed-loop tests for the composerCompleter frontend (pure model,
 * real mounted Composer interactions, CSS cascade, and shared Popover primitives).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ActionManifest, ArtifactMetadata, ConversationSummary, PluginSummary, PluginUiContribution } from '@helmx/protocol'
import { conversationsApi } from '../src/lib/api.js'
import { groupUiContributions } from '../src/lib/types.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { CommandPopover } from '../src/conversation/CommandPopover.js'
import { CompletionPopover } from '../src/conversation/CompletionPopover.js'
import type { CompletionSourceSnapshot } from '../src/conversation/use-composer-completion.js'
import {
  COMPLETION_VISIBLE_LIMIT,
  buildCompletionActionCall,
  completersForTrigger,
  detectCompletionToken,
  extractCompletionItems,
  filterByQuery,
  mergeCompletionItems,
  parseCompletionActionResult,
  replaceTriggerToken,
  verifyCompletionActionManifest,
} from '../src/conversation/composer-completion-model.js'
import {
  appendComposerText,
  findVisibleComposerEditor,
  readComposerText,
  setComposerSelection,
  typeComposerText,
  waitForComposerEditor,
} from './helpers/composer-editor-harness.js'
import {
  actClick,
  actKey,
  ensureHappyDom,
  flushAct,
  flushMacrotask,
  mountDomRoot,
  withMountedRoot,
} from './helpers/dom-harness.js'
import { makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { readHostStyles } from './helpers/host-styles.js'

ensureHappyDom()
const { Composer } = await import('../src/conversation/Composer.js')
const e = React.createElement
const enT = createWebTranslator('en')

// ---------------------------------------------------------------------------
// Pure model
// ---------------------------------------------------------------------------

test('detectCompletionToken: Chinese/path-slash queries; emails/URLs/times never mis-trigger', () => {
  assert.deepEqual(detectCompletionToken('@'), { trigger: '@', query: '', tokenStart: 0 })
  assert.deepEqual(detectCompletionToken('看 @中文文档'), { trigger: '@', query: '中文文档', tokenStart: 2 })
  assert.deepEqual(detectCompletionToken('@docs/子目录/文件'), { trigger: '@', query: 'docs/子目录/文件', tokenStart: 0 })
  assert.deepEqual(detectCompletionToken('#标签'), { trigger: '#', query: '标签', tokenStart: 0 })
  assert.deepEqual(detectCompletionToken(':命令'), { trigger: ':', query: '命令', tokenStart: 0 })
  for (const s of [
    'user@example.com',
    'a.com/@mention',
    '12:30',
    'a:b',
    'a/b',
  ]) assert.equal(detectCompletionToken(s), null)
  assert.deepEqual(detectCompletionToken('/arc'), { trigger: '/', query: 'arc', tokenStart: 0 })
})

test('replaceTriggerToken: replaces only the pre-caret trigger token, keeping surrounding text', () => {
  assert.deepEqual(replaceTriggerToken('前缀 @旧 中缀 后缀', 5, '@新引用 '), { next: '前缀 @新引用  中缀 后缀', nextCaret: 8 })
  assert.deepEqual(replaceTriggerToken('#tag', 4, '#new-tag '), { next: '#new-tag ', nextCaret: 9 })
  assert.deepEqual(replaceTriggerToken('看 @中文 呀', 5, '@文档 '), { next: '看 @文档  呀', nextCaret: 6 })
})

test('completersForTrigger: trigger + scope filtering with stable priority desc', () => {
  const mk = (pluginId: string, spec: Record<string, unknown>): PluginUiContribution => ({
    pluginId,
    surface: 'composer.completer',
    spec: { id: `c-${pluginId}`, label: `源 ${pluginId}`, trigger: '@', source: { kind: 'doc', name: 'd', itemsField: 'items' }, ...spec },
  })
  const c = makeConversation(1, { profileId: 'coder', tags: ['worker'], cwd: '/w', model: 'p/m', thinkingLevel: 'off' })
  const grouped = groupUiContributions([
    mk('p1', {}),
    mk('p2', { trigger: '#', priority: 5 }),
    mk('p3', { priority: 10 }),
    mk('p4', { scope: { tags: ['other'] } }),
    mk('p5', { priority: 10 }),
  ])
  assert.deepEqual(completersForTrigger(grouped.composerCompleters, '@', c).map((x) => x.pluginId), ['p3', 'p5', 'p1'])
  assert.deepEqual(completersForTrigger(grouped.composerCompleters, '#', c).map((x) => x.pluginId), ['p2'])
  assert.deepEqual(completersForTrigger(grouped.composerCompleters, ':', c), [])

  const standbyGrouped = groupUiContributions([mk('p-coder', { scope: { profileIds: ['coder'] } }), mk('p-any', {})])
  assert.deepEqual(
    completersForTrigger(
      standbyGrouped.composerCompleters,
      '@',
      undefined,
      { profileId: 'coder', tags: [], ownedBy: 'human' },
    ).map((x) => x.pluginId),
    ['p-coder', 'p-any'],
  )
  assert.deepEqual(
    completersForTrigger(
      standbyGrouped.composerCompleters,
      '@',
      undefined,
      { profileId: 'assistant', tags: [], ownedBy: 'human' },
    ).map((x) => x.pluginId),
    ['p-any'],
  )
})

test('extract/parse: per-item boundary validation; invalid items dropped with diagnostics', () => {
  const good = { id: 'a', label: 'A', insertText: 'x' }
  const doc = extractCompletionItems(
    { items: [good, { id: '', label: 'B', insertText: 'y' }, null, { id: 'c', label: 'C', insertText: 'z', hint: 1 }] },
    'items',
    enT,
  )
  assert.deepEqual(doc.items?.map((i) => i.id), ['a'])
  assert.match(doc.error!, /3 invalid candidates dropped/)
  assert.ok(extractCompletionItems({ nope: [] }, 'items', enT).error !== undefined)
  assert.equal(extractCompletionItems(undefined, 'items', enT).items, null)
  const action = parseCompletionActionResult({ items: [good, 'bad'] }, enT)
  assert.equal(action.items?.length, 1)
  assert.match(action.error!, /1 invalid candidates dropped/)
  assert.match(parseCompletionActionResult({ nope: 1 }, enT).error!, /missing the items array/)
})

test('verifyCompletionActionManifest: requires a real manifest with idempotent:true', () => {
  const actions: ActionManifest[] = [
    { pluginId: 'p1', id: 'search', description: '', inputSchema: {}, outputSchema: {}, idempotent: true },
    { pluginId: 'p1', id: 'mutate', description: '', inputSchema: {}, outputSchema: {} },
  ]
  assert.equal(verifyCompletionActionManifest(actions, 'p1', 'search', enT), null)
  assert.match(verifyCompletionActionManifest(actions, 'p1', 'mutate', enT)!, /idempotent/)
  assert.match(verifyCompletionActionManifest(actions, 'p1', 'ghost', enT)!, /not registered/)
})

test('buildCompletionActionCall: a real conversation passes conversationId; draft state decides profileId by schema or rejects explicitly', () => {
  const mkAction = (pluginId: string, id: string, inputSchema: Record<string, unknown>): ActionManifest => ({
    pluginId, id, description: '', idempotent: true, inputSchema, outputSchema: {},
  })
  const profileAware = mkAction('builtin:mentions', 'list_mentionable', {
    type: 'object',
    properties: { query: { type: 'string' }, conversationId: { type: 'number' }, profileId: { type: 'string' } },
    additionalProperties: false,
  })
  const queryOnly = mkAction(
    'p1',
    'search',
    { type: 'object', properties: { query: { type: 'string' } }, additionalProperties: false },
  )
  const convRequired = mkAction('p2', 'session_search', {
    type: 'object',
    properties: { query: { type: 'string' }, conversationId: { type: 'number' } },
    required: ['conversationId'],
  })

  assert.deepEqual(
    buildCompletionActionCall(profileAware, 'co', { conversationId: 7, profileId: 'assistant' }, enT),
    { input: { query: 'co', conversationId: 7 }, conversationId: 7 },
  )
  assert.deepEqual(
    buildCompletionActionCall(profileAware, 'co', { profileId: 'assistant' }, enT),
    { input: { query: 'co', profileId: 'assistant' } },
  )
  assert.deepEqual(
    buildCompletionActionCall(queryOnly, 'hi', { profileId: 'assistant' }, enT),
    { input: { query: 'hi' } },
  )
  const rejected = buildCompletionActionCall(convRequired, 'hi', { profileId: 'assistant' }, enT)
  assert.equal(rejected.input, null)
  assert.match(rejected.error!, /requires an existing conversation/)
})

test('merge/filter: plugin+source namespace dedupe, cap truncation, whitespace AND filtering', () => {
  const item = (id: string, label: string) => ({ id, label, insertText: id })
  const merged = mergeCompletionItems([
    { pluginId: 'host', items: [item('a', '产物 A'), item('a', '产物 A 重复')] },
    { pluginId: 'p1', items: [item('a', '插件同 id 不去重')] },
  ])
  assert.equal(merged.items.length, 2)
  assert.equal(merged.items.filter((m) => m.key === 'host\u0000a').length, 1)
  const big = mergeCompletionItems([{ pluginId: 'p', items: Array.from({ length: 130 }, (_, i) =>
    item(`i${i}`, `候选 ${i}`)) }])
  assert.deepEqual([big.items.length, big.truncated, big.total], [100, true, 130])
  assert.deepEqual(filterByQuery([item('a', '部署 到 生产'), item('b', '部署')], '部署 生产').map((f) => f.id), ['a'])
})

// ---------------------------------------------------------------------------
// Interaction: real mounted Composer
// ---------------------------------------------------------------------------

const conv = (id: number, tags: string[] = []): ConversationSummary =>
  makeConversation(id, { title: `会话 ${id}`, profileId: 'coder', tags, cwd: '/w', model: 'p/m', thinkingLevel: 'off', createdAt: 0, updatedAt: 0 })

type PrefillArg = {
  text: string
  tick: number
  onlyIfEmpty?: boolean
  entryId?: number
  references?: Array<{ provider: string; id: string; label: string; hint?: string; icon?: string; target?: string }>
} | null

interface LocalMountOptions {
  plugins?: PluginSummary[]
  ui?: PluginUiContribution[]
  actions?: ActionManifest[]
  artifacts?: ArtifactMetadata[]
  docs?: Record<string, unknown>
  invokePluginAction?: (pluginId: string, actionId: string, input: unknown, conversationId?: number) => Promise<unknown>
}

const artFixture = (id: string, name: string, mimeType: string, size: number): ArtifactMetadata => ({
  id, conversationId: 0, kind: 'upload', name, path: `artifacts/0/${name}`, mimeType, size, createdAt: 1,
})

const docCompleter = (
  pluginId: string,
  trigger: string,
  docName: string,
  extra: Record<string,
  unknown> = {},
): PluginUiContribution => ({
  pluginId,
  surface: 'composer.completer',
  spec: { id: 'doc-c', label: `文档源 ${pluginId}`, trigger, source: { kind: 'doc', name: docName, itemsField: 'items' }, ...extra },
})

const actionCompleter = (
  pluginId: string,
  trigger: string,
  actionId: string,
  extra: Record<string,
  unknown> = {},
): PluginUiContribution => ({
  pluginId,
  surface: 'composer.completer',
  spec: { id: 'act-c', label: `动作源 ${pluginId}`, trigger, source: { kind: 'action', actionId }, ...extra },
})

const manifest = (pluginId: string, id: string, idempotent = true): ActionManifest => ({
  pluginId, id, description: '', inputSchema: {}, outputSchema: {}, idempotent,
})

async function withComposerApp(
  conversation: ConversationSummary,
  opts: LocalMountOptions,
  fn: (app: {
    store: ReturnType<typeof makeTestStore>
    readonly notices: ReturnType<ReturnType<typeof makeTestStore>['getNotices']>
    actionCalls: Array<{ pluginId: string; actionId: string; input: unknown; conversationId?: number }>
    host: HTMLElement
    type: (text: string) => Promise<void>
    key: (k: string, init?: KeyboardEventInit) => Promise<KeyboardEvent>
    ta: () => HTMLTextAreaElement
    completionPopover: () => HTMLElement | null
    completionItems: () => HTMLElement[]
    rerenderPrefill: (p: PrefillArg) => Promise<void>
  }) => Promise<void>,
): Promise<void> {
  const actionCalls: Array<{ pluginId: string; actionId: string; input: unknown; conversationId?: number }> = []
  const store = makeTestStore({
    conversations: [conversation],
    conversationArtifacts: { [conversation.id]: opts.artifacts ?? [] },
    plugins: opts.plugins ?? [],
    uiContributions: opts.ui ?? [],
    pluginDocs: opts.docs ?? {},
    actions: opts.actions ?? [],
    primaryTarget: { kind: 'conversation', conversationId: conversation.id },
  })
  ;(
    store.actions as unknown as {
      invokePluginAction: NonNullable<LocalMountOptions['invokePluginAction']>
    }
  ).invokePluginAction =
    opts.invokePluginAction ??
    (async (pluginId, actionId, input, conversationId) => {
      actionCalls.push({ pluginId, actionId, input, conversationId })
      return { items: [] }
    })

  const renderEl = (p: PrefillArg) => e(HostStoreProviders, { value: store }, e(Composer, { conversation, prefill: p }))
  const mounted = await mountDomRoot(renderEl(null))
  try {
    await waitForComposerEditor(mounted.host)
    const ta = () => {
      const el = findVisibleComposerEditor(mounted.host)
      if (el === null) throw new Error('the composer editor must exist')
      return el
    }
    await fn({
      store,
      get notices() {
        return store.getNotices()
      },
      actionCalls,
      host: mounted.host,
      type: async (text) => {
        await typeComposerText(ta(), text)
        await flushAct(1)
      },
      key: (k, init) => actKey(ta(), k, init),
      ta,
      completionPopover: () => mounted.host.querySelector('.composer-completion-popover'),
      completionItems: () =>
        [...mounted.host.querySelectorAll<HTMLElement>('.composer-completion-popover [role="option"]')],
      rerenderPrefill: (p) => mounted.rerender(renderEl(p)),
    })
  } finally {
    mounted.unmount()
  }
}

test('interaction: @ shows only plugin doc-source candidates, never host artifacts; picking keeps text and caret', async () => {
  await withComposerApp(
    conv(1),
    {
      ui: [docCompleter('p1', '@', 'catalog')],
      docs: { 'p1/catalog': { items: [{ id: 'memory', label: '@记忆库', insertText: '@记忆库 ' }] } },
      artifacts: [artFixture('art-1', '报告.pdf', 'application/pdf', 1024)],
    },
    async (app) => {
      await app.type('请看 @')
      assert.equal(app.completionItems().length, 1)
      assert.doesNotMatch(app.completionPopover()!.textContent!, /报告\.pdf/)
      assert.match(app.completionPopover()!.textContent!, /记忆库/)
      await app.key('Enter')
      await flushAct(1)
      assert.equal(readComposerText(app.ta()), '请看 @记忆库 ')
      await act(async () => { appendComposerText(app.ta(), '!') })
      assert.equal(readComposerText(app.ta()), '请看 @记忆库 !')
      assert.ok(app.completionPopover() === null)
    },
  )
})

test('interaction: Enter with the @ popover open only picks the profile and keeps it in the textarea — no message sent', async () => {
  const originalSubmit = conversationsApi.submitInput
  let submitCalls = 0
  conversationsApi.submitInput = (async () => {
    submitCalls++
    return { id: 1, text: '', role: 'user', createdAt: Date.now() } as never
  }) as never
  try {
    await withComposerApp(
      conv(1),
      {
        ui: [docCompleter('builtin:mentions', '@', 'profiles')],
        docs: { 'builtin:mentions/profiles': { items: [{
          id: 'coder',
          label: '@coder · 程序员',
          insertText: '@coder ',
        }] } },
      },
      async (app) => {
        await app.type('@')
        assert.equal(app.completionItems().length, 1)
        assert.match(app.completionPopover()!.textContent!, /coder/)

        const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
        let propagationStopped = false
        ev.stopPropagation = () => { propagationStopped = true }
        await act(async () => { app.ta().dispatchEvent(ev) })
        await flushAct(1)
        assert.equal(ev.defaultPrevented, true)
        assert.equal(propagationStopped, true)
        assert.equal(submitCalls, 0)
        assert.equal(readComposerText(app.ta()), '@coder ')
        await act(async () => { appendComposerText(app.ta(), '!') })
        assert.equal(readComposerText(app.ta()), '@coder !')
        assert.ok(app.completionPopover() === null)

        await app.type('@coder 帮我看下代码')
        assert.ok(app.completionPopover() === null)
        await app.key('Enter')
        await flushAct(1)
        assert.equal(submitCalls, 1)
      },
    )
  } finally {
    conversationsApi.submitInput = originalSubmit
  }
})

test('regression: with conversation artifacts but no registered @ sources, no popover opens and Enter is not swallowed', async () => {
  await withComposerApp(conv(10), { artifacts: [artFixture(
    'art-1',
    '报告.pdf',
    'application/pdf',
    1024,
  )] }, async (app) => {
    await app.type('@')
    assert.ok(app.completionPopover() === null && app.completionItems().length === 0)
    await app.type('@报告')
    assert.equal(app.completionItems().length, 0)
    assert.equal(readComposerText(app.ta()), '@报告')
    const ev = await app.key('Enter')
    assert.equal(ev.defaultPrevented, true)
    await flushMacrotask(30)
  })
})

test('interaction: # and : activate only registered sources; scope-missing sources never participate', async () => {
  await withComposerApp(
    conv(2, ['worker']),
    {
      ui: [
        docCompleter('p1', '#', 'tags', { scope: { tags: ['worker'] } }),
        docCompleter('p2', ':', 'cmds', { scope: { tags: ['other'] } }),
      ],
      docs: {
        'p1/tags': { items: [{ id: 'bug', label: '#缺陷', insertText: '#缺陷 ' }] },
        'p2/cmds': { items: [{ id: 'run', label: ':运行', insertText: ':运行 ' }] },
      },
    },
    async (app) => {
      await app.type('#')
      assert.match(app.completionPopover()!.textContent!, /缺陷/)
      await app.key('Escape')
      await app.type(':')
      assert.ok(app.completionPopover() === null)
    },
  )
})

test('interaction: action sources pass the real conversationId + manifest verification (unregistered/non-idempotent rejected and distinguishable)', async () => {
  const calls: Array<{ pluginId: string; actionId: string; input: unknown; conversationId?: number }> = []
  await withComposerApp(
    conv(3),
    {
      ui: [actionCompleter('p1', '@', 'search'), actionCompleter('p2', '#', 'mutate')],
      actions: [manifest('p1', 'search', true), manifest('p2', 'mutate', false)],
      invokePluginAction: async (pluginId, actionId, input, conversationId) => {
        calls.push({ pluginId, actionId, input, conversationId })
        assert.equal(conversationId, 3)
        assert.deepEqual(input, { query: '', conversationId: 3 })
        return { items: [{ id: 'hit', label: '@命中', insertText: '@命中 ' }] }
      },
    },
    async (app) => {
      await app.type('@')
      await flushMacrotask(220)
      assert.equal(calls.length, 1)
      assert.equal(calls[0]!.pluginId, 'p1')
      assert.match(app.completionPopover()!.textContent!, /命中/)
      await app.key('Escape')
      await app.type('#')
      assert.match(app.completionPopover()!.textContent!, /idempotent/)
      assert.equal(calls.length, 1)
    },
  )
})

test('interaction: request race — a late response after switching conversations never restores the popover', async () => {
  let release: ((v: unknown) => void) | undefined
  await withComposerApp(
    conv(4),
    {
      ui: [actionCompleter('p1', '@', 'search')],
      actions: [manifest('p1', 'search')],
      invokePluginAction: () => new Promise((resolve) => { release = resolve }),
    },
    async (app) => {
      await app.type('@')
      await flushMacrotask(200)
      assert.ok(app.completionPopover() !== null)
      await app.key('Escape')
      release?.({ items: [{ id: 'late', label: '@晚到', insertText: '@晚到 ' }] })
      await flushMacrotask(30)
      assert.ok(app.completionPopover() === null)
      assert.equal(readComposerText(app.ta()), '@')
    },
  )
})

test('interaction: with >50 candidates keyboard cycling stays within the visible set; the truncation hint shows', async () => {
  const items = Array.from({ length: 60 }, (_, i) => ({ id: `i${i}`, label: `@候选${i}`, insertText: `@候选${i} ` }))
  await withComposerApp(conv(5), {
    ui: [docCompleter('p1', '@', 'big')],
    docs: { 'p1/big': { items } },
  }, async (app) => {
    await app.type('@')
    assert.equal(app.completionItems().length, COMPLETION_VISIBLE_LIMIT)
    assert.match(app.completionPopover()!.textContent!, /showing the first 50/)
    for (let i = 0; i < COMPLETION_VISIBLE_LIMIT + 1; i++) await app.key('ArrowDown')
    await app.key('Enter')
    await flushAct(1)
    assert.equal(readComposerText(app.ta()), '@候选1 ')
  })
})

test('interaction: multi-source @ opens instant category directory (zero action calls), locks to single source, and unlocks on empty-query Backspace', async () => {
  const calls: Array<{ pluginId: string; actionId: string; query: string }> = []
  await withComposerApp(
    conv(11),
    {
      ui: [
        actionCompleter('p-roles', '@', 'list_roles', {
          id: 'roles',
          label: { en: 'Role Mentions', 'zh-CN': '点名角色' },
          icon: 'bot',
          priority: 100,
        }),
        actionCompleter('p-notes', '@', 'list_notes', {
          id: 'notes',
          label: { en: 'Notes', 'zh-CN': '笔记库' },
          icon: 'book-open',
          priority: 80,
        }),
        actionCompleter('p-files', '@', 'list_files', {
          id: 'files',
          label: { en: 'Workspace Files', 'zh-CN': '工作区文件' },
          icon: 'file-code',
          priority: 60,
        }),
      ],
      actions: [
        manifest('p-roles', 'list_roles'),
        manifest('p-notes', 'list_notes'),
        manifest('p-files', 'list_files'),
      ],
      invokePluginAction: async (pluginId, actionId, input) => {
        const query = String((input as { query?: string }).query ?? '')
        calls.push({ pluginId, actionId, query })
        if (pluginId === 'p-files') {
          return {
            items: Array.from({ length: 20 }, (_, i) => ({
              id: `file-${i}`,
              label: `file-${i}.ts`,
              insertText: `@file-${i}.ts `,
              icon: 'file-code',
            })),
          }
        }
        return {
          items: [{ id: `${pluginId}-0`, label: `${pluginId}-0`, insertText: `@${pluginId}-0 ` }],
        }
      },
    },
    async (app) => {
      // 1. Empty '@' with 3 sources renders the category directory immediately with ZERO backend action calls
      await app.type('@')
      await flushMacrotask(220)
      assert.equal(calls.length, 0)
      const catOptions = app.completionItems()
      assert.deepEqual(
        catOptions.map((el) => el.getAttribute('data-completion-category')),
        ['p-roles/roles', 'p-notes/notes', 'p-files/files'],
      )
      assert.ok(catOptions[0]!.querySelector('svg') !== null)

      // 2. Navigate down to Workspace Files and press Enter -> locks into that single source only
      await app.key('ArrowDown')
      await app.key('ArrowDown')
      await app.key('Enter')
      await flushMacrotask(220)
      assert.deepEqual(calls, [{ pluginId: 'p-files', actionId: 'list_files', query: '' }])
      assert.match(app.completionPopover()!.querySelector('.composer-completion-locked-title')?.textContent ?? '', /Workspace Files/)
      assert.equal(app.completionItems().length, 20)

      // 3. Backspace at empty '@' inside locked category returns to the category directory without deleting '@'
      const backEv = await app.key('Backspace')
      assert.equal(backEv.defaultPrevented, true)
      await flushAct(1)
      assert.equal(readComposerText(app.ta()), '@')
      assert.deepEqual(
        app.completionItems().map((el) => el.getAttribute('data-completion-category')),
        ['p-roles/roles', 'p-notes/notes', 'p-files/files'],
      )

      // 4. Backspace again at category directory is NOT intercepted (lets textarea delete '@')
      const deleteAtEv = await app.key('Backspace')
      assert.equal(deleteAtEv.defaultPrevented, false)

      // 5. Enter locked category, type query, pick item -> inserts text cleanly
      await app.key('ArrowDown')
      await app.key('ArrowDown')
      await app.key('Enter')
      await flushMacrotask(220)
      await app.type('@file')
      await flushMacrotask(220)
      // Non-empty query Backspace is NOT intercepted (normal text editing)
      assert.equal((await app.key('Backspace')).defaultPrevented, false)
      await app.key('Enter')
      await flushAct(1)
      assert.equal(readComposerText(app.ta()), '@file-0.ts ')
    },
  )
})

test('interaction: cross-group @ search caps noisy groups at 3, supports inline "View all (N)" drill-down and category-name jump', async () => {
  const makeItems = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: `${prefix}-${i}`,
      label: `common-${prefix}-${i}`,
      insertText: `@common-${prefix}-${i} `,
      icon: 'file-code',
    }))
  await withComposerApp(
    conv(13),
    {
      ui: [
        docCompleter('p-notes', '@', 'notes', {
          id: 'notes',
          label: { en: 'Notes', 'zh-CN': '笔记库' },
          icon: 'book-open',
          priority: 80,
        }),
        docCompleter('p-files', '@', 'files', {
          id: 'files',
          label: { en: 'Workspace Files', 'zh-CN': '工作区文件' },
          icon: 'file-code',
          priority: 60,
        }),
        docCompleter('p-convs', '@', 'convs', {
          id: 'convs',
          label: { en: 'Conversations', 'zh-CN': '引用会话' },
          icon: 'message-square',
          priority: 40,
        }),
      ],
      docs: {
        'p-notes/notes': { items: makeItems('note', 18) },
        'p-files/files': { items: makeItems('file', 12) },
        'p-convs/convs': { items: makeItems('conv', 2) },
      },
    },
    async (app) => {
      // 1. Typing '@common' shows all 3 groups (3 + 3 + 2 = 8 items); lower-priority groups are never drowned out
      await app.type('@common')
      assert.deepEqual(
        [...app.completionPopover()!.querySelectorAll('.composer-completion-group-title')]
          .map((el) => el.textContent?.trim()),
        ['Notes', 'Workspace Files', 'Conversations'],
      )
      assert.equal(app.completionItems().length, 8)
      const moreButtons = [...app.completionPopover()!.querySelectorAll<HTMLButtonElement>('.composer-completion-group-more')]
      assert.deepEqual(
        moreButtons.map((btn) => btn.textContent?.trim()),
        ['View all (18)', 'View all (12)'],
      )

      // 2. Click "View all (18)" -> locks into Notes while preserving '@common', showing all 18 matches
      await actClick(moreButtons[0]!)
      await flushAct(1)
      assert.equal(readComposerText(app.ta()), '@common')
      assert.equal(app.completionItems().length, 18)
      assert.match(app.completionPopover()!.querySelector('.composer-completion-locked-title')?.textContent ?? '', /Notes/)

      // 3. Click Back to All -> unlocks back to cross-group results
      await actClick(app.completionPopover()!.querySelector<HTMLButtonElement>('.composer-completion-back'))
      await flushAct(1)
      assert.equal(app.completionItems().length, 8)

      // 4. Typing a category name ('@文件') surfaces category jump at top; Enter locks & resets token to '@'
      await app.type('请看 @文件')
      const jumpOpt = app.completionItems()[0]!
      assert.equal(jumpOpt.getAttribute('data-completion-category'), 'p-files/files')
      await app.key('Enter')
      await flushAct(1)
      assert.equal(readComposerText(app.ta()), '请看 @')
      assert.match(app.completionPopover()!.querySelector('.composer-completion-locked-title')?.textContent ?? '', /Workspace Files/)
      assert.equal(app.completionItems().length, 12)
    },
  )
})

test('interaction: picking @ reference stages deduped capsules, previews on click, sends empty-body references, restores on error, and restores via prefill', async () => {
  const wsRef = {
    provider: 'core:workspace',
    id: 'src/app.ts#L10-L20',
    label: 'app.ts',
    hint: 'src/app.ts',
    icon: 'file-code',
  }
  const pluginRef = {
    provider: 'plugin:docs',
    id: 'guides/intro.md',
    label: 'Intro Guide',
    hint: 'Docs · guides/intro.md',
    icon: 'book-open',
    target: 'screen:plugin:docs/view?path=guides%2Fintro.md',
  }
  const origSubmit = conversationsApi.submitInput
  const submittedBodies: Array<{ text: string; references?: unknown[] }> = []
  let failNextSubmit = false
  conversationsApi.submitInput = (async (_id: number, body: { text: string; references?: unknown[] }) => {
    submittedBodies.push(body)
    if (failNextSubmit) {
      failNextSubmit = false
      throw new Error('network_boom')
    }
    return { submissionId: 'sub-1' } as never
  }) as never

  try {
    await withComposerApp(
      conv(12),
      {
        plugins: [makePlugin({ id: 'plugin:docs' })],
        ui: [
          docCompleter('p-refs', '@', 'refs', { id: 'refs', label: 'References', priority: 90 }),
          {
            pluginId: 'plugin:docs',
            surface: 'screen',
            spec: { id: 'view', label: 'Docs', client: { module: 'index.tsx', export: 'View' } },
          },
        ],
        docs: {
          'p-refs/refs': {
            items: [
              { id: 'app', label: 'app.ts', insertText: '', hint: 'src/app.ts', icon: 'file-code', reference: wsRef },
              {
                id: 'intro',
                label: 'Intro Guide',
                insertText: '',
                hint: 'Docs · guides/intro.md',
                icon: 'book-open',
                reference: pluginRef,
              },
            ],
          },
        },
      },
      async (app) => {
        const previewCalls: Array<Record<string, unknown>> = []
        const openTargetCalls: Array<{ target: unknown; opts: unknown }> = []
        ;(app.store.actions as unknown as { openFilePreview: (req: Record<string, unknown>) => void }).openFilePreview =
          (req) => { previewCalls.push(req) }
        ;(app.store.actions as unknown as { openTarget: (target: unknown, opts?: unknown) => void }).openTarget =
          (target, opts) => { openTargetCalls.push({ target, opts }) }

        await app.type('检查 @app')
        await app.key('Enter')
        await flushAct(1)
        assert.equal(readComposerText(app.ta()), '检查 ')
        let chips = [...app.host.querySelectorAll('.composer-attachments .composer-file-ref-chip')]
        assert.equal(chips.length, 1)
        assert.equal(chips[0]?.querySelector('.composer-file-ref-label')?.textContent, 'app.ts')
        assert.equal(chips[0]?.getAttribute('title'), 'app.ts — src/app.ts')

        await app.type('检查 @app')
        await app.key('Enter')
        await flushAct(1)
        assert.equal(app.host.querySelectorAll('.composer-file-ref-chip').length, 1)

        await app.type('@intro')
        await app.key('Enter')
        await flushAct(1)
        assert.equal(readComposerText(app.ta()), '')
        chips = [...app.host.querySelectorAll('.composer-attachments .composer-file-ref-chip')]
        assert.equal(chips.length, 2)

        await actClick(chips[0]!.querySelector<HTMLButtonElement>('button.composer-file-ref-preview'))
        assert.deepEqual(previewCalls[0], { conversationId: 12, path: 'src/app.ts', startLine: 10, endLine: 20 })
        await actClick(chips[1]!.querySelector<HTMLButtonElement>('button.composer-file-ref-preview'))
        assert.deepEqual(
          openTargetCalls[0],
          { target: 'screen:plugin:docs/view?path=guides%2Fintro.md', opts: { split: true } },
        )

        failNextSubmit = true
        const sendBtn = app.host.querySelector<HTMLButtonElement>('button.btn-send')!
        assert.equal(sendBtn.disabled, false)
        await actClick(sendBtn)
        await flushAct(1)
        assert.equal(submittedBodies.length, 1)
        assert.equal(submittedBodies[0]?.text, '')
        assert.deepEqual(submittedBodies[0]?.references, [wsRef, pluginRef])
        assert.equal(app.host.querySelectorAll('.composer-file-ref-chip').length, 2)

        await actClick(sendBtn)
        await flushAct(1)
        assert.equal(submittedBodies.length, 2)
        assert.equal(app.host.querySelectorAll('.composer-file-ref-chip').length, 0)

        await app.rerenderPrefill({ text: '编辑正文', entryId: 55, references: [wsRef], tick: 1 })
        assert.equal(readComposerText(app.ta()), '编辑正文')
        const restoredChips = [...app.host.querySelectorAll('.composer-attachments .composer-file-ref-chip')]
        assert.equal(restoredChips.length, 1)
        assert.equal(restoredChips[0]?.querySelector('.composer-file-ref-label')?.textContent, 'app.ts')

        await actClick(app.host.querySelector<HTMLButtonElement>('.composer-edit-cancel'))
        assert.equal(app.host.querySelectorAll('.composer-file-ref-chip').length, 0)

        const origWithdraw = conversationsApi.withdraw
        const origGetLive = app.store.getConversationLive
        conversationsApi.withdraw = (async () => ({ status: 'withdrawn' as const })) as typeof conversationsApi.withdraw
        app.store.getConversationLive = ((id: number) =>
          id === 12
            ? {
              queuedInputs: [{
                id: 'q-1',
                submissionId: 'sub-q1',
                text: '排队消息',
                origin: 'human' as const,
                mode: 'followUp' as const,
                createdAt: 2000,
                references: [pluginRef],
              }],
              tools: [],
            }
            : origGetLive(id)) as typeof app.store.getConversationLive
        try {
          await app.key('ArrowUp')
          await flushAct(1)
          assert.equal(readComposerText(app.ta()), '排队消息')
          const queuedChips = [...app.host.querySelectorAll('.composer-attachments .composer-file-ref-chip')]
          assert.equal(queuedChips.length, 1)
          assert.equal(queuedChips[0]?.querySelector('.composer-file-ref-label')?.textContent, 'Intro Guide')
        } finally {
          conversationsApi.withdraw = origWithdraw
          app.store.getConversationLive = origGetLive
        }
      },
    )
  } finally {
    conversationsApi.submitInput = origSubmit
  }
})

test('interaction: Enter during IME composing picks no candidate and submits no draft', async () => {
  await withComposerApp(
    conv(6),
    {
      ui: [docCompleter('p1', '@', 'd')],
      docs: { 'p1/d': { items: [{ id: 'x', label: '@中文', insertText: '@中文 ' }] } },
    },
    async (app) => {
      await app.type('@')
      await act(async () => {
        app.ta().dispatchEvent(new Event('compositionstart', { bubbles: true }))
        app.ta().dispatchEvent(new KeyboardEvent(
          'keydown',
          { key: 'Enter', isComposing: true, bubbles: true, cancelable: true },
        ))
        app.ta().dispatchEvent(new Event('compositionend', { bubbles: true }))
      })
      assert.equal(readComposerText(app.ta()), '@')
      assert.notEqual(app.completionPopover(), null)
    },
  )
})

test('interaction: mid-caret trigger — replaces the pre-caret token; post-caret text never moves', async () => {
  await withComposerApp(
    conv(7),
    {
      ui: [docCompleter('p1', '#', 'd')],
      docs: { 'p1/d': { items: [{ id: 'x', label: '#词语', insertText: '#词语 ' }] } },
    },
    async (app) => {
      await app.type('#旧 后面的')
      await act(async () => {
        setComposerSelection(app.ta(), 1, 2)
        appendComposerText(app.ta(), '词')
      })
      await flushAct(1)
      assert.equal(readComposerText(app.ta()), '#词 后面的')
      assert.ok(app.completionPopover() !== null)
      await app.key('Enter')
      await flushAct(1)
      assert.equal(readComposerText(app.ta()), '#词语  后面的')
    },
  )
})

test('interaction: prefill.onlyIfEmpty refuses with a warning on a non-empty draft; prefills normally when idle', async () => {
  await withComposerApp(conv(8), {}, async (app) => {
    await app.type('正在编辑的草稿')
    await app.rerenderPrefill({ text: '引导词', tick: 1, onlyIfEmpty: true })
    assert.equal(readComposerText(app.ta()), '正在编辑的草稿')
    assert.ok(app.notices.some((n) => String(n.title).includes('Handle the current draft before picking a starter')))
    await app.type('')
    await app.rerenderPrefill({ text: '引导词', tick: 2, onlyIfEmpty: true })
    assert.equal(readComposerText(app.ta()), '引导词')
    await app.rerenderPrefill({ text: 'Edit and resend', tick: 3 })
    assert.equal(readComposerText(app.ta()), 'Edit and resend')
  })
})

test('regression: the three-source slash command & skill popover is unaffected', async () => {
  await withComposerApp(conv(9), {}, async (app) => {
    await app.type('/')
    const slash = app.host.querySelector('.composer-popover')!
    assert.match(slash.textContent!, /\/new/)
    assert.match(slash.textContent!, /\/compact/)
    await app.key('Escape')
    assert.ok(app.host.querySelector('.composer-popover') === null)
  })
})

test('CSS 回归：Radix Popper wrapper 是 0×0 的 fixed 盒，命令/补全浮层不得沿用基类的绝对定位与百分比宽度（否则塌缩成 10px 细条）', () => {
  const style = Object.assign(document.createElement('style'), { textContent: readHostStyles() })
  document.head.appendChild(style)
  const wrapper = document.createElement('div')
  wrapper.setAttribute('data-radix-popper-content-wrapper', '')
  const mkDiv = (className: string) => Object.assign(document.createElement('div'), { className })
  const completion = mkDiv('helmx-popover-content composer-popover composer-completion-popover')
  const model = mkDiv('helmx-popover-content composer-popover composer-model-popover')
  const standby = mkDiv('helmx-popover-content composer-popover agent-standby-profile-popover')
  const baseOnly = mkDiv('helmx-popover-content composer-popover')
  wrapper.append(completion, model, standby, baseOnly)
  document.body.appendChild(wrapper)
  const expectedMaxWidth = document.createElement('div')
  expectedMaxWidth.style.maxWidth = 'calc(100vw - 16px)'
  document.body.appendChild(expectedMaxWidth)
  const dropdown = mkDiv('helmx-dropdown-content')
  document.body.appendChild(dropdown)
  try {
    const completionStyle = getComputedStyle(completion)
    assert.equal(completionStyle.position, 'static')
    assert.equal(completionStyle.maxWidth, getComputedStyle(expectedMaxWidth).maxWidth)
    assert.notEqual(completionStyle.maxWidth, getComputedStyle(baseOnly).maxWidth)
    assert.equal(getComputedStyle(model).position, 'static')
    assert.equal(getComputedStyle(standby).position, 'static')
    assert.equal(getComputedStyle(dropdown).overflowY, 'auto')
  } finally {
    wrapper.remove()
    expectedMaxWidth.remove()
    dropdown.remove()
    style.remove()
  }
})

test('CommandPopover renders >12 items (25) with keyboard nav past index 12 and caps at 100 with tooManyTitle', async () => {
  const anchor = document.createElement('div')
  document.body.appendChild(anchor)
  const anchorRef = { current: anchor }
  const picked: string[] = []
  let closed = 0
  const makeSlashItems = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `item-${i}`, label: `/cmd-${i}`, apply: `/cmd-${i}` }))
  const cmdEl = (count: number) =>
    e(
      HostStoreProviders,
      { value: makeTestStore({ locale: 'en' }) },
      e(
        CommandPopover,
        {
          query: '',
          slashItems: makeSlashItems(count),
          onPick: (a) => picked.push(a),
          onClose: () => { closed += 1 },
          anchorRef,
        },
      ),
    )

  try {
    await withMountedRoot(cmdEl(25), async ({ rerender }) => {
      assert.equal(document.body.querySelectorAll('.composer-completion-popover [role="option"]').length, 25)
      assert.ok(document.body.querySelector('.composer-completion-popover [role="status"]') === null)
      for (let i = 0; i < 15; i++) await actKey(window, 'ArrowDown')
      assert.equal(
        document.body.querySelectorAll(
          '.composer-completion-popover [role="option"]'
        )[15]?.getAttribute('aria-selected'),
        'true',
      )
      await actKey(window, 'Enter')
      assert.deepEqual(picked, ['/cmd-15'])

      await rerender(cmdEl(105))
      assert.equal(document.body.querySelectorAll('.composer-completion-popover [role="option"]').length, 100)
      assert.match(
        document.body.querySelector('.composer-completion-popover [role="status"]')?.textContent ?? '',
        /showing the first 100/,
      )
      assert.equal(closed, 0)
    })
  } finally {
    anchor.remove()
  }
})

test('P3-2：CommandPopover 在 anchorRef.current 为空时不渲染内容且不拦截捕获阶段键盘事件', async () => {
  const picked: string[] = []
  let closed = 0
  await withMountedRoot(
    e(
      HostStoreProviders,
      { value: makeTestStore() },
      e(
        CommandPopover,
        { query: '', onPick: (a) => picked.push(a), onClose: () => { closed += 1 }, anchorRef: { current: null } },
      ),
    ),
    async ({ host }) => {
      assert.equal(host.innerHTML, '')
      assert.ok(document.body.querySelector('.composer-popover') === null)
      let reached = false
      const observer = (ev: KeyboardEvent) => { if (ev.key === 'ArrowDown') reached = true }
      window.addEventListener('keydown', observer)
      try {
        assert.equal((await actKey(window, 'ArrowDown')).defaultPrevented, false)
        assert.equal(reached, true)
        assert.equal((await actKey(window, 'Enter')).defaultPrevented, false)
      } finally {
        window.removeEventListener('keydown', observer)
      }
      assert.deepEqual(picked, [])
      assert.equal(closed, 0)
    },
  )
})

test('CommandPopover / CompletionPopover render through the shared PopoverHeader + PopoverItem primitives and keep keyboard pick, Esc close and state feedback', async () => {
  const anchor = document.createElement('div')
  document.body.appendChild(anchor)
  const anchorRef = { current: anchor }
  const picked: string[] = []
  const completed: string[] = []
  let closed = 0
  const snapshotOf = (patch: Partial<CompletionSourceSnapshot>): CompletionSourceSnapshot => ({
    hasSources: true,
    sourceCount: 1,
    items: [{ key: 'p1:alpha', item: { id: 'alpha', label: '@alpha', insertText: '@alpha ', hint: 'memory' } }],
    groups: undefined,
    total: 1,
    truncated: false,
    loading: false,
    errors: [],
    ...patch,
  })
  const compEl = (snapshot: CompletionSourceSnapshot) =>
    e(
      HostStoreProviders,
      { value: makeTestStore({ locale: 'en' }) },
      e(
        CompletionPopover,
        {
          open: true,
          trigger: '@',
          snapshot,
          onPick: (i) => completed.push(i.item.insertText),
          onClose: () => { closed += 1 },
          anchorRef,
        },
      ),
    )

  try {
    await withMountedRoot(
      e(
        HostStoreProviders,
        { value: makeTestStore({ locale: 'en' }) },
        e(CommandPopover, {
          query: '',
          slashItems: [
            { id: '/alpha', label: '/alpha', hint: 'Run alpha', badge: 'plugin', apply: '/alpha' },
            { id: '/beta', label: '/beta', apply: '/beta' },
          ],
          onPick: (a) => picked.push(a),
          onClose: () => { closed += 1 },
          anchorRef,
        }),
      ),
      async ({ rerender }) => {
        const slashLayer = document.body.querySelector<HTMLElement>('.helmx-popover-content.composer-popover')!
        const slashHeader = slashLayer.firstElementChild as HTMLElement
        assert.ok(slashHeader.classList.contains('popover-header') &&
          slashHeader.querySelector('.popover-header-trailing .helmx-kbd') !== null)
        assert.equal(
          slashHeader.querySelector('.popover-header-trailing')?.textContent,
          enT('composer.kbd.navConfirmClose'),
        )
        const slashOptions = [...slashLayer.querySelectorAll<HTMLButtonElement>('[role="option"]')]
        assert.equal(slashOptions.length, 2)
        assert.ok(slashOptions.every((el) => el.tagName === 'BUTTON' && el.classList.contains('popover-item')))
        assert.equal(slashOptions[0]!.dataset.active, 'true')
        assert.ok(slashOptions[0]!.classList.contains('popover-item-active'))
        assert.ok(slashOptions[0]!.querySelector('.popover-item-leading .popover-item-badge') !== null)
        assert.equal(slashOptions[0]!.querySelector('.popover-item-meta')?.textContent, 'Run alpha')
        assert.ok(slashLayer.querySelector('button.popover-item > button') === null)
        await actKey(window, 'ArrowDown')
        assert.equal(slashOptions[1]!.dataset.active, 'true')
        assert.equal(slashOptions[0]!.dataset.active, undefined)
        await actKey(window, 'Enter')
        assert.deepEqual(picked, ['/beta'])
        await actKey(window, 'Escape')
        assert.equal(closed, 1)

        await rerender(e('div'))
        await rerender(compEl(snapshotOf({})))
        const atLayer = document.body.querySelector<HTMLElement>('.helmx-popover-content.composer-completion-popover')!
        const atHeader = atLayer.firstElementChild as HTMLElement
        assert.ok(atHeader.classList.contains('popover-header'))
        assert.equal(
          atHeader.querySelector('.popover-header-trailing .helmx-kbd')?.textContent,
          enT('composer.kbd.navConfirmClose'),
        )
        const atOptions = [...atLayer.querySelectorAll<HTMLButtonElement>('[role="option"]')]
        assert.ok(atOptions.length === 1 && atOptions[0]!.classList.contains('popover-item') &&
          atOptions[0]!.dataset.active === 'true')
        assert.ok(atOptions[0]!.querySelector('svg.popover-item-icon') !== null)
        assert.equal(atOptions[0]!.querySelector('.popover-item-meta')?.textContent, 'memory')
        await actKey(window, 'Enter')
        assert.deepEqual(completed, ['@alpha '])

        await rerender(compEl(snapshotOf({ loading: true, items: [], groups: [], total: 0 })))
        assert.match(
          document.body.querySelector('.composer-completion-popover .loading-state[role="status"]')?.textContent ?? '',
          /Querying candidates/,
        )
        await rerender(compEl(snapshotOf({ items: [], groups: [], total: 0 })))
        const emptyRow = document.body.querySelector<HTMLElement>('.composer-completion-popover [role="status"]')!
        assert.ok(emptyRow.querySelector('.empty-state .empty-state-title') !== null)
        assert.match(emptyRow.textContent ?? '', /No matching candidates/)
        await rerender(compEl(snapshotOf({
          items: [],
          groups: [],
          total: 0,
          errors: [{ source: 'p1', message: 'boom' }],
        })))
        assert.match(
          document.body.querySelector(
            '.composer-completion-popover [role="alert"].composer-completion-error'
          )?.textContent ?? '',
          /boom/,
        )
        await actKey(window, 'Escape')
        assert.equal(closed, 2)
      },
    )
  } finally {
    anchor.remove()
  }
})

test('CompletionPopover Tab confirmation, modifier-key pass-through (Alt+Arrow / Shift+Enter) on both popovers, and combobox ARIA on Composer textarea', async () => {
  await withComposerApp(
    conv(2),
    {
      ui: [docCompleter('p1', '@', 'catalog')],
      docs: { 'p1/catalog': { items: [
        { id: 'alpha', label: '@alpha', insertText: '@alpha ' },
        { id: 'beta', label: '@beta', insertText: '@beta ' },
      ] } },
    },
    async (app) => {
      const ta = app.ta()
      assert.equal(ta.getAttribute('role'), null)
      assert.equal(ta.getAttribute('aria-expanded'), null)

      await app.type('@')
      const listbox = app.completionPopover()!.querySelector<HTMLElement>('[role="listbox"]')!
      const options = app.completionItems()
      assert.ok(listbox.id !== '' && options.length === 2)
      assert.deepEqual(
        [
          ta.getAttribute('role'),
          ta.getAttribute('aria-expanded'),
          ta.getAttribute('aria-controls'),
          ta.getAttribute('aria-activedescendant'),
        ],
        ['combobox', 'true', listbox.id, options[0]!.id],
      )

      for (const [k, init] of [
        ['ArrowDown', { altKey: true }],
        ['ArrowUp', { altKey: true }],
        ['Enter', { shiftKey: true }],
        ['Tab', { shiftKey: true }],
      ] as const) {
        assert.equal((await app.key(k, init)).defaultPrevented, false)
      }
      assert.equal(ta.getAttribute('aria-activedescendant'), options[0]!.id)

      await app.key('ArrowDown')
      assert.equal(ta.getAttribute('aria-activedescendant'), options[1]!.id)
      await app.key('Tab')
      await flushAct(1)
      assert.equal(readComposerText(ta), '@beta ')
      assert.equal(ta.getAttribute('role'), null)
      assert.equal(ta.getAttribute('aria-activedescendant'), null)

      await app.type('/')
      const slashListbox = document.body.querySelector<HTMLElement>('.composer-completion-popover [role="listbox"]')!
      const slashOptions =
        [...document.body.querySelectorAll<HTMLElement>('.composer-completion-popover [role="option"]')]
      assert.ok(slashOptions.length >= 2)
      assert.deepEqual(
        [
          ta.getAttribute('role'),
          ta.getAttribute('aria-expanded'),
          ta.getAttribute('aria-controls'),
          ta.getAttribute('aria-activedescendant'),
        ],
        ['combobox', 'true', slashListbox.id, slashOptions[0]!.id],
      )
      assert.equal((await app.key('ArrowDown', { altKey: true })).defaultPrevented, false)
      assert.equal((await app.key('Enter', { shiftKey: true })).defaultPrevented, false)
      assert.equal(ta.getAttribute('aria-activedescendant'), slashOptions[0]!.id)
    },
  )
})
