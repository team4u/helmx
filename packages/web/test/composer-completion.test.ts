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
import { CommandPopover } from '../src/conversation/ComposerPopover.js'
import { CompletionPopover } from '../src/conversation/ComposerPopover.js'
import { KeepAliveBoundary } from '@helmx/ui'
import { useComposerCompletionSources, type CompletionSourceSnapshot } from '../src/conversation/use-composer-completion.js'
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
import { actClick, actKey, ensureHappyDom, flushAct, flushMacrotask, mountDomRoot, withMountedRoot } from './helpers/dom-harness.js'
import { makeConversation, makePlugin, makeTestStore, stubStoreActions } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { readHostStyles } from './helpers/host-styles.js'

ensureHappyDom()
const { Composer } = await import('../src/conversation/Composer.js')
const e = React.createElement
const enT = createWebTranslator('en')

// ---------------------------------------------------------------------------
// Pure model
// ---------------------------------------------------------------------------

test('pure model: token detection, replacement, trigger/scope sorting, validation, manifest/call building, merge/filter', () => {
  for (const [input, expected] of [
    ['@', { trigger: '@', query: '', tokenStart: 0 }],
    ['看 @中文文档', { trigger: '@', query: '中文文档', tokenStart: 2 }],
    ['@docs/子目录/文件', { trigger: '@', query: 'docs/子目录/文件', tokenStart: 0 }],
    ['#标签', { trigger: '#', query: '标签', tokenStart: 0 }],
    [':命令', { trigger: ':', query: '命令', tokenStart: 0 }],
    ['/arc', { trigger: '/', query: 'arc', tokenStart: 0 }],
  ] as const) {
    assert.deepEqual(detectCompletionToken(input), expected)
  }
  for (const s of ['user@example.com', 'a.com/@mention', '12:30', 'a:b', 'a/b']) assert.equal(detectCompletionToken(s), null)

  assert.deepEqual(replaceTriggerToken('前缀 @旧 中缀 后缀', 5, '@新引用 '), { next: '前缀 @新引用  中缀 后缀', nextCaret: 8 })
  assert.deepEqual(replaceTriggerToken('#tag', 4, '#new-tag '), { next: '#new-tag ', nextCaret: 9 })
  assert.deepEqual(replaceTriggerToken('看 @中文 呀', 5, '@文档 '), { next: '看 @文档  呀', nextCaret: 6 })

  const mkC = (pluginId: string, spec: Record<string, unknown>): PluginUiContribution => ({
    pluginId, surface: 'composer.completer',
    spec: { id: `c-${pluginId}`, label: `源 ${pluginId}`, trigger: '@', source: { kind: 'doc', name: 'd', itemsField: 'items' }, ...spec },
  })
  const c = makeConversation(1, { profileId: 'coder', tags: ['worker'], cwd: '/w', model: 'p/m', thinkingLevel: 'off' })
  const grouped = groupUiContributions([mkC('p1', {}), mkC('p2', { trigger: '#', priority: 5 }), mkC('p3', { priority: 10 }), mkC('p4', { scope: { tags: ['other'] } }), mkC('p5', { priority: 10 })])
  assert.deepEqual(completersForTrigger(grouped.composerCompleters, '@', c).map((x) => x.pluginId), ['p3', 'p5', 'p1'])
  assert.deepEqual(completersForTrigger(grouped.composerCompleters, '#', c).map((x) => x.pluginId), ['p2'])
  assert.deepEqual(completersForTrigger(grouped.composerCompleters, ':', c), [])

  const standbyG = groupUiContributions([mkC('p-coder', { scope: { profileIds: ['coder'] } }), mkC('p-any', {})])
  assert.deepEqual(completersForTrigger(standbyG.composerCompleters, '@', undefined, { profileId: 'coder', tags: [], ownedBy: 'human' }).map((x) => x.pluginId), ['p-coder', 'p-any'])
  assert.deepEqual(completersForTrigger(standbyG.composerCompleters, '@', undefined, { profileId: 'assistant', tags: [], ownedBy: 'human' }).map((x) => x.pluginId), ['p-any'])

  const good = { id: 'a', label: 'A', insertText: 'x' }
  const doc = extractCompletionItems({ items: [good, { id: '', label: 'B', insertText: 'y' }, null, { id: 'c', label: 'C', insertText: 'z', hint: 1 }] }, 'items', enT)
  assert.deepEqual(doc.items?.map((i) => i.id), ['a'])
  assert.match(doc.error!, /3 invalid candidates dropped/)
  assert.ok(extractCompletionItems({ nope: [] }, 'items', enT).error !== undefined)
  assert.equal(extractCompletionItems(undefined, 'items', enT).items, null)
  const actRes = parseCompletionActionResult({ items: [good, 'bad'] }, enT)
  assert.equal(actRes.items?.length, 1)
  assert.match(actRes.error!, /1 invalid candidates dropped/)
  assert.match(parseCompletionActionResult({ nope: 1 }, enT).error!, /missing the items array/)

  const mkAct = (pluginId: string, id: string, inputSchema: Record<string, unknown> = {}, idempotent?: boolean): ActionManifest => ({
    pluginId, id, description: '', inputSchema, outputSchema: {}, ...(idempotent !== undefined ? { idempotent } : {}),
  })
  const acts = [mkAct('p1', 'search', {}, true), mkAct('p1', 'mutate')]
  assert.equal(verifyCompletionActionManifest(acts, 'p1', 'search', enT), null)
  assert.match(verifyCompletionActionManifest(acts, 'p1', 'mutate', enT)!, /idempotent/)
  assert.match(verifyCompletionActionManifest(acts, 'p1', 'ghost', enT)!, /not registered/)

  const profileAware = mkAct('builtin:mentions', 'list_mentionable', { type: 'object', properties: { query: { type: 'string' }, conversationId: { type: 'number' }, profileId: { type: 'string' } }, additionalProperties: false }, true)
  const queryOnly = mkAct('p1', 'search', { type: 'object', properties: { query: { type: 'string' } }, additionalProperties: false }, true)
  const convReq = mkAct('p2', 'session_search', { type: 'object', properties: { query: { type: 'string' }, conversationId: { type: 'number' } }, required: ['conversationId'] }, true)
  assert.deepEqual(buildCompletionActionCall(profileAware, 'co', { conversationId: 7, profileId: 'assistant' }, enT), { input: { query: 'co', conversationId: 7 }, conversationId: 7 })
  assert.deepEqual(buildCompletionActionCall(profileAware, 'co', { profileId: 'assistant' }, enT), { input: { query: 'co', profileId: 'assistant' } })
  assert.deepEqual(buildCompletionActionCall(queryOnly, 'hi', { profileId: 'assistant' }, enT), { input: { query: 'hi' } })
  assert.deepEqual(buildCompletionActionCall(queryOnly, 'hi', { conversationId: 7 }, enT), { input: { query: 'hi' }, conversationId: 7 })
  const rej = buildCompletionActionCall(convReq, 'hi', { profileId: 'assistant' }, enT)
  assert.equal(rej.input, null)
  assert.match(rej.error!, /requires an existing conversation/)

  const item = (id: string, label: string) => ({ id, label, insertText: id })
  const merged = mergeCompletionItems([
    { pluginId: 'host', items: [item('a', '产物 A'), item('a', '产物 A 重复')] },
    { pluginId: 'p1', items: [item('a', '插件同 id 不去重')] },
  ])
  assert.deepEqual([merged.items.length, merged.items.filter((m) => m.key === 'host\u0000a').length], [2, 1])
  const big = mergeCompletionItems([{ pluginId: 'p', items: Array.from({ length: 130 }, (_, i) => item(`i${i}`, `候选 ${i}`)) }])
  assert.deepEqual([big.items.length, big.truncated, big.total], [100, true, 130])
  assert.deepEqual(filterByQuery([item('a', '部署 到 生产'), item('b', '部署')], '部署 生产').map((f) => f.id), ['a'])
})

