/**
 * Core closed-loop tests for the composerCompleter frontend:
 * - pure model: token detection (Chinese / path-slash / email-URL boundaries), replacement,
 *   source filter & ordering, doc/action boundary validation, manifest verification, merge
 *   dedupe & truncation, filtering;
 * - interaction (real mounted Composer): '@' '#' ':' plugin-source completion without host
 *   artifact candidates injected, scope filtering, action real conversationId + manifest
 *   verification, debounce races (late responses never restore), keyboard cycling limited to
 *   visible candidates (>12), IME never submits by accident, caret replacement,
 *   prefill.onlyIfEmpty draft protection, and the '/' slash regression.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { HostStoreProviders } from './helpers/host-store.js'
import { readHostStyles } from './helpers/host-styles.js'
import { makeTestStore } from './helpers/store.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { act } = await import('react')
const { createRoot } = await import('react-dom/client')
import type {
  ActionManifest,
  ConversationSummary,
  PluginUiContribution,
} from '@helmx/protocol'
import { conversationsApi } from '../src/lib/api.js'
import { groupUiContributions } from '../src/lib/types.js'
import type { ArtifactMetadata } from '@helmx/protocol'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { CommandPopover } from '../src/conversation/CommandPopover.js'
import { CompletionPopover } from '../src/conversation/CompletionPopover.js'
import type { CompletionSourceSnapshot } from '../src/conversation/use-composer-completion.js'
import {
  appendComposerText,
  findVisibleComposerEditor,
  readComposerText,
  setComposerSelection,
  setComposerText,
  waitForComposerEditor,
} from './helpers/composer-editor-harness.js'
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
  // Boundaries: not at line start / no whitespace before -> no trigger
  assert.equal(detectCompletionToken('user@example.com'), null, 'mid-email never triggers')
  assert.equal(detectCompletionToken('a.com/@mention'), null, '@ inside a URL never triggers')
  assert.equal(detectCompletionToken('12:30'), null, 'a time colon never triggers')
  assert.equal(detectCompletionToken('a:b'), null, 'a colon without preceding whitespace never triggers')
  // The slash-command charset is separate
  assert.deepEqual(detectCompletionToken('/arc'), { trigger: '/', query: 'arc', tokenStart: 0 })
  assert.equal(detectCompletionToken('a/b'), null, 'a mid-path slash never triggers a command')
})

test('replaceTriggerToken: replaces only the pre-caret trigger token, keeping surrounding text', () => {
  // Caret 5 (after 旧, before the space): the token @旧 is replaced; the text after it (including the original space) stays verbatim
  assert.deepEqual(replaceTriggerToken('前缀 @旧 中缀 后缀', 5, '@新引用 '), {
    next: '前缀 @新引用  中缀 后缀',
    nextCaret: 8,
  })
  assert.deepEqual(replaceTriggerToken('#tag', 4, '#new-tag '), { next: '#new-tag ', nextCaret: 9 })
  // Chinese tokens replace as a whole too: 看=0 ␠=1 @=2 中=3 文=4, caret 5
  assert.deepEqual(replaceTriggerToken('看 @中文 呀', 5, '@文档 '), { next: '看 @文档  呀', nextCaret: 6 })
})

test('completersForTrigger: trigger + scope filtering with stable priority desc', () => {
  const mk = (pluginId: string, spec: Record<string, unknown>): PluginUiContribution => ({
    pluginId,
    surface: 'composer.completer',
    spec: { id: `c-${pluginId}`, label: `源 ${pluginId}`, trigger: '@', source: { kind: 'doc', name: 'd', itemsField: 'items' }, ...spec },
  })
  const conv: ConversationSummary = {
    id: 1, title: 't', profileId: 'coder', tags: ['worker'], cwd: '/w', model: 'p/m',
    thinkingLevel: 'off', status: 'idle', stateChangeSeq: 1, completionSeq: 0,
    unread: false, pinned: false, pendingAskCount: 0, createdAt: 0, updatedAt: 0,
  }
  const grouped = groupUiContributions([
    mk('p1', {}),
    mk('p2', { trigger: '#', priority: 5 }),
    mk('p3', { priority: 10 }),
    mk('p4', { scope: { tags: ['other'] } }),
    mk('p5', { priority: 10 }),
  ])
  const at = completersForTrigger(grouped.composerCompleters, '@', conv)
  assert.deepEqual(at.map((c) => c.pluginId), ['p3', 'p5', 'p1'], 'stable priority desc; scope misses removed')
  assert.deepEqual(completersForTrigger(grouped.composerCompleters, '#', conv).map((c) => c.pluginId), ['p2'])
  assert.deepEqual(completersForTrigger(grouped.composerCompleters, ':', conv), [], 'unregistered sources stay inactive')

  const standbyGrouped = groupUiContributions([
    mk('p-coder', { scope: { profileIds: ['coder'] } }),
    mk('p-any', {}),
  ])
  assert.deepEqual(
    completersForTrigger(standbyGrouped.composerCompleters, '@', undefined, {
      profileId: 'coder',
      tags: [],
      ownedBy: 'human',
    }).map((c) => c.pluginId),
    ['p-coder', 'p-any'],
    'standby scopeTarget matches scoped completers when conversation is undefined',
  )
  assert.deepEqual(
    completersForTrigger(standbyGrouped.composerCompleters, '@', undefined, {
      profileId: 'assistant',
      tags: [],
      ownedBy: 'human',
    }).map((c) => c.pluginId),
    ['p-any'],
  )
})

test('extract/parse: per-item boundary validation; invalid items dropped with diagnostics', () => {
  const good = { id: 'a', label: 'A', insertText: 'x' }
  const doc = extractCompletionItems({ items: [good, { id: '', label: 'B', insertText: 'y' }, null, { id: 'c', label: 'C', insertText: 'z', hint: 1 }] }, 'items', enT)
  assert.equal(doc.items!.length, 1)
  assert.equal(doc.items![0]!.id, 'a')
  assert.match(doc.error!, /3 invalid candidates dropped/)
  assert.equal(extractCompletionItems({ nope: [] }, 'items', enT).error !== undefined, true, 'a missing array field diagnoses explicitly')
  assert.equal(extractCompletionItems(undefined, 'items', enT).items, null, 'not-loaded is not an error')
  const action = parseCompletionActionResult({ items: [good, 'bad'] }, enT)
  assert.equal(action.items!.length, 1)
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
  const profileAware: ActionManifest = {
    pluginId: 'builtin:mentions',
    id: 'list_mentionable',
    description: '',
    idempotent: true,
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' }, conversationId: { type: 'number' }, profileId: { type: 'string' } },
      additionalProperties: false,
    },
    outputSchema: {},
  }
  const queryOnly: ActionManifest = {
    pluginId: 'p1',
    id: 'search',
    description: '',
    idempotent: true,
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, additionalProperties: false },
    outputSchema: {},
  }
  const convRequired: ActionManifest = {
    pluginId: 'p2',
    id: 'session_search',
    description: '',
    idempotent: true,
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, conversationId: { type: 'number' } }, required: ['conversationId'] },
    outputSchema: {},
  }

  assert.deepEqual(buildCompletionActionCall(profileAware, 'co', { conversationId: 7, profileId: 'assistant' }, enT), {
    input: { query: 'co', conversationId: 7 },
    conversationId: 7,
  })
  assert.deepEqual(buildCompletionActionCall(profileAware, 'co', { profileId: 'assistant' }, enT), {
    input: { query: 'co', profileId: 'assistant' },
  })
  assert.deepEqual(buildCompletionActionCall(queryOnly, 'hi', { profileId: 'assistant' }, enT), {
    input: { query: 'hi' },
  })
  const rejected = buildCompletionActionCall(convRequired, 'hi', { profileId: 'assistant' }, enT)
  assert.equal(rejected.input, null)
  assert.match(rejected.error!, /requires an existing conversation/)
})

test('merge/filter: plugin+source namespace dedupe, cap truncation, whitespace AND filtering', () => {
  const item = (id: string, label: string): { id: string; label: string; insertText: string } => ({ id, label, insertText: id })
  const merged = mergeCompletionItems([
    { pluginId: 'host', items: [item('a', '产物 A'), item('a', '产物 A 重复')] },
    { pluginId: 'p1', items: [item('a', '插件同 id 不去重')] },
  ])
  assert.equal(merged.items.length, 2, 'same id across plugins kept (namespace isolated); dedupe within a source')
  assert.equal(merged.items.filter((m) => m.key === `host\u0000a`).length, 1, 'dedupe within a source')
  const big = mergeCompletionItems([{ pluginId: 'p', items: Array.from({ length: 130 }, (_, i) => item(`i${i}`, `候选 ${i}`)) }])
  assert.equal(big.items.length, 100)
  assert.equal(big.truncated, true)
  assert.equal(big.total, 130)
  const filtered = filterByQuery([item('a', '部署 到 生产'), item('b', '部署')], '部署 生产')
  assert.deepEqual(filtered.map((f) => f.id), ['a'], 'whitespace-tokenized AND (Chinese)')
})

// ---------------------------------------------------------------------------
// Interaction: real mounted Composer
// ---------------------------------------------------------------------------

const { Composer } = await import('../src/conversation/Composer.js')

const conv = (id: number, tags: string[] = []): ConversationSummary => ({
  id, title: `会话 ${id}`, profileId: 'coder', tags, cwd: '/w', model: 'p/m',
  thinkingLevel: 'off', status: 'idle', stateChangeSeq: 1, completionSeq: 0,
  unread: false, pinned: false, pendingAskCount: 0, createdAt: 0, updatedAt: 0,
})

interface LocalMountOptions {
  ui?: PluginUiContribution[]
  actions?: ActionManifest[]
  artifacts?: ArtifactMetadata[]
  docs?: Record<string, unknown>
  invokePluginAction?: (pluginId: string, actionId: string, input: unknown, conversationId?: number) => Promise<unknown>
}

const artFixture = (id: string, name: string, mimeType: string, size: number): ArtifactMetadata => ({
  id,
  conversationId: 0,
  kind: 'upload',
  name,
  path: `artifacts/0/${name}`,
  mimeType,
  size,
  createdAt: 1,
})

function makeStore(conversation: ConversationSummary, opts: LocalMountOptions = {}) {
  const actionCalls: Array<{ pluginId: string; actionId: string; input: unknown; conversationId?: number }> = []
  const store = makeTestStore({
    conversations: [conversation],
    conversationArtifacts: { [conversation.id]: opts.artifacts ?? [] },
    uiContributions: opts.ui ?? [],
    pluginDocs: opts.docs ?? {},
    actions: opts.actions ?? [],
    primaryTarget: { kind: 'conversation', conversationId: conversation.id },
  })
  ;(store.actions as unknown as { invokePluginAction: (pluginId: string, actionId: string, input: unknown, conversationId?: number) => Promise<unknown> }).invokePluginAction =
    opts.invokePluginAction ?? (async (pluginId: string, actionId: string, input: unknown, conversationId?: number) => {
      actionCalls.push({ pluginId, actionId, input, conversationId })
      return { items: [] }
    })
  return {
    store,
    get notices() {
      return store.getNotices()
    },
    actionCalls,
  }
}

async function mount(conversation: ConversationSummary, opts: LocalMountOptions) {
  const made = makeStore(conversation, opts)
  const host = document.createElement('div')
  document.body.appendChild(host)
  let root: ReturnType<typeof createRoot> | undefined
  const render = (p: { text: string; tick: number; onlyIfEmpty?: boolean; entryId?: number; references?: Array<{ provider: string; id: string; label: string; hint?: string; icon?: string; target?: string }> } | null): void => {
    root = root ?? createRoot(host)
    const r = root
    act(() => {
      r.render(
        React.createElement(
          HostStoreProviders,
          { value: made.store },
          React.createElement(Composer, { conversation, prefill: p }),
        ),
      )
    })
  }
  render(null)
  await waitForComposerEditor(host)
  const ta = (): HTMLElement => {
    const el = findVisibleComposerEditor(host)
    if (el === null) throw new Error('the composer editor must exist')
    return el
  }
  const type = async (text: string): Promise<void> => {
    await act(async () => { setComposerText(ta(), text) })
  }
  const key = async (k: string, init?: KeyboardEventInit): Promise<void> => {
    await act(async () => {
      ta().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init }))
    })
  }
  const completionPopover = (): HTMLElement | null => host.querySelector('.composer-completion-popover')
  const completionItems = (): HTMLElement[] => Array.from(host.querySelectorAll('.composer-completion-popover [role="option"]'))
  return {
    store: made.store,
    get notices() {
      return made.notices
    },
    actionCalls: made.actionCalls,
    host,
    type,
    key,
    ta,
    completionPopover,
    completionItems,
    rerenderPrefill: (p: { text: string; tick: number; onlyIfEmpty?: boolean; entryId?: number; references?: Array<{ provider: string; id: string; label: string; hint?: string; icon?: string; target?: string }> } | null) => { render(p) },
    unmount: () => {
      act(() => root?.unmount())
      host.remove()
    },
  }
}

const docCompleter = (pluginId: string, trigger: string, docName: string, extra: Record<string, unknown> = {}): PluginUiContribution => ({
  pluginId,
  surface: 'composer.completer',
  spec: { id: 'doc-c', label: `文档源 ${pluginId}`, trigger, source: { kind: 'doc', name: docName, itemsField: 'items' }, ...extra },
})

const actionCompleter = (pluginId: string, trigger: string, actionId: string, extra: Record<string, unknown> = {}): PluginUiContribution => ({
  pluginId,
  surface: 'composer.completer',
  spec: { id: 'act-c', label: `动作源 ${pluginId}`, trigger, source: { kind: 'action', actionId }, ...extra },
})

const manifest = (pluginId: string, id: string, idempotent = true): ActionManifest => ({
  pluginId, id, description: '', inputSchema: {}, outputSchema: {}, idempotent,
})

test('interaction: @ shows only plugin doc-source candidates, never host artifacts; picking keeps text and caret', async () => {
  const app = await mount(conv(1), {
    ui: [docCompleter('p1', '@', 'catalog')],
    docs: { 'p1/catalog': { items: [{ id: 'memory', label: '@记忆库', insertText: '@记忆库 ' }] } },
    artifacts: [artFixture('art-1', '报告.pdf', 'application/pdf', 1024)],
  })
  try {
    await app.type('请看 @')
    await act(async () => {})
    const items = app.completionItems()
    assert.equal(items.length, 1, '仅展示插件源候选')
    assert.doesNotMatch(app.completionPopover()!.textContent!, /报告\.pdf/)
    assert.match(app.completionPopover()!.textContent!, /记忆库/)
    // Pick the plugin candidate via keyboard: replaces only @; surrounding text stays
    await app.key('Enter')
    await act(async () => {})
    assert.equal(readComposerText(app.ta()), '请看 @记忆库 ')
    await act(async () => { appendComposerText(app.ta(), '!') })
    assert.equal(readComposerText(app.ta()), '请看 @记忆库 !', 'the caret lands after the inserted text')
    assert.ok(app.completionPopover() === null, 'the popover closes after picking')
  } finally {
    app.unmount()
  }
})

test('interaction: Enter with the @ popover open only picks the profile and keeps it in the textarea — no message sent', async () => {
  const originalSubmit = conversationsApi.submitInput
  let submitCalls = 0
  conversationsApi.submitInput = (async () => {
    submitCalls++
    return { id: 1, text: '', role: 'user', createdAt: Date.now() } as any
  }) as any
  const app = await mount(conv(1), {
    ui: [docCompleter('builtin:mentions', '@', 'profiles')],
    docs: { 'builtin:mentions/profiles': { items: [{ id: 'coder', label: '@coder · 程序员', insertText: '@coder ' }] } },
  })
  try {
    await app.type('@')
    await act(async () => {})
    assert.equal(app.completionItems().length, 1, '弹窗展示角色候选')
    assert.match(app.completionPopover()!.textContent!, /coder/)

    // Press Enter to confirm the profile candidate
    const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    let propagationStopped = false
    ev.stopPropagation = () => { propagationStopped = true }
    await act(async () => {
      app.ta().dispatchEvent(ev)
    })
    await act(async () => {})

    assert.equal(ev.defaultPrevented, true, 'Enter is intercepted by the popover')
    assert.equal(propagationStopped, true, 'propagation stops so the textarea never sees it and sends')
    assert.equal(submitCalls, 0, 'picking a profile never calls submitInput to send directly')
    assert.equal(readComposerText(app.ta()), '@coder ', '角色保留在文本框内')
    await act(async () => { appendComposerText(app.ta(), '!') })
    assert.equal(readComposerText(app.ta()), '@coder !', 'the caret lands after the profile text')
    assert.ok(app.completionPopover() === null, 'the popover is closed')

    // Only after typing the rest of the message and pressing Enter does the send actually fire
    await app.type('@coder 帮我看下代码')
    await act(async () => {})
    assert.ok(app.completionPopover() === null, 'the popover is no longer active')
    await act(async () => {
      const sendEv = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      app.ta().dispatchEvent(sendEv)
    })
    await act(async () => {})
    assert.equal(submitCalls, 1, 'Enter after normal input sends normally')
  } finally {
    conversationsApi.submitInput = originalSubmit
    app.unmount()
  }
})

test('regression: with conversation artifacts but no registered @ sources, no popover opens and Enter is not swallowed', async () => {
  const app = await mount(conv(10), {
    artifacts: [artFixture('art-1', '报告.pdf', 'application/pdf', 1024)],
  })
  try {
    await app.type('@')
    assert.ok(app.completionPopover() === null, 'no popover without registered sources')
    assert.equal(app.completionItems().length, 0, 'artifacts are not a built-in completion source')
    await app.type('@报告')
    assert.equal(app.completionItems().length, 0, 'searching never injects artifact candidates either')
    assert.equal(readComposerText(app.ta()), '@报告', 'the trigger and typed text stay')
    // Without sources Enter is not swallowed by a popover: it takes the send branch
    // (unconditional preventDefault); the popover-intercept path never preventDefaults and
    // the popover is not even mounted.
    await act(async () => {
      const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      app.ta().dispatchEvent(ev)
      assert.equal(ev.defaultPrevented, true, 'Enter takes the send branch instead of being swallowed by a popover')
    })
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
  } finally {
    app.unmount()
  }
})

test('interaction: # and : activate only registered sources; scope-missing sources never participate', async () => {
  const app = await mount(conv(2, ['worker']), {
    ui: [
      docCompleter('p1', '#', 'tags', { scope: { tags: ['worker'] } }),
      docCompleter('p2', ':', 'cmds', { scope: { tags: ['other'] } }),
    ],
    docs: {
      'p1/tags': { items: [{ id: 'bug', label: '#缺陷', insertText: '#缺陷 ' }] },
      'p2/cmds': { items: [{ id: 'run', label: ':运行', insertText: ':运行 ' }] },
    },
  })
  try {
    await app.type('#')
    await act(async () => {})
    assert.match(app.completionPopover()!.textContent!, /缺陷/, 'the scope-matching # source appears')
    await app.key('Escape')
    await app.type(':')
    await act(async () => {})
    assert.ok(app.completionPopover() === null, 'no registered : source after the scope miss, so no popover')
  } finally {
    app.unmount()
  }
})

test('interaction: action sources pass the real conversationId + manifest verification (unregistered/non-idempotent rejected and distinguishable)', async () => {
  const app = await mount(conv(3), {
    ui: [actionCompleter('p1', '@', 'search'), actionCompleter('p2', '#', 'mutate')],
    actions: [manifest('p1', 'search', true), manifest('p2', 'mutate', false)],
    invokePluginAction: async (pluginId, actionId, input, conversationId) => {
      app.actionCalls.push({ pluginId, actionId, input, conversationId })
      assert.equal(conversationId, 3, 'the real conversation id must ride along')
      assert.deepEqual(input, { query: '', conversationId: 3 }, 'the query body carries the real conversation id; no fabricated nodeId/cwd')
      return { items: [{ id: 'hit', label: '@命中', insertText: '@命中 ' }] }
    },
  })
  try {
    await app.type('@')
    await act(async () => { await new Promise((r) => setTimeout(r, 220)) })
    assert.equal(app.actionCalls.length, 1, 'only manifest-verified sources issue calls')
    assert.equal(app.actionCalls[0]!.pluginId, 'p1')
    assert.match(app.completionPopover()!.textContent!, /命中/)
    await app.key('Escape')
    await app.type('#')
    await act(async () => {})
    assert.match(app.completionPopover()!.textContent!, /idempotent/, 'the non-idempotent action is rejected with a visible diagnosis')
    assert.equal(app.actionCalls.length, 1, 'no new calls issued')
  } finally {
    app.unmount()
  }
})

test('interaction: request race — a late response after switching conversations never restores the popover', async () => {
  let release: ((v: unknown) => void) | undefined
  const app = await mount(conv(4), {
    ui: [actionCompleter('p1', '@', 'search')],
    actions: [manifest('p1', 'search')],
    invokePluginAction: () => new Promise((resolve) => { release = resolve }),
  })
  try {
    await app.type('@')
    await act(async () => { await new Promise((r) => setTimeout(r, 200)) })
    assert.equal(app.completionPopover() !== null, true, 'the popover exists while the request is in flight (loading)')
    // Simulate the popover closing (equivalent to the generation advance after switching
    // conversations / disabling a source) before the response arrives
    await app.key('Escape')
    release?.({ items: [{ id: 'late', label: '@晚到', insertText: '@晚到 ' }] })
    await act(async () => { await new Promise((r) => setTimeout(r, 30)) })
    const popover = app.completionPopover()
    assert.ok(popover === null, 'the late response never restores the popover')
    assert.equal(readComposerText(app.ta()), '@', 'the draft is unaffected by the late response')
  } finally {
    app.unmount()
  }
})

test('interaction: with >15 candidates keyboard cycling stays within the visible set; the truncation hint shows', async () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ id: `i${i}`, label: `@候选${i}`, insertText: `@候选${i} ` }))
  const app = await mount(conv(5), {
    ui: [docCompleter('p1', '@', 'big')],
    docs: { 'p1/big': { items } },
  })
  try {
    await app.type('@')
    await act(async () => {})
    const visible = app.completionItems()
    assert.equal(visible.length, COMPLETION_VISIBLE_LIMIT, 'only 15 items shown')
    assert.match(app.completionPopover()!.textContent!, /showing the first 15/, 'the truncation hint is visible')
    // 16 consecutive ArrowDowns should wrap back to index 1 (15-item cycle); Enter picks a visible item
    for (let i = 0; i < COMPLETION_VISIBLE_LIMIT + 1; i++) await app.key('ArrowDown')
    await app.key('Enter')
    await act(async () => {})
    assert.equal(readComposerText(app.ta()), '@候选1 ', 'the keyboard index matches the visible candidates (cycling never escapes into invisible items)')
  } finally {
    app.unmount()
  }
})

test('interaction: grouped @ popover shows section headers, balanced 5/group quota, icons, and seamless cross-group keyboard nav', async () => {
  const makeItems = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: `${prefix}-${i}`,
      label: `${prefix}-${i}`,
      insertText: `@${prefix}-${i} `,
      icon: 'file-code',
    }))
  const app = await mount(conv(11), {
    ui: [
      docCompleter('p-roles', '@', 'roles', { id: 'roles', label: { en: 'Role Mentions', 'zh-CN': '点名角色' }, priority: 100 }),
      docCompleter('p-docs', '@', 'docs', { id: 'docs', label: { en: 'Docs', 'zh-CN': '文档库' }, priority: 80 }),
      docCompleter('p-files', '@', 'files', { id: 'files', label: { en: 'Workspace Files', 'zh-CN': '工作区文件' }, priority: 60 }),
    ],
    docs: {
      'p-roles/roles': { items: makeItems('role', 7) },
      'p-docs/docs': { items: makeItems('doc', 7) },
      'p-files/files': { items: makeItems('file', 7) },
    },
  })
  try {
    await app.type('@')
    await act(async () => {})
    const headers = [...app.completionPopover()!.querySelectorAll('.composer-completion-group-header')].map((el) => el.textContent?.trim())
    assert.deepEqual(headers, ['Role Mentions', 'Docs', 'Workspace Files'])
    const options = app.completionItems()
    assert.equal(options.length, 15, 'balanced 5+5+5 = 15 items across all 3 groups')
    assert.ok(options[0]!.querySelector('svg') !== null, 'each option renders a HelmxIcon svg')

    // ArrowDown 5 times crosses from Group 1 (0..4) into Group 2's first item (index 5 = doc-0)
    for (let i = 0; i < 5; i++) await app.key('ArrowDown')
    assert.equal(app.completionItems()[5]?.getAttribute('aria-selected'), 'true')
    await app.key('Enter')
    await act(async () => {})
    assert.equal(readComposerText(app.ta()), '@doc-0 ')
  } finally {
    app.unmount()
  }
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
  const app = await mount(conv(12), {
    ui: [docCompleter('p-refs', '@', 'refs', { id: 'refs', label: 'References', priority: 90 })],
    docs: {
      'p-refs/refs': {
        items: [
          { id: 'app', label: 'app.ts', insertText: '', hint: 'src/app.ts', icon: 'file-code', reference: wsRef },
          { id: 'intro', label: 'Intro Guide', insertText: '', hint: 'Docs · guides/intro.md', icon: 'book-open', reference: pluginRef },
        ],
      },
    },
  })
  const previewCalls: Array<Record<string, unknown>> = []
  const openTargetCalls: Array<{ target: unknown; opts: unknown }> = []
  ;(app.store.actions as unknown as { openFilePreview: (req: Record<string, unknown>) => void }).openFilePreview = (req) => {
    previewCalls.push(req)
  }
  ;(app.store.actions as unknown as { openTarget: (target: unknown, opts?: unknown) => void }).openTarget = (target, opts) => {
    openTargetCalls.push({ target, opts })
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
    return { submissionId: 'sub-1' } as any
  }) as any

  try {
    // 1. Type prose + @app -> pick strips @app while keeping prose intact and stages capsule
    await app.type('检查 @app')
    await act(async () => {})
    await app.key('Enter')
    await act(async () => {})
    assert.equal(readComposerText(app.ta()), '检查 ')
    let chips = [...app.host.querySelectorAll('.composer-attachments .composer-file-ref-chip')]
    assert.equal(chips.length, 1)
    assert.equal(chips[0]?.querySelector('.composer-file-ref-label')?.textContent, 'app.ts')
    assert.equal(chips[0]?.getAttribute('title'), 'app.ts — src/app.ts')

    // 2. Picking duplicate ref does not duplicate capsule
    await app.type('检查 @app')
    await act(async () => {})
    await app.key('Enter')
    await act(async () => {})
    assert.equal(app.host.querySelectorAll('.composer-file-ref-chip').length, 1)

    // 3. Stage second ref (plugin target) and clear prose to test empty-text send
    await app.type('@intro')
    await act(async () => {})
    await app.key('Enter')
    await act(async () => {})
    assert.equal(readComposerText(app.ta()), '')
    chips = [...app.host.querySelectorAll('.composer-attachments .composer-file-ref-chip')]
    assert.equal(chips.length, 2)

    // 4. Clicking workspace capsule calls openFilePreview; clicking plugin capsule calls openTarget(..., { split: true })
    await act(async () => {
      chips[0]!.querySelector<HTMLButtonElement>('button.composer-file-ref-preview')!.click()
    })
    assert.deepEqual(previewCalls[0], { conversationId: 12, path: 'src/app.ts', startLine: 10, endLine: 20 })

    await act(async () => {
      chips[1]!.querySelector<HTMLButtonElement>('button.composer-file-ref-preview')!.click()
    })
    assert.deepEqual(openTargetCalls[0], {
      target: 'screen:plugin:docs/view?path=guides%2Fintro.md',
      opts: { split: true },
    })

    // 5. Failed send with empty text + references restores staged references
    failNextSubmit = true
    const sendBtn = app.host.querySelector<HTMLButtonElement>('button.btn-send')!
    assert.equal(sendBtn.disabled, false, 'send button enabled with empty text when references are staged')
    await act(async () => {
      sendBtn.click()
    })
    await act(async () => {})
    assert.equal(submittedBodies.length, 1)
    assert.equal(submittedBodies[0]?.text, '')
    assert.deepEqual(submittedBodies[0]?.references, [wsRef, pluginRef])
    assert.equal(app.host.querySelectorAll('.composer-file-ref-chip').length, 2, 'failed send restores references')

    // 6. Successful send clears staged references
    await act(async () => {
      sendBtn.click()
    })
    await act(async () => {})
    assert.equal(submittedBodies.length, 2)
    assert.equal(app.host.querySelectorAll('.composer-file-ref-chip').length, 0, 'successful send clears references')

    // 7. History edit prefill restores references into staged capsules
    app.rerenderPrefill({ text: '编辑正文', entryId: 55, references: [wsRef], tick: 1 })
    await act(async () => {})
    assert.equal(readComposerText(app.ta()), '编辑正文')
    const restoredChips = [...app.host.querySelectorAll('.composer-attachments .composer-file-ref-chip')]
    assert.equal(restoredChips.length, 1)
    assert.equal(restoredChips[0]?.querySelector('.composer-file-ref-label')?.textContent, 'app.ts')

    // 8. ArrowUp queued input withdraw restores queued references into staged capsules
    const cancelBtn = app.host.querySelector<HTMLButtonElement>('.composer-edit-cancel')!
    await act(async () => {
      cancelBtn.click()
    })
    await act(async () => {})
    assert.equal(app.host.querySelectorAll('.composer-file-ref-chip').length, 0)

    const origWithdraw = conversationsApi.withdraw
    const origGetLive = app.store.getConversationLive
    conversationsApi.withdraw = (async () => ({ status: 'withdrawn' as const })) as typeof conversationsApi.withdraw
    app.store.getConversationLive = ((id: number) =>
      id === 12
        ? {
            queuedInputs: [
              {
                id: 'q-1',
                submissionId: 'sub-q1',
                text: '排队消息',
                origin: 'human' as const,
                mode: 'followUp' as const,
                createdAt: 2000,
                references: [pluginRef],
              },
            ],
            tools: [],
          }
        : origGetLive(id)) as typeof app.store.getConversationLive
    try {
      await act(async () => {
        app.ta().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
      })
      await act(async () => {})
      assert.equal(readComposerText(app.ta()), '排队消息')
      const queuedChips = [...app.host.querySelectorAll('.composer-attachments .composer-file-ref-chip')]
      assert.equal(queuedChips.length, 1)
      assert.equal(queuedChips[0]?.querySelector('.composer-file-ref-label')?.textContent, 'Intro Guide')
    } finally {
      conversationsApi.withdraw = origWithdraw
      app.store.getConversationLive = origGetLive
    }
  } finally {
    conversationsApi.submitInput = origSubmit
    app.unmount()
  }
})

test('interaction: Enter during IME composing picks no candidate and submits no draft', async () => {
  const app = await mount(conv(6), {
    ui: [docCompleter('p1', '@', 'd')],
    docs: { 'p1/d': { items: [{ id: 'x', label: '@中文', insertText: '@中文 ' }] } },
  })
  try {
    await app.type('@')
    await act(async () => {})
    await act(async () => {
      app.ta().dispatchEvent(new Event('compositionstart', { bubbles: true }))
      app.ta().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }))
      app.ta().dispatchEvent(new Event('compositionend', { bubbles: true }))
    })
    assert.equal(readComposerText(app.ta()), '@', 'Enter while composing picks no candidate')
    assert.notEqual(app.completionPopover(), null, 'the popover stays')
  } finally {
    app.unmount()
  }
})

test('interaction: mid-caret trigger — replaces the pre-caret token; post-caret text never moves', async () => {
  const app = await mount(conv(7), {
    ui: [docCompleter('p1', '#', 'd')],
    docs: { 'p1/d': { items: [{ id: 'x', label: '#词语', insertText: '#词语 ' }] } },
  })
  try {
    // Real editing path: type the full draft first, then select mid-token text and append input (the caret naturally lands inside the token)
    await app.type('#旧 后面的')
    await act(async () => {
      const ta = app.ta()
      setComposerSelection(ta, 1, 2)
      appendComposerText(ta, '词')
    })
    await act(async () => {})
    assert.equal(readComposerText(app.ta()), '#词 后面的')
    assert.equal(app.completionPopover() !== null, true, 'the popover activates while the caret sits inside the # trigger word')
    await app.key('Enter')
    await act(async () => {})
    assert.equal(readComposerText(app.ta()), '#词语  后面的', 'only the pre-caret token is replaced; the text after it stays')
  } finally {
    app.unmount()
  }
})

test('interaction: prefill.onlyIfEmpty refuses with a warning on a non-empty draft; prefills normally when idle', async () => {
  const app = await mount(conv(8), {})
  try {
    await app.type('正在编辑的草稿')
    app.rerenderPrefill({ text: '引导词', tick: 1, onlyIfEmpty: true })
    await act(async () => {})
    assert.equal(readComposerText(app.ta()), '正在编辑的草稿', 'the draft is unchanged')
    assert.ok(app.notices.some((n) => String(n.title).includes('Handle the current draft before picking a starter')), 'the warning notice is visible')
    // After clearing the draft, prefill is allowed
    await app.type('')
    app.rerenderPrefill({ text: '引导词', tick: 2, onlyIfEmpty: true })
    await act(async () => {})
    assert.equal(readComposerText(app.ta()), '引导词', 'the idle draft prefills successfully')
    // Default (onlyIfEmpty omitted): the existing editing behavior is unchanged — direct overwrite
    app.rerenderPrefill({ text: 'Edit and resend', tick: 3 })
    await act(async () => {})
    assert.equal(readComposerText(app.ta()), 'Edit and resend')
  } finally {
    app.unmount()
  }
})

test('regression: the three-source slash command & skill popover is unaffected', async () => {
  const app = await mount(conv(9), {})
  try {
    await app.type('/')
    await act(async () => {})
    const slash = app.host.querySelector('.composer-popover')
    assert.ok(slash !== null, 'the slash popover still renders')
    assert.match(slash!.textContent!, /\/new/)
    assert.match(slash!.textContent!, /\/compact/)
    await app.key('Escape')
    assert.ok(app.host.querySelector('.composer-popover') === null)
  } finally {
    app.unmount()
  }
})

// ---------------------------------------------------------------------------
// CSS cascade regression
// ---------------------------------------------------------------------------

test('CSS 回归：Radix Popper wrapper 是 0×0 的 fixed 盒，命令/补全浮层不得沿用基类的绝对定位与百分比宽度（否则塌缩成 10px 细条）', () => {
  // Regression background: CommandPopover / CompletionPopover render through Radix PopoverContent (non-portalled),
  // so they live inside `[data-radix-popper-content-wrapper]` (position: fixed, 0×0). The `.composer-popover` base
  // class is designed for the old inline-in-.composer-box layout (position: absolute + width relative to 100%);
  // inside the wrapper the percentages resolve against 0 and only padding + border remain. Class-name assertions
  // cannot catch it: verify the computed style from the real stylesheet cascade.
  const style = document.createElement('style')
  style.textContent = readHostStyles()
  document.head.appendChild(style)

  const wrapper = document.createElement('div')
  wrapper.setAttribute('data-radix-popper-content-wrapper', '')
  const completion = document.createElement('div')
  completion.className = 'helmx-popover-content composer-popover composer-completion-popover'
  const model = document.createElement('div')
  model.className = 'helmx-popover-content composer-popover composer-model-popover'
  const standby = document.createElement('div')
  standby.className = 'helmx-popover-content composer-popover agent-standby-profile-popover'
  // Same wrapper, base class only: proves the completion rule actually overrides the base percentage width
  const baseOnly = document.createElement('div')
  baseOnly.className = 'helmx-popover-content composer-popover'
  wrapper.append(completion, model, standby, baseOnly)
  document.body.appendChild(wrapper)
  // happy-dom resolves vw against its viewport (e.g. calc(1024px - 16px)), so compare against a reference
  // element carrying the expected declaration inline instead of a literal string
  const expectedMaxWidth = document.createElement('div')
  expectedMaxWidth.style.maxWidth = 'calc(100vw - 16px)'
  document.body.appendChild(expectedMaxWidth)
  try {
    const completionStyle = getComputedStyle(completion)
    assert.equal(completionStyle.position, 'static', 'the completion popover must be in-flow inside the Popper wrapper (absolute positioning does not size the 0×0 wrapper)')
    assert.equal(completionStyle.maxWidth, getComputedStyle(expectedMaxWidth).maxWidth, 'max-width must use the viewport basis calc(100vw - 16px); the base calc(100% - 12px) resolves to 0 inside the wrapper')
    assert.ok(completionStyle.maxWidth !== getComputedStyle(baseOnly).maxWidth, 'the completion popover must not inherit the base percentage max-width')
    assert.equal(getComputedStyle(model).position, 'static', 'the model picker reset still holds after generalizing the rule to the .composer-popover base class')
    assert.equal(getComputedStyle(standby).position, 'static', 'the standby profile popover reset still holds after generalizing the rule to the .composer-popover base class')

    const dropdown = document.createElement('div')
    dropdown.className = 'helmx-dropdown-content'
    document.body.appendChild(dropdown)
    try {
      const dropdownStyle = getComputedStyle(dropdown)
      assert.equal(dropdownStyle.overflowY, 'auto', '.helmx-dropdown-content clamps viewport overflow with overflow-y: auto')
    } finally {
      dropdown.remove()
    }
  } finally {
    wrapper.remove()
    expectedMaxWidth.remove()
    style.remove()
  }
})

test('CommandPopover renders >12 items (25) with keyboard nav past index 12 and caps at 100 with tooManyTitle', async () => {
  const anchor = document.createElement('div')
  document.body.appendChild(anchor)
  const anchorRef = { current: anchor }
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const picked: string[] = []
  let closed = 0

  const makeSlashItems = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: `item-${i}`,
      label: `/cmd-${i}`,
      apply: `/cmd-${i}`,
    }))

  try {
    // 1. 25 items: all 25 render (not truncated at 12), and ArrowDown past index 12 selects index 15.
    await act(async () => {
      root.render(
        React.createElement(
          HostStoreProviders,
          { value: makeTestStore({ locale: 'en' }) },
          React.createElement(CommandPopover, {
            query: '',
            slashItems: makeSlashItems(25),
            onPick: (apply) => picked.push(apply),
            onClose: () => {
              closed += 1
            },
            anchorRef,
          }),
        ),
      )
    })

    const options25 = [...document.body.querySelectorAll<HTMLElement>('.composer-completion-popover [role="option"]')]
    assert.equal(options25.length, 25, 'renders all 25 slash items without truncating at 12')
    assert.ok(document.body.querySelector('.composer-completion-popover [role="status"]') === null, 'no truncation status for 25 items')

    for (let i = 0; i < 15; i++) {
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
      })
    }
    const activeAfter15 = document.body.querySelectorAll<HTMLElement>('.composer-completion-popover [role="option"]')[15]
    assert.equal(activeAfter15?.getAttribute('aria-selected'), 'true', 'keyboard navigation advances past index 12 to index 15')

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    assert.deepEqual(picked, ['/cmd-15'])

    // 2. 105 items: caps visible list at 100 and displays tooManyTitle status.
    await act(async () => {
      root.render(
        React.createElement(
          HostStoreProviders,
          { value: makeTestStore({ locale: 'en' }) },
          React.createElement(CommandPopover, {
            query: '',
            slashItems: makeSlashItems(105),
            onPick: (apply) => picked.push(apply),
            onClose: () => {
              closed += 1
            },
            anchorRef,
          }),
        ),
      )
    })

    const options105 = [...document.body.querySelectorAll<HTMLElement>('.composer-completion-popover [role="option"]')]
    assert.equal(options105.length, 100, 'caps visible slash items at 100')
    const statusEl = document.body.querySelector<HTMLElement>('.composer-completion-popover [role="status"]')
    assert.ok(statusEl !== null, 'renders tooManyTitle truncation status when > 100 items')
    assert.match(statusEl.textContent ?? '', /showing the first 100/)
    assert.equal(closed, 0)
  } finally {
    await act(async () => {
      root.unmount()
    })
    host.remove()
    anchor.remove()
  }
})

test('P3-2：CommandPopover 在 anchorRef.current 为空时不渲染内容且不拦截捕获阶段键盘事件', async () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const picked: string[] = []
  let closed = 0
  const emptyAnchorRef = { current: null as HTMLElement | null }
  try {
    await act(async () => {
      root.render(
        React.createElement(
          HostStoreProviders,
          { value: makeTestStore() },
          React.createElement(CommandPopover, {
            query: '',
            onPick: (apply) => picked.push(apply),
            onClose: () => {
              closed += 1
            },
            anchorRef: emptyAnchorRef,
          }),
        ),
      )
    })
    assert.equal(host.innerHTML, '', '无锚点时不渲染内联回退浮层')
    assert.ok(document.body.querySelector('.composer-popover') === null)

    let windowArrowReached = false
    const observer = (ev: KeyboardEvent) => {
      if (ev.key === 'ArrowDown') windowArrowReached = true
    }
    window.addEventListener('keydown', observer)
    try {
      const ev = new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })
      window.dispatchEvent(ev)
      assert.equal(ev.defaultPrevented, false, '无锚点时不阻止键盘事件默认行为')
      assert.equal(windowArrowReached, true, '无锚点时不阻断键盘事件继续传递')
      const enterEv = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      window.dispatchEvent(enterEv)
      assert.equal(enterEv.defaultPrevented, false)
    } finally {
      window.removeEventListener('keydown', observer)
    }
    assert.deepEqual(picked, [])
    assert.equal(closed, 0)
  } finally {
    await act(async () => {
      root.unmount()
    })
    host.remove()
  }
})

// ---------------------------------------------------------------------------
// Shared @helmx/ui popover primitives (PopoverHeader / PopoverItem / LoadingState / EmptyState)
// ---------------------------------------------------------------------------

test('CommandPopover / CompletionPopover render through the shared PopoverHeader + PopoverItem primitives and keep keyboard pick, Esc close and state feedback', async () => {
  const anchor = document.createElement('div')
  document.body.appendChild(anchor)
  const anchorRef = { current: anchor }
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const picked: string[] = []
  const completed: string[] = []
  let closed = 0
  const press = async (key: string): Promise<void> => {
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    })
  }
  const snapshotOf = (patch: Partial<CompletionSourceSnapshot>): CompletionSourceSnapshot => ({
    hasSources: true,
    sourceCount: 1,
    items: [{ key: 'p1:alpha', item: { id: 'alpha', label: '@alpha', insertText: '@alpha ', hint: 'memory' } }],
    // `groups: undefined` exercises the flat `items` path; `[]` would mean "no groups".
    groups: undefined,
    total: 1,
    truncated: false,
    loading: false,
    errors: [],
    ...patch,
  })
  const renderCompletion = async (snapshot: CompletionSourceSnapshot): Promise<void> => {
    await act(async () => {
      root.render(
        React.createElement(
          HostStoreProviders,
          { value: makeTestStore({ locale: 'en' }) },
          React.createElement(CompletionPopover, {
            open: true,
            trigger: '@',
            snapshot,
            onPick: (item) => completed.push(item.item.insertText),
            onClose: () => {
              closed += 1
            },
            anchorRef,
          }),
        ),
      )
    })
  }

  try {
    // 1. Slash popover: header = PopoverHeader (trailing Kbd hint), rows = PopoverItem <button class="popover-item">.
    await act(async () => {
      root.render(
        React.createElement(
          HostStoreProviders,
          { value: makeTestStore({ locale: 'en' }) },
          React.createElement(CommandPopover, {
            query: '',
            slashItems: [
              { id: '/alpha', label: '/alpha', hint: 'Run alpha', badge: 'plugin', apply: '/alpha' },
              { id: '/beta', label: '/beta', apply: '/beta' },
            ],
            onPick: (apply) => picked.push(apply),
            onClose: () => {
              closed += 1
            },
            anchorRef,
          }),
        ),
      )
    })
    const slashLayer = document.body.querySelector<HTMLElement>('.helmx-popover-content.composer-popover')
    assert.ok(slashLayer !== null, 'renders on the shared popover surface')
    const slashHeader = slashLayer.firstElementChild as HTMLElement | null
    assert.ok(slashHeader?.classList.contains('popover-header') === true, 'header is the shared PopoverHeader')
    assert.ok(slashHeader.querySelector('.popover-header-trailing .helmx-kbd') !== null, 'PopoverHeader trailing slot keeps the Kbd hint')
    assert.equal(slashHeader.querySelector('.popover-header-trailing')?.textContent, enT('composer.kbd.navConfirmClose'))
    const slashOptions = [...slashLayer.querySelectorAll<HTMLButtonElement>('[role="option"]')]
    assert.equal(slashOptions.length, 2)
    assert.ok(slashOptions.every((el) => el.tagName === 'BUTTON' && el.classList.contains('popover-item')), 'rows are PopoverItem buttons')
    assert.equal(slashOptions[0]!.dataset.active, 'true', 'PopoverItem marks the highlighted row via popover-item-active / data-active')
    assert.ok(slashOptions[0]!.classList.contains('popover-item-active'))
    assert.ok(slashOptions[0]!.querySelector('.popover-item-leading .popover-item-badge') !== null, 'business badge slot survives inside PopoverItem')
    assert.equal(slashOptions[0]!.querySelector('.popover-item-meta')?.textContent, 'Run alpha', 'business hint slot survives inside PopoverItem')
    assert.ok(slashLayer.querySelector('button.popover-item > button') === null, 'no nested interactive elements')
    await press('ArrowDown')
    assert.equal(slashOptions[1]!.dataset.active, 'true', 'ArrowDown moves the highlight')
    assert.equal(slashOptions[0]!.dataset.active, undefined)
    await press('Enter')
    assert.deepEqual(picked, ['/beta'], 'Enter picks the highlighted PopoverItem')
    await press('Escape')
    assert.equal(closed, 1, 'Esc closes the slash popover')
    await act(async () => {
      root.render(React.createElement('div'))
    })

    // 2. Completion popover: same public structure, ArrowDown + Enter picks the candidate.
    await renderCompletion(snapshotOf({}))
    const atLayer = document.body.querySelector<HTMLElement>('.helmx-popover-content.composer-completion-popover')
    assert.ok(atLayer !== null)
    const atHeader = atLayer.firstElementChild as HTMLElement | null
    assert.ok(atHeader?.classList.contains('popover-header') === true, 'completion header is the shared PopoverHeader')
    assert.equal(atHeader.querySelector('.popover-header-trailing .helmx-kbd')?.textContent, enT('composer.kbd.navConfirmClose'))
    const atOptions = [...atLayer.querySelectorAll<HTMLButtonElement>('[role="option"]')]
    assert.equal(atOptions.length, 1)
    assert.ok(atOptions[0]!.classList.contains('popover-item'))
    assert.equal(atOptions[0]!.dataset.active, 'true')
    // The business icon class stays on the HelmxIcon <svg> itself (unchanged from the pre-primitive markup).
    assert.ok(atOptions[0]!.querySelector('svg.popover-item-icon') !== null, 'leading icon slot')
    assert.equal(atOptions[0]!.querySelector('.popover-item-meta')?.textContent, 'memory')
    await press('Enter')
    assert.deepEqual(completed, ['@alpha '])

    // 3. Loading / empty / error feedback: shared LoadingState + EmptyState (role=status) + explicit alert.
    await renderCompletion(snapshotOf({ loading: true, items: [], groups: [], total: 0 }))
    const loadingEl = document.body.querySelector<HTMLElement>('.composer-completion-popover .loading-state[role="status"]')
    assert.ok(loadingEl !== null, 'loading uses the shared LoadingState primitive')
    assert.match(loadingEl.textContent ?? '', /Querying candidates/)
    await renderCompletion(snapshotOf({ items: [], groups: [], total: 0 }))
    const emptyRow = document.body.querySelector<HTMLElement>('.composer-completion-popover [role="status"]')
    assert.ok(emptyRow !== null, 'empty state keeps role=status')
    assert.ok(emptyRow.querySelector('.empty-state .empty-state-title') !== null, 'empty uses the shared EmptyState primitive')
    assert.match(emptyRow.textContent ?? '', /No matching candidates/)
    await renderCompletion(snapshotOf({ items: [], groups: [], total: 0, errors: [{ source: 'p1', message: 'boom' }] }))
    const errorEl = document.body.querySelector<HTMLElement>('.composer-completion-popover [role="alert"].composer-completion-error')
    assert.ok(errorEl !== null, 'per-source errors stay an explicit alert')
    assert.match(errorEl.textContent ?? '', /boom/)
    await press('Escape')
    assert.equal(closed, 2, 'Esc closes the completion popover')
  } finally {
    await act(async () => {
      root.unmount()
    })
    host.remove()
    anchor.remove()
  }
})

test('CompletionPopover Tab confirmation, modifier-key pass-through (Alt+Arrow / Shift+Enter) on both popovers, and combobox ARIA on Composer textarea', async () => {
  const app = await mount(conv(2), {
    ui: [docCompleter('p1', '@', 'catalog')],
    docs: {
      'p1/catalog': {
        items: [
          { id: 'alpha', label: '@alpha', insertText: '@alpha ' },
          { id: 'beta', label: '@beta', insertText: '@beta ' },
        ],
      },
    },
  })
  try {
    const ta = app.ta()
    assert.equal(ta.getAttribute('role'), null, 'closed popover keeps plain textarea role')
    assert.equal(ta.getAttribute('aria-expanded'), null)

    // 1. Open @ completion popover: textarea exposes combobox + aria-controls + aria-activedescendant
    await app.type('@')
    await act(async () => {})
    const listbox = app.completionPopover()?.querySelector<HTMLElement>('[role="listbox"]') ?? null
    const options = app.completionItems()
    assert.ok(listbox !== null && listbox.id !== '')
    assert.equal(options.length, 2)
    assert.equal(ta.getAttribute('role'), 'combobox')
    assert.equal(ta.getAttribute('aria-expanded'), 'true')
    assert.equal(ta.getAttribute('aria-controls'), listbox.id)
    assert.equal(ta.getAttribute('aria-activedescendant'), options[0]!.id)

    // Modifier chords (Alt+ArrowDown, Shift+Enter) MUST NOT be hijacked by CompletionPopover
    for (const [keyName, init] of [
      ['ArrowDown', { altKey: true }],
      ['ArrowUp', { altKey: true }],
      ['Enter', { shiftKey: true }],
      ['Tab', { shiftKey: true }],
    ] as const) {
      let ev!: KeyboardEvent
      await act(async () => {
        ev = new KeyboardEvent('keydown', { key: keyName, bubbles: true, cancelable: true, ...init })
        ta.dispatchEvent(ev)
      })
      assert.equal(ev.defaultPrevented, false, `CompletionPopover must not hijack modifier ${keyName}`)
    }
    assert.equal(ta.getAttribute('aria-activedescendant'), options[0]!.id, 'active option unchanged by Alt+Arrow')

    // ArrowDown updates aria-activedescendant -> options[1], Tab confirms candidate
    await app.key('ArrowDown')
    assert.equal(ta.getAttribute('aria-activedescendant'), options[1]!.id)
    await app.key('Tab')
    await act(async () => {})
    assert.equal(readComposerText(ta), '@beta ', 'Tab confirms active CompletionPopover candidate')
    assert.equal(ta.getAttribute('role'), null, 'closing popover clears combobox attributes')
    assert.equal(ta.getAttribute('aria-activedescendant'), null)

    // 2. Open / CommandPopover: exposes combobox ARIA and ignores Alt+ArrowDown / Shift+Enter
    await app.type('/')
    await act(async () => {})
    const slashListbox = document.body.querySelector<HTMLElement>('.composer-completion-popover [role="listbox"]')
    const slashOptions = [...document.body.querySelectorAll<HTMLElement>('.composer-completion-popover [role="option"]')]
    assert.ok(slashListbox !== null && slashOptions.length >= 2)
    assert.equal(ta.getAttribute('role'), 'combobox')
    assert.equal(ta.getAttribute('aria-expanded'), 'true')
    assert.equal(ta.getAttribute('aria-controls'), slashListbox.id)
    assert.equal(ta.getAttribute('aria-activedescendant'), slashOptions[0]!.id)

    let altDown!: KeyboardEvent
    let shiftEnter!: KeyboardEvent
    await act(async () => {
      altDown = new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true })
      ta.dispatchEvent(altDown)
      shiftEnter = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true })
      ta.dispatchEvent(shiftEnter)
    })
    assert.equal(altDown.defaultPrevented, false, 'CommandPopover must not hijack Alt+ArrowDown')
    assert.equal(shiftEnter.defaultPrevented, false, 'CommandPopover must not hijack Shift+Enter')
    assert.equal(ta.getAttribute('aria-activedescendant'), slashOptions[0]!.id)
  } finally {
    app.unmount()
  }
})
