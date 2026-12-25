/**
 * ComposerController and plugin command derivation tests (real React DOM mount + intercepted fetch).
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ComposerController, ConversationSummary, PluginUiContribution } from '@helmx/protocol'
import { usePluginContext } from '@helmx/plugin-client'
import { seedPluginClientModule } from '../src/lib/plugin-client.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { busyEnterMode } from '../src/conversation/composer-model.js'
import {
  buildSlashMenuItems, commandActionPluginId, commandHint, commandsForConversation, executePluginSlashAction,
  insertAtCaret, isValidPluginSlash, matchPluginSlash, pluginSlashCommandsFor, removeTokenBeforeCaret, replaceSlashToken,
} from '../src/lib/commands-model.js'
import { findVisibleComposerEditor, readComposerText, setComposerSelection, setComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'
import { actKey, flushAct } from './helpers/dom-harness.js'
import { clickMenuItem } from './helpers/dom-interactions.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { deferred, makeConversation } from './helpers/fixtures.js'
import { withStoreRoot } from './helpers/host-store.js'
import { makeTestStore, stubStoreActions } from './helpers/store.js'

const { Composer } = await import('../src/conversation/Composer.js')

const conv = (id: number, tags: string[] = []): ConversationSummary =>
  makeConversation(id, { title: `会话 ${id}`, profileId: 'coder', tags, cwd: '/tmp', model: 'p/m', thinkingLevel: 'off', createdAt: 0, updatedAt: 0 })
const summary = (id: number, status: ConversationSummary['status'] = 'idle'): ConversationSummary => ({ ...conv(id), status })
const cmd = (pluginId: string, spec: Record<string, unknown>) => ({ pluginId, spec: { id: `cmd-${pluginId}`, title: `命令 ${pluginId}`, ...spec } })

test('commands-model & composer-model pure functions', async () => {
  for (const ok of ['archive', 'run-tests2', 'a:b_c-d']) assert.equal(isValidPluginSlash(ok), true)
  for (const bad of ['new', 'clear', 'compact', 'skill:foo', 'Archive', '', '/x']) assert.equal(isValidPluginSlash(bad), false)
  assert.deepEqual([busyEnterMode(false), busyEnterMode(true)], ['steer', 'followUp'])

  const commands = [
    cmd('p1', { slash: 'archive', actionId: 'archive' }), cmd('p1', { slash: 'noop' }), cmd('p2', { slash: 'archive', actionId: 'archive2' }),
    cmd('p3', { slash: 'worker-only', actionId: 'w', scope: { tags: ['worker'] } }), cmd('p4', { slash: 'new', actionId: 'x' }),
    cmd('builtin:plan', { id: 'toggle-plan', slash: 'plan', actionId: 'toggle', scope: { topLevelOnly: true, ownedBy: 'human' } }),
    cmd('builtin:title', { id: 'generate-title', slash: 'title', actionId: 'generate', scope: {} }),
  ]
  const slashes = (c?: ConversationSummary, opts?: Parameters<typeof pluginSlashCommandsFor>[2]) => pluginSlashCommandsFor(commands, c, opts).map((x) => x.spec.slash)
  assert.deepEqual([slashes(conv(1)), slashes(conv(2, ['worker'])), slashes({ ...conv(3), parentConversationId: 1 }), slashes({ ...conv(4), ownedBy: 'helmx' }), slashes(undefined)],
    [['archive', 'plan', 'title'], ['archive', 'worker-only', 'plan', 'title'], ['archive', 'title'], ['archive', 'title'], ['archive']])
  assert.deepEqual(slashes(undefined, { standbyTarget: { profileId: 'assistant', tags: [], ownedBy: 'human', model: 'openai/gpt-5' }, hasLocalHandler: (p, id) => p === 'builtin:plan' && id === 'toggle-plan' }), ['archive', 'plan'])
  assert.deepEqual(slashes(undefined, { standbyTarget: { profileId: 'assistant', tags: [], ownedBy: 'human' }, hasLocalHandler: (p) => p === 'p3' }), ['archive'])

  const scoped = [cmd('p1', { slash: 'archive', actionId: 'archive' }), cmd('p3', { actionId: 'w', scope: { tags: ['worker'] } })]
  assert.deepEqual([commandsForConversation(scoped, conv(1)).length, commandsForConversation(scoped, conv(2, ['worker'])).length, commandsForConversation(scoped, undefined).length], [1, 2, 1])

  // buildSlashMenuItems, matchPluginSlash, caret edits, hints, LocalizedText
  const executed: string[] = []
  const items = buildSlashMenuItems(
    [{ id: 'review', name: '代码审查', description: `审查当前改动。\n逐文件核对 ${'x'.repeat(200)} 一致性` }, { id: 'bare', name: '裸技能' }],
    [cmd('p1', { slash: 'archive', actionId: 'archive', title: '归档' })], (c) => executed.push(c.pluginId), 'en',
  )
  assert.deepEqual(items.map((i) => i.id), ['/new', '/clear', '/compact', 'plugin:p1/cmd-p1', '/skill:review', '/skill:bare'])
  assert.deepEqual([items[3]!.label, items[3]!.apply], ['/archive', undefined]); items[3]!.run!(); assert.deepEqual(executed, ['p1'])
  assert.ok(items[4]!.hint!.startsWith('审查当前改动。 逐文件核对 x') && items[4]!.hint!.endsWith('…') && Array.from(items[4]!.hint!).length <= 120 && !items[4]!.hint!.includes('\n') && items[5]!.hint === '裸技能')

  const argItem = buildSlashMenuItems([], [cmd('p2', { slash: 'btw', acceptsArgs: true, argField: 'question', actionId: 'ask' })], () => {}, 'en').find((i) => i.id === 'plugin:p2/cmd-p2')
  assert.deepEqual([argItem?.label, argItem?.apply, argItem?.run], ['/btw', '/btw ', undefined])

  const mCmds = [cmd('p1', { slash: 'archive', actionId: 'archive' }), cmd('p2', { slash: 'btw', acceptsArgs: true, argField: 'question', actionId: 'ask' })]
  assert.deepEqual(matchPluginSlash('  /archive  ', mCmds), { cmd: mCmds[0], args: '' })
  assert.deepEqual(matchPluginSlash('/btw', mCmds), { cmd: mCmds[1], args: '' })
  assert.deepEqual(matchPluginSlash('  /btw  what is 2+2?  ', mCmds), { cmd: mCmds[1], args: 'what is 2+2?' })
  for (const miss of ['/archive extra', '/archivex', '/new']) assert.equal(matchPluginSlash(miss, mCmds), undefined)

  assert.deepEqual([insertAtCaret('hello', 5, '@a1 '), insertAtCaret('hello', 0, 'x'), insertAtCaret('hello', 99, '!'), insertAtCaret('hello', -3, '!')],
    [{ next: 'hello@a1 ', nextCaret: 9 }, { next: 'xhello', nextCaret: 1 }, { next: 'hello!', nextCaret: 6 }, { next: '!hello', nextCaret: 1 }])
  assert.deepEqual([removeTokenBeforeCaret('/ar rest', 3), removeTokenBeforeCaret('text /archi', 10), removeTokenBeforeCaret('plain', 5)],
    [{ next: ' rest', nextCaret: 0 }, { next: 'text i', nextCaret: 5 }, { next: 'plain', nextCaret: 5 }])
  assert.deepEqual([replaceSlashToken('/rev', 4, '/skill:review '), replaceSlashToken('请用 /rev 检查', 7, '/skill:review '), replaceSlashToken('plain', 5, '/new')],
    [{ next: '/skill:review ', nextCaret: 14 }, { next: '请用 /skill:review  检查', nextCaret: 17 }, { next: 'plain/new', nextCaret: 9 }])

  assert.deepEqual([commandActionPluginId(cmd('p1', { actionId: 'a' })), commandActionPluginId(cmd('p1', { actionId: 'a', actionPluginId: 'p2' }))], ['p1', 'p2'])
  const locSpec = { id: 'x', title: { en: 'Archive', 'zh-CN': '归档会话' }, description: { en: 'Archive the current conversation.', 'zh-CN': '归档当前会话。' }, actionId: 'archive' } as never
  assert.deepEqual([
    commandHint({ id: 'x', title: 't', description: '归档当前会话' } as never, 'p1', 'en'), commandHint({ id: 'x', title: 't', actionId: 'a' } as never, 'p1', 'en'),
    commandHint({ id: 'x', title: 't', actionId: 'a', actionPluginId: 'p2' } as never, 'p1', 'en'), commandHint({ id: 'x', title: 't' } as never, 'p1', 'en'),
    commandHint(locSpec, 'p1', 'zh-CN'), commandHint(locSpec, 'p1', 'en'), commandHint({ id: 'x', title: 't', description: { en: '' } } as never, 'p1', 'zh-CN'),
  ], ['归档当前会话', 'p1 / a', 'p2 / a', 'p1', '归档当前会话。', 'Archive the current conversation.', 'p1'])

  const zhItems = buildSlashMenuItems([], [cmd('p1', { slash: 'archive', actionId: 'archive', title: { en: 'Archive', 'zh-CN': '归档' }, description: { en: 'Archive it.', 'zh-CN': '归档它。' } }), cmd('p2', { slash: 'clean', actionId: 'clean', title: { en: 'Clean', 'zh-CN': '清理' } })], () => {}, 'zh-CN')
  assert.deepEqual(['/new', '/clear', '/compact', 'plugin:p1/cmd-p1', 'plugin:p2/cmd-p2'].map((id) => zhItems.find((i) => i.id === id)?.hint), ['开始新话题', '重置上下文', '精简上下文', '归档它。', '清理'])
  const enItems = buildSlashMenuItems([], [cmd('p2', { slash: 'clean', actionId: 'clean', title: { en: 'Clean', 'zh-CN': '清理' } })], () => {}, 'en')
  assert.deepEqual([enItems.find((i) => i.id === '/new')?.hint, enItems.find((i) => i.id === 'plugin:p2/cmd-p2')?.hint], ['Start new topic', 'Clean'])

  // executePluginSlashAction (en & zh-CN)
  const notices: Array<{ level: string; title: string; body?: string; target?: unknown }> = []
  const invoked: Array<{ pluginId: string; actionId: string; input?: unknown; conversationId?: number }> = []
  const invoke = async (pluginId: string, actionId: string, input: unknown, conversationId?: number) => { invoked.push({ pluginId, actionId, input, conversationId }); return { ok: true } }
  await executePluginSlashAction(cmd('p1', { slash: 'ping', title: '诊断', actionId: 'ping' }), { invokePluginAction: invoke, pushNotice: (n) => notices.push(n), locale: 'en' })
  await executePluginSlashAction(cmd('p2', { slash: 'btw', acceptsArgs: true, argField: 'question', actionId: 'ask', input: { source: 'slash' } }), { invokePluginAction: invoke, pushNotice: (n) => notices.push(n), locale: 'en', conversationId: 9, args: 'check lint' })
  assert.deepEqual(invoked, [{ pluginId: 'p1', actionId: 'ping', input: undefined, conversationId: undefined }, { pluginId: 'p2', actionId: 'ask', input: { source: 'slash', question: 'check lint' }, conversationId: 9 }])
  assert.deepEqual([notices[0]!.level, notices[0]!.target], ['success', undefined])
  await assert.rejects(executePluginSlashAction(cmd('p1', { slash: 'ping', title: '诊断', actionId: 'ping' }), { invokePluginAction: async () => { throw new Error('offline') }, pushNotice: (n) => notices.push(n), locale: 'en', conversationId: 7 }), /offline/)
  assert.ok(notices[2]!.level === 'error' && /\/ping/.test(notices[2]!.title))
  assert.deepEqual(notices[2]!.target, { kind: 'conversation', conversationId: 7 })

  const zhN: Array<{ level: string; title: string; body?: string }> = []
  const locPing = cmd('p3', { slash: 'ping', actionId: 'ping', title: { en: 'Ping', 'zh-CN': '探测' } })
  await executePluginSlashAction(locPing, { invokePluginAction: async () => undefined, pushNotice: (n) => zhN.push(n), locale: 'zh-CN' })
  assert.deepEqual([zhN[0]!.title, zhN[0]!.body], ['已执行 /ping · 探测', undefined])
  await assert.rejects(executePluginSlashAction(locPing, { invokePluginAction: async () => { throw new Error('down') }, pushNotice: (n) => zhN.push(n), locale: 'zh-CN' }), /down/)
  assert.deepEqual([zhN[1]!.level, zhN[1]!.title, zhN[1]!.body], ['error', '命令执行失败：/ping · 探测', 'down'])
})

interface CapturedRequest { method: string; path: string; body: Record<string, unknown> }
type SpyStore = HelmxExternalStore & { actionCalls: Array<{ pluginId: string; actionId: string; input: unknown; conversationId?: number }> }

function makeStore(conversation: ConversationSummary, ui: PluginUiContribution[] = []): SpyStore {
  const actionCalls: SpyStore['actionCalls'] = []
  return Object.assign(makeTestStore({
    conversations: [conversation], uiContributions: ui, primaryTarget: { kind: 'conversation', conversationId: conversation.id },
    actionOverrides: { invokePluginAction: async (pluginId, actionId, input, conversationId) => { actionCalls.push({ pluginId, actionId, input, conversationId }); return { ok: true } } },
  }), { actionCalls })
}

async function withComposer(
  conversation: ConversationSummary, ui: PluginUiContribution[],
  fn: (ctx: { host: HTMLElement; ta: HTMLElement; store: SpyStore; captured: CapturedRequest[]; okRef: { ok: boolean } }) => Promise<void>,
  initialOk = true,
) {
  const [captured, okRef, store] = [[] as CapturedRequest[], { ok: initialOk }, makeStore(conversation, ui)]
  await withFetchStub(async (input, init) => {
    const path = String(input)
    if (path.includes('/client.mjs')) return new Response('', { headers: { 'x-helmx-client-hash': 'seeded' } })
    if (path.startsWith('/api/skills/scoped/catalog')) return jsonOk({ nodeId: 'local', skills: [], shadowedNodeSkillIds: [] })
    captured.push({ method: String(init?.method ?? 'GET'), path, body: init?.body ? JSON.parse(String(init.body)) : {} })
    return okRef.ok ? jsonOk({ submissionId: 1 }, 202) : jsonOk({ error: { code: 'validation_error', message: '服务端拒绝' } }, 400)
  }, () => withStoreRoot(store, React.createElement(Composer, { conversation, prefill: null }), async ({ host }) => {
    await waitForComposerEditor(host)
    await fn({ host, ta: findVisibleComposerEditor(host)!, store, captured, okRef })
  }))
}

const typeDraft = (ta: HTMLElement, text: string) => act(async () => setComposerText(ta, text))
const pressEnter = (ta: HTMLElement, init?: KeyboardEventInit) => actKey(ta, 'Enter', init)
const archiveUi: PluginUiContribution[] = [
  { pluginId: 'p1', surface: 'commandPalette', spec: { id: 'arch', title: '归档当前会话', slash: 'archive', description: '归档并释放资源', actionId: 'archive', input: { mode: 'soft' }, icon: 'archive' } },
  { pluginId: 'p2', surface: 'commandPalette', spec: { id: 'cross', title: '跨插件路由命令', slash: 'cross-route', actionId: 'target-action', actionPluginId: 'p9' } },
]

test('interaction: submit, rollback, busy steer/followUp, /new /clear, unknown slash, popover & cross-plugin routing', async () => {
  await withComposer(summary(1, 'idle'), [], async ({ ta, captured }) => {
    await typeDraft(ta, '你好，世界'); await pressEnter(ta)
    assert.deepEqual(captured[0], { method: 'POST', path: '/api/conversations/1/input', body: { text: '你好，世界' } })
    assert.equal(readComposerText(ta), '')
  })
  await withComposer(summary(2, 'idle'), [], async ({ ta, captured }) => {
    await typeDraft(ta, '会失败的消息'); await pressEnter(ta); await flushAct()
    assert.ok(captured.length === 1 && readComposerText(ta) === '会失败的消息')
  }, false)
  await withComposer(summary(3, 'working'), [], async ({ ta, captured }) => {
    await typeDraft(ta, '插话'); await pressEnter(ta); assert.equal(captured[0]!.body.whenBusy, 'steer')
    await typeDraft(ta, '排队'); await pressEnter(ta, { metaKey: true }); assert.equal(captured[1]!.body.whenBusy, 'followUp')
  })
  await withComposer(summary(4, 'idle'), [], async ({ ta, captured }) => {
    await typeDraft(ta, '/new'); await pressEnter(ta); await flushAct(); assert.equal(readComposerText(ta), '/new')
    await pressEnter(ta); await flushAct(); assert.equal(captured.some((c) => c.path.endsWith('/input') || c.path.endsWith('/reset')), false)
    await typeDraft(ta, '/clear'); await pressEnter(ta); await flushAct(); await pressEnter(ta); await flushAct()
    assert.ok(captured.some((c) => c.path.endsWith('/reset')) && !captured.some((c) => c.path.endsWith('/input')))
    await typeDraft(ta, '/definitely-not-registered'); await pressEnter(ta); await flushAct(); await pressEnter(ta); await flushAct()
    assert.equal(captured.at(-1)!.body.text, '/definitely-not-registered')
  })

  const rStore = makeStore(summary(7, 'idle'), archiveUi)
  const cross = rStore.getGroupedUi().commands.find((c) => c.spec.id === 'cross')!
  await rStore.actions.invokePluginAction(commandActionPluginId(cross), cross.spec.actionId!, cross.spec.input, 7)
  assert.deepEqual(rStore.actionCalls[0], { pluginId: 'p9', actionId: 'target-action', input: undefined, conversationId: 7 })

  await withComposer(summary(6, 'idle'), archiveUi, async ({ host, ta, captured }) => {
    await typeDraft(ta, '/'); await flushAct()
    const pt = host.querySelector('.composer-popover')!.textContent!
    assert.ok(/\/archive/.test(pt) && /跨插件路由命令|\/cross-route/.test(pt))
    await typeDraft(ta, '/ar'); await flushAct(); assert.match(host.querySelector('.composer-popover')!.textContent!, /\/archive/)
    await typeDraft(ta, '/archive'); await pressEnter(ta); await flushAct(); assert.ok(host.querySelector('.composer-popover') === null)
    await pressEnter(ta); await flushAct()
    assert.ok(captured.filter((c) => c.path.endsWith('/input')).length === 0 && readComposerText(ta) === '')
  })
})

test('controller integration: setDraft+submit reject policy, failure rollback, explicit submit & selection insert', async () => {
  const runWithProbe = async (c: ConversationSummary, fn: (ctx: { ta: HTMLElement; controller: ComposerController; captured: CapturedRequest[]; okRef: { ok: boolean } }) => Promise<void>, ok = true) => {
    let ctrl!: ComposerController
    seedPluginClientModule('test:controller', 'probe.tsx', { Probe: (p: { composer: ComposerController }) => { ctrl = usePluginContext().composer!; assert.equal(ctrl, p.composer); return React.createElement('span', null, 'probe') } })
    await withComposer(c, [{ pluginId: 'test:controller', surface: 'plugin.slot', spec: { id: 'probe', target: 'builtin:composer/dock', client: { module: 'probe.tsx', export: 'Probe' } } }], (ctx) => fn({ ...ctx, controller: ctrl }), ok)
  }

  await runWithProbe(summary(31, 'working'), async ({ controller, captured }) => {
    await act(async () => { controller.setDraft('立即提交的新草稿'); assert.equal(controller.draft, '立即提交的新草稿'); await controller.submit(undefined, { whenBusy: 'reject' }) })
    assert.deepEqual([captured.length, captured[0]!.body.text, captured[0]!.body.whenBusy], [1, '立即提交的新草稿', 'reject'])
  })
  await runWithProbe(summary(32), async ({ ta, controller, captured, okRef }) => {
    await act(async () => { controller.setDraft('abcdef'); await assert.rejects(controller.submit(), /服务端拒绝/) })
    assert.equal(readComposerText(ta), 'abcdef')
    okRef.ok = true; await act(async () => { await controller.submit('独立消息') })
    assert.ok(readComposerText(ta) === 'abcdef' && captured.at(-1)!.body.text === '独立消息')
    await act(async () => { setComposerSelection(ta, 1, 4); controller.insertText('X') })
    assert.equal(readComposerText(ta), 'aXef')
  }, false)
})

test('plugin slash UX (optimistic banner/spinner, rollback vs edit, working abort) & acceptsArgs prefill', async () => {
  await withComposer(summary(33), archiveUi, async ({ ta, store }) => {
    stubStoreActions(store, { invokePluginAction: async () => { throw new Error('action unavailable') } })
    await typeDraft(ta, '/archive'); await pressEnter(ta)
    assert.ok(readComposerText(ta) === '/archive' && store.getNotices().some((n) => String(n.title).includes('Command failed')))
  })

  await withComposer(summary(34, 'idle'), archiveUi, async ({ host, ta, store }) => {
    const action = deferred<void>()
    stubStoreActions(store, { invokePluginAction: () => action.promise })
    await typeDraft(ta, '备注 /arch'); assert.ok(host.querySelector('.composer-popover') !== null)
    await pressEnter(ta)
    const banner = host.querySelector('.composer-command-banner')!
    const sendBtn = host.querySelector<HTMLButtonElement>('button.btn-send')!
    assert.ok(readComposerText(ta) === '备注 ' && host.querySelector('.composer-popover') === null && /\/archive/.test(banner.textContent ?? '') && banner.querySelector('.spin-slow') !== null && sendBtn.disabled && sendBtn.querySelector('.spin-slow') !== null)
    await act(async () => { action.resolve(); await action.promise })
    assert.ok(host.querySelector('.composer-command-banner') === null && readComposerText(ta) === '备注 ' && store.getNotices().some((n) => n.level === 'success' && n.title.includes('/archive') && n.body === undefined))
  })

  for (const [id, initial, userEdit, expected] of [[35, '草稿前缀 /arch', null, '草稿前缀 /arch'], [36, '/arch', '新内容', '新内容']] as const) {
    await withComposer(summary(id, 'idle'), archiveUi, async ({ host, ta, store }) => {
      const action = deferred<void>()
      stubStoreActions(store, { invokePluginAction: () => action.promise })
      await typeDraft(ta, initial); await pressEnter(ta)
      assert.ok(host.querySelector('.composer-command-banner') !== null)
      if (userEdit !== null) await typeDraft(ta, userEdit)
      await act(async () => { action.reject(new Error('boom')); await action.promise.catch(() => {}) })
      assert.ok(readComposerText(ta) === expected && host.querySelector('.composer-command-banner') === null)
    })
  }

  await withComposer(summary(37, 'working'), archiveUi, async ({ host, ta, store }) => {
    const action = deferred<void>()
    stubStoreActions(store, { invokePluginAction: () => action.promise })
    await typeDraft(ta, '/archive'); await actKey(ta, 'Escape'); await pressEnter(ta)
    assert.ok(readComposerText(ta) === '' && host.querySelector('.composer-command-banner') !== null && host.querySelector<HTMLButtonElement>('.composer-abort-button')?.disabled === false)
    await act(async () => { action.resolve(); await action.promise })
    assert.ok(host.querySelector('.composer-command-banner') === null)
  })

  const grepUi: PluginUiContribution[] = [{ pluginId: 'ext:search', surface: 'commandPalette', spec: { id: 'grep', title: 'Search workspace', slash: 'grep', acceptsArgs: true, argField: 'query', actionId: 'grep' } }]
  await withComposer(summary(38, 'idle'), grepUi, async ({ host, ta, store }) => {
    const fireGrep = () => act(async () => { window.dispatchEvent(new CustomEvent('helmx:shortcut', { detail: { action: 'run-plugin-command', panel: 'primary', pluginId: 'ext:search', commandId: 'grep', source: 'shortcut' } })) })
    await fireGrep(); assert.ok(readComposerText(ta) === '/grep ' && document.activeElement === ta && store.actionCalls.length === 0)

    await typeDraft(ta, '')
    const plus = host.querySelector<HTMLButtonElement>('.composer-plus-trigger')!
    await act(async () => { plus.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 })); plus.click() })
    await clickMenuItem([...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => (el.textContent ?? '').includes('Search workspace'))!)
    assert.ok(readComposerText(ta) === '/grep ' && document.activeElement === ta && store.actionCalls.length === 0)

    await typeDraft(ta, '/grep'); await fireGrep(); assert.equal(readComposerText(ta), '/grep ')
    await typeDraft(ta, '/grep foo'); await fireGrep(); assert.equal(readComposerText(ta), '/grep foo')
    await typeDraft(ta, 'keep my message'); await fireGrep()
    assert.ok(readComposerText(ta) === 'keep my message' && store.actionCalls.length === 0 && store.getNotices().some((n) => n.level === 'info' && String(n.title).includes('/grep')))

    await typeDraft(ta, '/grep lock'); await pressEnter(ta)
    assert.deepEqual(store.actionCalls, [{ pluginId: 'ext:search', actionId: 'grep', input: { query: 'lock' }, conversationId: 38 }])
  })

  // requiresClient：命令由插件客户端实现，本地处理器缺失时显式失败且绝不回退到绑定的（写）actionId
  const gatedUi: PluginUiContribution[] = [{ pluginId: 'ext:gated', surface: 'commandPalette', spec: { id: 'confirm', title: '需要界面确认的命令', slash: 'confirm-write', acceptsArgs: true, argField: 'args', actionId: 'write', requiresClient: true } }]
  await withComposer(summary(39, 'idle'), gatedUi, async ({ host, ta, store }) => {
    await typeDraft(ta, '/confirm-write ship it'); await pressEnter(ta); await flushAct()
    assert.ok(readComposerText(ta) === '/confirm-write ship it' && store.actionCalls.length === 0)
    assert.ok(host.querySelector('.composer-command-banner') === null)
    const notice = store.getNotices().find((n) => n.level === 'error')!
    assert.ok(String(notice.title) === '/confirm-write is unavailable: the plugin interface is not loaded' && String(notice.body).includes('Nothing was run'))
    assert.deepEqual(notice.target, { kind: 'conversation', conversationId: 39 })

    // 无参仍交给宿主预填，不发请求
    await typeDraft(ta, '/confirm-write'); await pressEnter(ta); await flushAct()
    assert.ok(readComposerText(ta) === '/confirm-write ' && store.actionCalls.length === 0)
  })
})