// ---------------------------------------------------------------------------
// Mounted Composer harness & helpers
// ---------------------------------------------------------------------------

const conv = (id: number, tags: string[] = []): ConversationSummary =>
  makeConversation(id, { title: `会话 ${id}`, profileId: 'coder', tags, cwd: '/w', model: 'p/m', thinkingLevel: 'off', createdAt: 0, updatedAt: 0 })

type PrefillArg = { text: string; tick: number; onlyIfEmpty?: boolean; entryId?: number; references?: Array<{ provider: string; id: string; label: string; hint?: string; icon?: string; target?: string }> } | null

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
const docCompleter = (pluginId: string, trigger: string, docName: string, extra: Record<string, unknown> = {}): PluginUiContribution => ({
  pluginId, surface: 'composer.completer',
  spec: { id: 'doc-c', label: `文档源 ${pluginId}`, trigger, source: { kind: 'doc', name: docName, itemsField: 'items' }, ...extra },
})
const actionCompleter = (pluginId: string, trigger: string, actionId: string, extra: Record<string, unknown> = {}): PluginUiContribution => ({
  pluginId, surface: 'composer.completer',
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
  stubStoreActions(store, {
    invokePluginAction: (opts.invokePluginAction ?? (async (pluginId, actionId, input, conversationId) => {
      actionCalls.push({ pluginId, actionId, input, conversationId })
      return { items: [] }
    })) as ReturnType<typeof makeTestStore>['actions']['invokePluginAction'],
  })

  const renderEl = (p: PrefillArg) => e(HostStoreProviders, { value: store }, e(Composer, { conversation, prefill: p }))
  const mounted = await mountDomRoot(renderEl(null))
  try {
    await waitForComposerEditor(mounted.host)
    const ta = () => {
      const el = findVisibleComposerEditor(mounted.host)
      if (!el) throw new Error('the composer editor must exist')
      return el
    }
    await fn({
      store,
      get notices() { return store.getNotices() },
      actionCalls,
      host: mounted.host,
      type: async (text) => { await typeComposerText(ta(), text); await flushAct(1) },
      key: (k, init) => actKey(ta(), k, init),
      ta,
      completionPopover: () => mounted.host.querySelector('.composer-completion-popover'),
      completionItems: () => [...mounted.host.querySelectorAll<HTMLElement>('.composer-completion-popover [role="option"]')],
      rerenderPrefill: (p) => mounted.rerender(renderEl(p)),
    })
  } finally {
    mounted.unmount()
  }
}

test('interaction: @ doc source (no artifacts), Enter picks without sending, no-source regression, #/: scope, IME, mid-caret, prefill, slash', async () => {
  const origSubmit = conversationsApi.submitInput
  let submitCalls = 0
  conversationsApi.submitInput = (async () => { submitCalls++; return { id: 1, text: '', role: 'user', createdAt: Date.now() } as never }) as never
  try {
    // @ shows plugin doc-source only, never artifacts; Enter picks without sending; subsequent Enter sends
    await withComposerApp(conv(1), {
      ui: [docCompleter('p1', '@', 'catalog')],
      docs: { 'p1/catalog': { items: [{ id: 'memory', label: '@记忆库', insertText: '@记忆库 ' }] } },
      artifacts: [artFixture('art-1', '报告.pdf', 'application/pdf', 1024)],
    }, async (app) => {
      await app.type('请看 @')
      assert.equal(app.completionItems().length, 1)
      assert.doesNotMatch(app.completionPopover()!.textContent!, /报告\.pdf/)
      assert.match(app.completionPopover()!.textContent!, /记忆库/)
      const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      let stopped = false
      ev.stopPropagation = () => { stopped = true }
      await act(async () => { app.ta().dispatchEvent(ev) })
      await flushAct(1)
      assert.deepEqual([ev.defaultPrevented, stopped, submitCalls], [true, true, 0])
      assert.equal(readComposerText(app.ta()), '请看 @记忆库 ')
      await act(async () => { appendComposerText(app.ta(), '!') })
      assert.equal(readComposerText(app.ta()), '请看 @记忆库 !')
      assert.ok(app.completionPopover() === null)

      await app.type('@记忆库 帮我看下代码')
      assert.ok(app.completionPopover() === null)
      await app.key('Enter')
      await flushAct(1)
      assert.equal(submitCalls, 1)
    })

    // No registered @ sources with artifacts: no popover, Enter submits normally
    await withComposerApp(conv(10), { artifacts: [artFixture('art-1', '报告.pdf', 'application/pdf', 1024)] }, async (app) => {
      await app.type('@')
      assert.ok(app.completionPopover() === null && app.completionItems().length === 0)
      await app.type('@报告')
      assert.equal(app.completionItems().length, 0)
      assert.equal(readComposerText(app.ta()), '@报告')
      assert.equal((await app.key('Enter')).defaultPrevented, true)
      await flushMacrotask(30)
    })

    // # and : scope gating + IME guard + mid-caret replacement + slash popover + prefill.onlyIfEmpty
    await withComposerApp(conv(2, ['worker']), {
      ui: [
        docCompleter('p1', '#', 'tags', { scope: { tags: ['worker'] } }),
        docCompleter('p2', ':', 'cmds', { scope: { tags: ['other'] } }),
        docCompleter('p3', '@', 'd'),
      ],
      docs: {
        'p1/tags': { items: [{ id: 'bug', label: '#缺陷', insertText: '#缺陷 ' }, { id: 'x', label: '#词语', insertText: '#词语 ' }] },
        'p2/cmds': { items: [{ id: 'run', label: ':运行', insertText: ':运行 ' }] },
        'p3/d': { items: [{ id: 'zh', label: '@中文', insertText: '@中文 ' }] },
      },
    }, async (app) => {
      await app.type('#')
      assert.match(app.completionPopover()!.textContent!, /缺陷/)
      await app.key('Escape')
      await app.type(':')
      assert.ok(app.completionPopover() === null)

      // IME composing ignores Enter
      await app.type('@')
      await act(async () => {
        app.ta().dispatchEvent(new Event('compositionstart', { bubbles: true }))
        app.ta().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }))
        app.ta().dispatchEvent(new Event('compositionend', { bubbles: true }))
      })
      assert.equal(readComposerText(app.ta()), '@')
      assert.notEqual(app.completionPopover(), null)

      // Mid-caret replacement preserves post-caret text
      await app.type('#旧 后面的')
      await act(async () => { setComposerSelection(app.ta(), 1, 2); appendComposerText(app.ta(), '词') })
      await flushAct(1)
      assert.equal(readComposerText(app.ta()), '#词 后面的')
      assert.ok(app.completionPopover() !== null)
      await app.key('Enter')
      await flushAct(1)
      assert.equal(readComposerText(app.ta()), '#词语  后面的')

      // Slash popover unaffected
      await app.type('/')
      const slash = app.host.querySelector('.composer-popover')!
      assert.match(slash.textContent!, /\/new/)
      assert.match(slash.textContent!, /\/compact/)
      assert.equal((await app.key('End')).defaultPrevented, false)
      await app.key('ArrowDown')
      const currentCommand = app.ta().getAttribute('aria-activedescendant')
      assert.ok(currentCommand && document.getElementById(currentCommand)?.getAttribute('aria-selected') === 'true')
      await app.key('Escape')
      assert.ok(app.host.querySelector('.composer-popover') === null)

      // prefill.onlyIfEmpty refuses non-empty draft with notice, fills when empty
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
  } finally {
    conversationsApi.submitInput = origSubmit
  }
})

test('interaction: action source manifest check, late-response race, >50 cap cycling, multi-source category directory & cross-group drill-down', async () => {
  // Action source + non-idempotent manifest rejection
  const calls: Array<{ pluginId: string; actionId: string; input: unknown; conversationId?: number }> = []
  await withComposerApp(conv(3), {
    ui: [actionCompleter('p1', '@', 'search'), actionCompleter('p2', '#', 'mutate')],
    actions: [manifest('p1', 'search', true), manifest('p2', 'mutate', false)],
    invokePluginAction: async (pluginId, actionId, input, conversationId) => {
      calls.push({ pluginId, actionId, input, conversationId })
      assert.equal(conversationId, 3)
      assert.deepEqual(input, { query: '' })
      return { items: [{ id: 'hit', label: '@命中', insertText: '@命中 ' }] }
    },
  }, async (app) => {
    await app.type('@')
    await flushMacrotask(220)
    assert.deepEqual([calls.length, calls[0]!.pluginId], [1, 'p1'])
    assert.match(app.completionPopover()!.textContent!, /命中/)
    await app.key('Escape')
    await app.type('#')
    assert.match(app.completionPopover()!.textContent!, /idempotent/)
    assert.equal(calls.length, 1)
  })

  // Late response after Escape never restores popover
  let release: ((v: unknown) => void) | undefined
  await withComposerApp(conv(4), {
    ui: [actionCompleter('p1', '@', 'search')],
    actions: [manifest('p1', 'search')],
    invokePluginAction: () => new Promise((r) => { release = r }),
  }, async (app) => {
    await app.type('@')
    await flushMacrotask(200)
    assert.ok(app.completionPopover() !== null)
    await app.key('Escape')
    release?.({ items: [{ id: 'late', label: '@晚到', insertText: '@晚到 ' }] })
    await flushMacrotask(30)
    assert.ok(app.completionPopover() === null && readComposerText(app.ta()) === '@')
  })

  // >50 cap cycling
  const items60 = Array.from({ length: 60 }, (_, i) => ({ id: `i${i}`, label: `@候选${i}`, insertText: `@候选${i} ` }))
  await withComposerApp(conv(5), { ui: [docCompleter('p1', '@', 'big')], docs: { 'p1/big': { items: items60 } } }, async (app) => {
    await app.type('@')
    assert.equal(app.completionItems().length, COMPLETION_VISIBLE_LIMIT)
    assert.match(app.completionPopover()!.textContent!, /showing the first 50/)
    assert.ok(app.ta().getAttribute('aria-activedescendant') === app.completionItems()[0]?.id)
    const active = () => app.completionItems().findIndex((item) => item.getAttribute('aria-selected') === 'true')
    for (const key of ['Home', 'End']) assert.equal((await app.key(key)).defaultPrevented, false)
    assert.equal(active(), 0)
    await app.key('ArrowUp')
    assert.equal(active(), COMPLETION_VISIBLE_LIMIT - 1)
    await app.key('ArrowDown')
    await app.key('ArrowDown')
    assert.equal(active(), 1)
    const rows = app.completionItems()
    const hover = (index: number, type: 'mouseover' | 'mousemove', x: number) => act(async () => {
      rows[index]!.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: 30 }))
    })
    await hover(4, 'mouseover', 40)
    await hover(4, 'mousemove', 40)
    assert.equal(active(), 1)
    await hover(4, 'mousemove', 42)
    assert.equal(active(), 4)
    await app.key('ArrowUp')
    assert.equal(active(), 3)
    assert.equal((await app.key('Tab', { shiftKey: true })).defaultPrevented, false)
    assert.equal((await app.key('Tab')).defaultPrevented, true)
    await flushAct(1)
    assert.equal(readComposerText(app.ta()), '@候选3 ')
  })

  // Multi-source @ category directory -> lock -> Backspace unlock -> query pick
  const catCalls: Array<{ pluginId: string; actionId: string; query: string }> = []
  await withComposerApp(conv(11), {
    ui: [
      actionCompleter('p-roles', '@', 'list_roles', { id: 'roles', label: { en: 'Role Mentions', 'zh-CN': '点名角色' }, icon: 'bot', priority: 100 }),
      actionCompleter('p-notes', '@', 'list_notes', { id: 'notes', label: { en: 'Notes', 'zh-CN': '笔记库' }, icon: 'book-open', priority: 80 }),
      actionCompleter('p-files', '@', 'list_files', { id: 'files', label: { en: 'Workspace Files', 'zh-CN': '工作区文件' }, icon: 'file-code', priority: 60 }),
    ],
    actions: [manifest('p-roles', 'list_roles'), manifest('p-notes', 'list_notes'), manifest('p-files', 'list_files')],
    invokePluginAction: async (pluginId, actionId, input) => {
      const query = String((input as { query?: string }).query ?? '')
      catCalls.push({ pluginId, actionId, query })
      if (pluginId === 'p-files') return { items: Array.from({ length: 20 }, (_, i) => ({ id: `file-${i}`, label: `file-${i}.ts`, insertText: `@file-${i}.ts `, icon: 'file-code' })) }
      return { items: [{ id: `${pluginId}-0`, label: `${pluginId}-0`, insertText: `@${pluginId}-0 ` }] }
    },
  }, async (app) => {
    await app.type('@')
    await flushMacrotask(220)
    assert.equal(catCalls.length, 0)
    assert.deepEqual(app.completionItems().map((el) => el.getAttribute('data-completion-category')), ['p-roles/roles', 'p-notes/notes', 'p-files/files'])
    assert.ok(app.completionItems()[0]!.querySelector('svg') !== null)

    await app.key('ArrowDown')
    await app.key('ArrowDown')
    await app.key('Enter')
    await flushMacrotask(220)
    assert.deepEqual(catCalls, [{ pluginId: 'p-files', actionId: 'list_files', query: '' }])
    assert.match(app.completionPopover()!.querySelector('.composer-completion-locked-title')?.textContent ?? '', /Workspace Files/)
    assert.equal(app.completionItems().length, 20)

    assert.equal((await app.key('Backspace')).defaultPrevented, true)
    await flushAct(1)
    assert.equal(readComposerText(app.ta()), '@')
    assert.deepEqual(app.completionItems().map((el) => el.getAttribute('data-completion-category')), ['p-roles/roles', 'p-notes/notes', 'p-files/files'])
    assert.equal((await app.key('Backspace')).defaultPrevented, false)

    await app.key('ArrowDown')
    await app.key('ArrowDown')
    await app.key('Enter')
    await flushMacrotask(220)
    await app.type('@file')
    await flushMacrotask(220)
    assert.equal((await app.key('Backspace')).defaultPrevented, false)
    await app.key('Enter')
    await flushAct(1)
    assert.equal(readComposerText(app.ta()), '@file-0.ts ')
  })

  // Cross-group search capping, View all drill-down, Back to All, category-name jump
  const makeItems = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => ({ id: `${prefix}-${i}`, label: `common-${prefix}-${i}`, insertText: `@common-${prefix}-${i} `, icon: 'file-code' }))
  await withComposerApp(conv(13), {
    ui: [
      docCompleter('p-notes', '@', 'notes', { id: 'notes', label: { en: 'Notes', 'zh-CN': '笔记库' }, icon: 'book-open', priority: 80 }),
      docCompleter('p-files', '@', 'files', { id: 'files', label: { en: 'Workspace Files', 'zh-CN': '工作区文件' }, icon: 'file-code', priority: 60 }),
      docCompleter('p-convs', '@', 'convs', { id: 'convs', label: { en: 'Conversations', 'zh-CN': '引用会话' }, icon: 'message-square', priority: 40 }),
    ],
    docs: { 'p-notes/notes': { items: makeItems('note', 18) }, 'p-files/files': { items: makeItems('file', 12) }, 'p-convs/convs': { items: makeItems('conv', 2) } },
  }, async (app) => {
    await app.type('@common')
    assert.deepEqual([...app.completionPopover()!.querySelectorAll('.composer-completion-group-title')].map((el) => el.textContent?.trim()), ['Notes', 'Workspace Files', 'Conversations'])
    assert.equal(app.completionItems().length, 8)
    const moreBtns = [...app.completionPopover()!.querySelectorAll<HTMLButtonElement>('.composer-completion-group-more')]
    assert.deepEqual(moreBtns.map((b) => b.textContent?.trim()), ['View all (18)', 'View all (12)'])

    await actClick(moreBtns[0]!)
    await flushAct(1)
    assert.deepEqual([readComposerText(app.ta()), app.completionItems().length], ['@common', 18])
    assert.match(app.completionPopover()!.querySelector('.composer-completion-locked-title')?.textContent ?? '', /Notes/)

    await actClick(app.completionPopover()!.querySelector<HTMLButtonElement>('.composer-completion-back'))
    await flushAct(1)
    assert.equal(app.completionItems().length, 8)

    await app.type('请看 @文件')
    assert.equal(app.completionItems()[0]!.getAttribute('data-completion-category'), 'p-files/files')
    await app.key('Enter')
    await flushAct(1)
    assert.deepEqual([readComposerText(app.ta()), app.completionItems().length], ['请看 @', 12])
    assert.match(app.completionPopover()!.querySelector('.composer-completion-locked-title')?.textContent ?? '', /Workspace Files/)
  })
})

test('interaction: workflow candidates insert two structured references and preserve surrounding text', async () => {
  const pluginId = 'builtin:workflow'
  const refs = ['deploy', 'audit'].map((name) => ({
    provider: pluginId, id: name, label: name, icon: 'workflow', target: `screen:${pluginId}/library?wf=${name}`,
  }))
  const submitted: unknown[] = []
  const origSubmit = conversationsApi.submitInput
  conversationsApi.submitInput = (async (_id: number, body: unknown) => {
    submitted.push(body)
    return { status: 'accepted', submissionId: 1 }
  }) as typeof origSubmit
  try {
    await withComposerApp(conv(18), {
      ui: [
        actionCompleter(pluginId, '@', 'complete_workflows', { label: 'Workflows' }),
        docCompleter('other', '@', 'catalog'),
      ],
      docs: { 'other/catalog': { items: [] } },
      actions: [{ ...manifest(pluginId, 'complete_workflows'), inputSchema: { type: 'object', properties: { query: { type: 'string' } }, additionalProperties: false } }],
      invokePluginAction: async (_plugin, _action, input) => {
        assert.deepEqual(Object.keys(input as object), ['query'])
        const query = (input as { query: string }).query
        return { items: refs.filter((ref) => query === '' || ref.id.startsWith(query)).map((ref) => ({ id: ref.id, label: ref.label, insertText: '', reference: ref })) }
      },
    }, async (app) => {
      await app.type('@')
      const category = app.completionItems().find((item) => item.textContent?.includes('Workflows'))
      assert.ok(category)
      await actClick(category)
      await flushMacrotask(220)
      assert.ok(app.completionItems().some((item) => item.textContent?.includes('deploy')))

      await app.type('Compare @deploy with')
      await act(async () => {
        setComposerSelection(app.ta(), 'Compare @dep'.length)
        app.ta().dispatchEvent(new MouseEvent('click', { bubbles: true }))
      })
      await flushMacrotask(220)
      await app.key('Enter')
      assert.equal(readComposerText(app.ta()), 'Compare with')
      assert.equal(app.ta().selectionStart, 'Compare '.length)
      assert.deepEqual(submitted, [])

      await app.type('Compare with @audit')
      await flushMacrotask(220)
      await app.key('Enter')
      assert.equal(readComposerText(app.ta()), 'Compare with ')
      assert.equal(app.host.querySelectorAll('.composer-file-ref-chip').length, 2)
      await app.key('Enter')
      await flushAct(1)
      assert.equal(submitted.length, 1)
      const [body] = submitted as Array<{ text: string; references: unknown[] }>
      assert.deepEqual([body!.text, body!.references], ['Compare with', refs])
    })
  } finally {
    conversationsApi.submitInput = origSubmit
  }
})

test('interaction: @ references capsules (dedupe, preview, empty-body submit, error restore, prefill/withdraw restore)', async () => {
  const wsRef = { provider: 'core:workspace', id: 'src/app.ts#L10-L20', label: 'app.ts', hint: 'src/app.ts', icon: 'file-code' }
  const pluginRef = { provider: 'plugin:docs', id: 'guides/intro.md', label: 'Intro Guide', hint: 'Docs · guides/intro.md', icon: 'book-open', target: 'screen:plugin:docs/view?path=guides%2Fintro.md' }
  const origSubmit = conversationsApi.submitInput
  const submittedBodies: Array<{ text: string; references?: unknown[] }> = []
  let failNext = false
  conversationsApi.submitInput = (async (_id: number, body: { text: string; references?: unknown[] }) => {
    submittedBodies.push(body)
    if (failNext) { failNext = false; throw new Error('network_boom') }
    return { status: 'accepted', submissionId: 1 } as never
  }) as never

  try {
    await withComposerApp(conv(12), {
      plugins: [makePlugin({ id: 'plugin:docs' })],
      ui: [
        docCompleter('p-refs', '@', 'refs', { id: 'refs', label: 'References', priority: 90 }),
        { pluginId: 'plugin:docs', surface: 'screen', spec: { id: 'view', label: 'Docs', client: { module: 'index.tsx', export: 'View' } } },
      ],
      docs: {
        'p-refs/refs': {
          items: [
            { id: 'app', label: 'app.ts', insertText: '', hint: 'src/app.ts', icon: 'file-code', reference: wsRef },
            { id: 'intro', label: 'Intro Guide', insertText: '', hint: 'Docs · guides/intro.md', icon: 'book-open', reference: pluginRef },
          ],
        },
      },
    }, async (app) => {
      const previewCalls: unknown[] = []
      const openTargetCalls: Array<{ target: unknown; opts: unknown }> = []
      stubStoreActions(app.store, {
        openFilePreview: ((req: unknown) => { previewCalls.push(req) }) as typeof app.store.actions.openFilePreview,
        openTarget: ((target: unknown, opts?: unknown) => { openTargetCalls.push({ target, opts }) }) as typeof app.store.actions.openTarget,
      })

      await app.type('检查 @app')
      await app.key('Enter')
      await flushAct(1)
      assert.equal(readComposerText(app.ta()), '检查 ')
      let chips = [...app.host.querySelectorAll('.composer-attachments .composer-file-ref-chip')]
      assert.deepEqual([chips.length, chips[0]?.querySelector('.composer-file-ref-label')?.textContent, chips[0]?.getAttribute('title')], [1, 'app.ts', 'app.ts — src/app.ts'])

      await app.type('检查 @app')
      await app.key('Enter')
      await flushAct(1)
      assert.equal(app.host.querySelectorAll('.composer-file-ref-chip').length, 1)

      await app.type('@intro')
      await app.key('Enter')
      await flushAct(1)
      assert.equal(readComposerText(app.ta()), ' ')
      chips = [...app.host.querySelectorAll('.composer-attachments .composer-file-ref-chip')]
      assert.equal(chips.length, 2)

      const fileChip = chips[0]!.querySelector<HTMLButtonElement>('button.composer-file-ref-preview')!
      await actClick(fileChip)
      const { source, ...filePreview } = previewCalls[0] as { source?: HTMLElement }
      assert.ok(source === fileChip)
      assert.deepEqual(filePreview, { conversationId: 12, path: 'src/app.ts', startLine: 10, endLine: 20 })
      await actClick(chips[1]!.querySelector<HTMLButtonElement>('button.composer-file-ref-preview'))
      assert.deepEqual(openTargetCalls[0], { target: 'screen:plugin:docs/view?path=guides%2Fintro.md', opts: { split: true } })

      failNext = true
      const sendBtn = app.host.querySelector<HTMLButtonElement>('button.btn-send')!
      assert.equal(sendBtn.disabled, false)
      await actClick(sendBtn)
      await flushAct(1)
      assert.deepEqual([submittedBodies.length, submittedBodies[0]?.text, submittedBodies[0]?.references, app.host.querySelectorAll('.composer-file-ref-chip').length], [1, '', [wsRef, pluginRef], 2])

      await actClick(sendBtn)
      await flushAct(1)
      assert.deepEqual([submittedBodies.length, app.host.querySelectorAll('.composer-file-ref-chip').length], [2, 0])

      await app.rerenderPrefill({ text: '编辑正文', entryId: 55, references: [wsRef], tick: 1 })
      assert.equal(readComposerText(app.ta()), '编辑正文')
      assert.equal(app.host.querySelector('.composer-file-ref-chip .composer-file-ref-label')?.textContent, 'app.ts')
      await actClick(app.host.querySelector<HTMLButtonElement>('.composer-edit-cancel'))
      assert.equal(app.host.querySelectorAll('.composer-file-ref-chip').length, 0)

      const origWithdraw = conversationsApi.withdraw
      const origGetLive = app.store.getConversationLive
      conversationsApi.withdraw = (async () => ({ status: 'withdrawn' as const })) as typeof conversationsApi.withdraw
      app.store.getConversationLive = ((id: number) =>
        id === 12
          ? { queuedInputs: [{ id: 'q-1', submissionId: 31, text: '排队消息', origin: 'human' as const, mode: 'followUp' as const, createdAt: 2000, references: [pluginRef] }], tools: [] }
          : origGetLive(id)) as typeof app.store.getConversationLive
      try {
        await app.key('ArrowUp')
        await flushAct(1)
        assert.equal(readComposerText(app.ta()), '排队消息')
        assert.equal(app.host.querySelector('.composer-file-ref-chip .composer-file-ref-label')?.textContent, 'Intro Guide')
      } finally {
        conversationsApi.withdraw = origWithdraw
        app.store.getConversationLive = origGetLive
      }
    })
  } finally {
    conversationsApi.submitInput = origSubmit
  }
})

test('CSS cascade, CommandPopover/CompletionPopover shared primitives, null-anchor guard, Tab/modifier pass-through & combobox ARIA', async () => {
  // CSS cascade inside Radix Popper wrapper
  const style = Object.assign(document.createElement('style'), { textContent: readHostStyles() })
  document.head.appendChild(style)
  const wrapper = document.createElement('div')
  wrapper.setAttribute('data-radix-popper-content-wrapper', '')
  const mkDiv = (className: string) => Object.assign(document.createElement('div'), { className })
  const [completion, history, model, standby, baseOnly] = [
    mkDiv('helmx-popover-content helmx-completion-popover composer-popover composer-completion-popover'),
    mkDiv('helmx-popover-content helmx-completion-popover composer-popover composer-completion-popover composer-history-popover'),
    mkDiv('helmx-popover-content composer-popover composer-model-popover'),
    mkDiv('helmx-popover-content composer-popover agent-standby-profile-popover'),
    mkDiv('helmx-popover-content composer-popover'),
  ]
  wrapper.append(completion, history, model, standby, baseOnly)
  const expectedMaxW = Object.assign(document.createElement('div'), { style: 'max-width: calc(100vw - 16px)' })
  const dropdown = mkDiv('helmx-dropdown-content')
  document.body.append(wrapper, expectedMaxW, dropdown)
  try {
    const cs = getComputedStyle(completion)
    const hs = getComputedStyle(history)
    assert.deepEqual([cs.position, cs.maxWidth, getComputedStyle(model).position, getComputedStyle(standby).position, getComputedStyle(dropdown).overflowY],
      ['static', getComputedStyle(expectedMaxW).maxWidth, 'static', 'static', 'auto'])
    assert.deepEqual([hs.position, hs.width, hs.maxWidth, hs.maxHeight], [cs.position, cs.width, cs.maxWidth, cs.maxHeight])
    assert.notEqual(cs.maxWidth, getComputedStyle(baseOnly).maxWidth)
  } finally {
    for (const el of [wrapper, expectedMaxW, dropdown, style]) el.remove()
  }

  // CommandPopover null-anchor guard
  const pickedNull: string[] = []
  let closedNull = 0
  await withMountedRoot(
    e(HostStoreProviders, { value: makeTestStore() }, e(CommandPopover, { query: '', onPick: (a) => pickedNull.push(a), onClose: () => { closedNull += 1 }, anchorRef: { current: null } })),
    async ({ host }) => {
      assert.ok(host.innerHTML === '' && document.body.querySelector('.composer-popover') === null)
      let reached = false
      const obs = (ev: KeyboardEvent) => { if (ev.key === 'ArrowDown') reached = true }
      window.addEventListener('keydown', obs)
      try {
        assert.equal((await actKey(window, 'ArrowDown')).defaultPrevented, false)
        assert.equal(reached, true)
        assert.equal((await actKey(window, 'Enter')).defaultPrevented, false)
      } finally { window.removeEventListener('keydown', obs) }
      assert.deepEqual([pickedNull, closedNull], [[], 0])
    },
  )

  // CommandPopover >12 nav, 100 cap, PopoverHeader/PopoverItem primitives & CompletionPopover states
  const anchor = document.createElement('div')
  document.body.appendChild(anchor)
  const anchorRef = { current: anchor }
  const picked: string[] = []
  const completed: string[] = []
  let closed = 0
  const mkSlash = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `item-${i}`, label: `/cmd-${i}`, apply: `/cmd-${i}` }))
  const cmdEl = (slashItems: Array<{ id: string; label: string; hint?: string; badge?: string; apply: string }>) =>
    e(HostStoreProviders, { value: makeTestStore({ locale: 'en' }) }, e(CommandPopover, { query: '', slashItems, onPick: (a) => picked.push(a), onClose: () => { closed += 1 }, anchorRef }))
  const snap = (patch: Partial<CompletionSourceSnapshot>): CompletionSourceSnapshot => ({
    hasSources: true, sourceCount: 1, items: [{ key: 'p1:alpha', item: { id: 'alpha', label: '@alpha', insertText: '@alpha ', hint: 'memory' } }],
    groups: undefined, total: 1, truncated: false, loading: false, errors: [], ...patch,
  })
  const compEl = (snapshot: CompletionSourceSnapshot) =>
    e(HostStoreProviders, { value: makeTestStore({ locale: 'en' }) }, e(CompletionPopover, { open: true, trigger: '@', snapshot, onPick: (i) => completed.push(i.item.insertText), onClose: () => { closed += 1 }, anchorRef }))

  try {
    await withMountedRoot(cmdEl(mkSlash(25)), async ({ rerender }) => {
      assert.equal(document.body.querySelectorAll('.composer-completion-popover [role="option"]').length, 25)
      assert.ok(document.body.querySelector('.composer-completion-popover [role="status"]') === null)
      for (let i = 0; i < 15; i++) await actKey(window, 'ArrowDown')
      assert.equal(document.body.querySelectorAll('.composer-completion-popover [role="option"]')[15]?.getAttribute('aria-selected'), 'true')
      await actKey(window, 'Enter')
      assert.deepEqual(picked, ['/cmd-15'])

      await rerender(cmdEl(mkSlash(105)))
      assert.equal(document.body.querySelectorAll('.composer-completion-popover [role="option"]').length, 100)
      assert.match(document.body.querySelector('.composer-completion-popover [role="status"]')?.textContent ?? '', /showing the first 100/)

      await rerender(e('div'))
      await rerender(cmdEl([{ id: '/alpha', label: '/alpha', hint: 'Run alpha', badge: 'plugin', apply: '/alpha' }, { id: '/beta', label: '/beta', apply: '/beta' }]))
      const slashLayer = document.body.querySelector<HTMLElement>('.helmx-popover-content.composer-popover')!
      const slashHeader = slashLayer.firstElementChild as HTMLElement
      assert.ok(slashHeader.classList.contains('popover-header') && slashHeader.querySelector('.popover-header-trailing .helmx-kbd') !== null)
      assert.equal(slashHeader.querySelector('.popover-header-trailing')?.textContent, enT('composer.kbd.navConfirmClose'))
      const sOpts = [...slashLayer.querySelectorAll<HTMLButtonElement>('[role="option"]')]
      assert.ok(sOpts.length === 2 && sOpts.every((el) => el.tagName === 'BUTTON' && el.classList.contains('popover-item')))
      assert.ok(sOpts[0]!.dataset.active === 'true' && sOpts[0]!.classList.contains('popover-item-active') && sOpts[0]!.querySelector('.popover-item-leading .popover-item-badge') !== null && sOpts[0]!.querySelector('.popover-item-meta')?.textContent === 'Run alpha' && slashLayer.querySelector('button.popover-item > button') === null)
      await actKey(window, 'ArrowDown')
      assert.deepEqual([sOpts[1]!.dataset.active, sOpts[0]!.dataset.active], ['true', undefined])
      await actKey(window, 'Enter')
      assert.deepEqual(picked, ['/cmd-15', '/beta'])
      await actKey(window, 'Escape')
      assert.equal(closed, 1)

      await rerender(e('div'))
      await rerender(compEl(snap({})))
      const atLayer = document.body.querySelector<HTMLElement>('.helmx-popover-content.composer-completion-popover')!
      const atHeader = atLayer.firstElementChild as HTMLElement
      assert.ok(atHeader.classList.contains('popover-header') && atHeader.querySelector('.popover-header-trailing .helmx-kbd')?.textContent === enT('composer.kbd.navConfirmClose'))
      const atOpts = [...atLayer.querySelectorAll<HTMLButtonElement>('[role="option"]')]
      assert.ok(atOpts.length === 1 && atOpts[0]!.classList.contains('popover-item') && atOpts[0]!.dataset.active === 'true' && atOpts[0]!.querySelector('.popover-item-icon svg') !== null && atOpts[0]!.querySelector('.popover-item-meta')?.textContent === 'memory')
      await actKey(window, 'Enter')
      assert.deepEqual(completed, ['@alpha '])

      await rerender(compEl(snap({ loading: true, items: [], groups: [], total: 0 })))
      assert.match(document.body.querySelector('.composer-completion-popover .loading-state[role="status"]')?.textContent ?? '', /Querying candidates/)
      await rerender(compEl(snap({ items: [], groups: [], total: 0 })))
      const emptyRow = document.body.querySelector<HTMLElement>('.composer-completion-popover [role="status"]')!
      assert.ok(emptyRow.querySelector('.empty-state .empty-state-title') !== null)
      assert.match(emptyRow.textContent ?? '', /No matching candidates/)
      await rerender(compEl(snap({ items: [], groups: [], total: 0, errors: [{ source: 'p1', message: 'boom' }] })))
      assert.match(document.body.querySelector('.composer-completion-popover [role="alert"].composer-completion-error')?.textContent ?? '', /boom/)
      await actKey(window, 'Escape')
      assert.equal(closed, 2)
    })
  } finally {
    anchor.remove()
  }

  // Tab confirmation, modifier-key pass-through & combobox ARIA on Composer textarea
  await withComposerApp(conv(2), {
    ui: [docCompleter('p1', '@', 'catalog')],
    docs: { 'p1/catalog': { items: [{ id: 'alpha', label: '@alpha', insertText: '@alpha ' }, { id: 'beta', label: '@beta', insertText: '@beta ' }] } },
  }, async (app) => {
    const ta = app.ta()
    assert.deepEqual([ta.getAttribute('role'), ta.getAttribute('aria-expanded')], [null, null])

    await app.type('@')
    const listbox = app.completionPopover()!.querySelector<HTMLElement>('[role="listbox"]')!
    const opts = app.completionItems()
    assert.ok(listbox.id !== '' && opts.length === 2)
    assert.deepEqual([ta.getAttribute('role'), ta.getAttribute('aria-expanded'), ta.getAttribute('aria-controls'), ta.getAttribute('aria-activedescendant')], ['combobox', 'true', listbox.id, opts[0]!.id])
    for (const [k, init] of [['ArrowDown', { altKey: true }], ['ArrowUp', { altKey: true }], ['Enter', { shiftKey: true }], ['Tab', { shiftKey: true }]] as const) {
      assert.equal((await app.key(k, init)).defaultPrevented, false)
    }
    assert.equal(ta.getAttribute('aria-activedescendant'), opts[0]!.id)
    await app.key('ArrowDown')
    assert.equal(ta.getAttribute('aria-activedescendant'), opts[1]!.id)
    await app.key('Tab')
    await flushAct(1)
    assert.deepEqual([readComposerText(ta), ta.getAttribute('role'), ta.getAttribute('aria-activedescendant')], ['@beta ', null, null])

    await app.type('/')
    const slashListbox = document.body.querySelector<HTMLElement>('.composer-completion-popover [role="listbox"]')!
    const slashOpts = [...document.body.querySelectorAll<HTMLElement>('.composer-completion-popover [role="option"]')]
    assert.ok(slashOpts.length >= 2)
    assert.deepEqual([ta.getAttribute('role'), ta.getAttribute('aria-expanded'), ta.getAttribute('aria-controls'), ta.getAttribute('aria-activedescendant')], ['combobox', 'true', slashListbox.id, slashOpts[0]!.id])
    assert.equal((await app.key('ArrowDown', { altKey: true })).defaultPrevented, false)
    assert.equal((await app.key('Enter', { shiftKey: true })).defaultPrevented, false)
    assert.equal(ta.getAttribute('aria-activedescendant'), slashOpts[0]!.id)
  })
})

test('sessionDoc completion keeps diagnostics and subscriptions scoped across Activity hides and conversation changes', async () => {
  const store = makeTestStore()
  const { composerCompleters } = groupUiContributions([docCompleter('notes', '@', 'files', {
    source: { kind: 'sessionDoc', name: 'files', itemsField: 'items' },
  })])
  const retained: number[] = []
  const released: number[] = []
  const ready = { connected: true, deleted: false, hasValue: true, value: { items: [{ id: 'a', label: 'Alpha', insertText: 'a' }] } }
  const failed = { ...ready, error: 'unavailable' }
  stubStoreActions(store, {
    getSessionDocState: key => key.conversationId === 1 ? ready : failed,
    subscribeSessionDoc: () => () => {},
    retainSessionDoc: ({ conversationId }) => {
      retained.push(conversationId)
      return () => { released.push(conversationId) }
    },
  })
  function Probe({ id }: { id: number }) {
    const { items, errors } = useComposerCompletionSources({
      token: detectCompletionToken('@a'), completers: composerCompleters, conversation: conv(id),
    })
    return e('span', null, errors[0] ? `${errors[0].source} ${errors[0].message}` : items[0]?.item.label)
  }
  const tree = (active: boolean, id: number) => e(HostStoreProviders, { value: store },
    e(KeepAliveBoundary, { active, children: e(Probe, { id }) }))
  await withMountedRoot(tree(true, 1), async ({ host, rerender }) => {
    assert.equal(host.textContent, 'Alpha')
    await rerender(tree(false, 1))
    await rerender(tree(true, 1))
    assert.deepEqual(retained, [1])
    assert.deepEqual(released, [])
    await rerender(tree(true, 2))
    assert.equal(host.textContent, 'notes/files unavailable')
    assert.deepEqual(retained, [1, 2])
    assert.deepEqual(released, [1])
    await rerender(tree(false, 2))
  })
  assert.deepEqual(released, [1, 2])
})
