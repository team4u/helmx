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
  buildSlashMenuItems,
  commandActionPluginId,
  commandHint,
  commandsForConversation,
  executePluginSlashAction,
  insertAtCaret,
  isValidPluginSlash,
  matchPluginSlash,
  pluginSlashCommandsFor,
  removeTokenBeforeCaret,
  replaceSlashToken,
} from '../src/lib/commands-model.js'
import {
  findVisibleComposerEditor,
  readComposerText,
  setComposerSelection,
  setComposerText,
  waitForComposerEditor,
} from './helpers/composer-editor-harness.js'
import { actClick, actKey, flushAct, withMountedRoot } from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { deferred, makeConversation } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { makeTestStore } from './helpers/store.js'

Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })
const { Composer } = await import('../src/conversation/Composer.js')

const conv = (id: number, tags: string[] = []): ConversationSummary =>
  makeConversation(id, {
    title: `会话 ${id}`,
    profileId: 'coder',
    tags,
    cwd: '/tmp',
    model: 'p/m',
    thinkingLevel: 'off',
    createdAt: 0,
    updatedAt: 0,
  })
const summary = (id: number, status: ConversationSummary['status'] = 'idle'): ConversationSummary =>
  ({ ...conv(id), status })
const cmd = (pluginId: string, spec: Record<string, unknown>) => ({
  pluginId,
  spec: { id: `cmd-${pluginId}`, title: `命令 ${pluginId}`, ...spec },
})

// ---------------------------------------------------------------------------
// Pure functions: commands-model
// ---------------------------------------------------------------------------

test('isValidPluginSlash: reserved words and the skill: prefix are rejected; valid lowercase triggers pass', () => {
  for (const ok of ['archive', 'run-tests2', 'a:b_c-d']) assert.equal(isValidPluginSlash(ok), true)
  for (const bad of ['new', 'clear', 'compact', 'skill:foo', 'Archive', '', '/x']) {
    assert.equal(isValidPluginSlash(bad), false)
  }
})

test('pluginSlashCommandsFor: only commands declaring slash+actionId and matching scope; duplicate slash takes the first', () => {
  const commands = [
    cmd('p1', { slash: 'archive', actionId: 'archive' }),
    cmd('p1', { slash: 'noop' }),
    cmd('p2', { slash: 'archive', actionId: 'archive2' }),
    cmd('p3', { slash: 'worker-only', actionId: 'w', scope: { tags: ['worker'] } }),
    cmd('p4', { slash: 'new', actionId: 'x' }),
    cmd(
      'builtin:plan',
      { id: 'toggle-plan', slash: 'plan', actionId: 'toggle', scope: { topLevelOnly: true, ownedBy: 'human' } },
    ),
    cmd('builtin:title', { id: 'generate-title', slash: 'title', actionId: 'generate', scope: {} }),
  ]
  const slashes = (c?: ConversationSummary, opts?: Parameters<typeof pluginSlashCommandsFor>[2]) =>
    pluginSlashCommandsFor(commands, c, opts).map((x) => x.spec.slash)

  assert.deepEqual(slashes(conv(1)), ['archive', 'plan', 'title'])
  assert.deepEqual(slashes(conv(2, ['worker'])), ['archive', 'worker-only', 'plan', 'title'])
  assert.deepEqual(slashes({ ...conv(3), parentConversationId: 1 }), ['archive', 'title'])
  assert.deepEqual(slashes({ ...conv(4), ownedBy: 'helmx' }), ['archive', 'title'])
  assert.deepEqual(slashes(undefined), ['archive'])
  assert.deepEqual(
    slashes(undefined, {
      standbyTarget: { profileId: 'assistant', tags: [], ownedBy: 'human', model: 'openai/gpt-5' },
      hasLocalHandler: (pluginId, commandId) => pluginId === 'builtin:plan' && commandId === 'toggle-plan',
    }),
    ['archive', 'plan'],
  )
  assert.deepEqual(
    slashes(undefined, {
      standbyTarget: { profileId: 'assistant', tags: [], ownedBy: 'human' },
      hasLocalHandler: (pluginId) => pluginId === 'p3',
    }),
    ['archive'],
  )
})

test('buildSlashMenuItems: three-source merge; plugin commands run without write-back', () => {
  const executed: string[] = []
  const items = buildSlashMenuItems(
    [
      { id: 'review', name: '代码审查', description: `审查当前改动。\n逐文件核对 ${'x'.repeat(200)} 一致性` },
      { id: 'bare', name: '裸技能' },
    ],
    [cmd('p1', { slash: 'archive', actionId: 'archive', title: '归档' })],
    (c) => executed.push(c.pluginId),
    'en',
  )
  assert.deepEqual(
    items.map((i) => i.id),
    ['/new', '/clear', '/compact', 'plugin:p1/cmd-p1', '/skill:review', '/skill:bare'],
  )
  const pluginItem = items[3]!
  assert.equal(pluginItem.label, '/archive')
  assert.equal(pluginItem.apply, undefined)
  pluginItem.run!()
  assert.deepEqual(executed, ['p1'])

  const reviewItem = items[4]!
  assert.equal(reviewItem.label, '/skill:review')
  assert.ok(reviewItem.hint!.startsWith('审查当前改动。 逐文件核对 x'))
  assert.ok(reviewItem.hint!.endsWith('…'))
  assert.ok(Array.from(reviewItem.hint!).length <= 120)
  assert.ok(!reviewItem.hint!.includes('\n'))
  assert.equal(items[5]!.hint, '裸技能')

  const argItems = buildSlashMenuItems(
    [],
    [cmd('p2', { slash: 'btw', acceptsArgs: true, argField: 'question', actionId: 'ask' })],
    (c) => executed.push(`run:${c.pluginId}`),
    'en',
  )
  const argPluginItem = argItems.find((i) => i.id === 'plugin:p2/cmd-p2')
  assert.equal(argPluginItem?.label, '/btw')
  assert.equal(argPluginItem?.apply, '/btw ')
  assert.equal(argPluginItem?.run, undefined)
})

test('matchPluginSlash: exact hit by default; accepts trailing args only when acceptsArgs is true', () => {
  const commands = [
    cmd('p1', { slash: 'archive', actionId: 'archive' }),
    cmd('p2', { slash: 'btw', acceptsArgs: true, argField: 'question', actionId: 'ask' }),
  ]
  assert.equal(matchPluginSlash('/archive', commands)?.cmd.pluginId, 'p1')
  assert.equal(matchPluginSlash('  /archive  ', commands)?.cmd.pluginId, 'p1')
  assert.equal(matchPluginSlash('  /archive  ', commands)?.args, '')
  assert.equal(matchPluginSlash('/archive extra', commands), undefined)
  assert.equal(matchPluginSlash('/btw', commands)?.cmd.pluginId, 'p2')
  assert.equal(matchPluginSlash('/btw', commands)?.args, '')
  assert.equal(matchPluginSlash('  /btw  what is 2+2?  ', commands)?.cmd.pluginId, 'p2')
  assert.equal(matchPluginSlash('  /btw  what is 2+2?  ', commands)?.args, 'what is 2+2?')
  assert.equal(matchPluginSlash('/archivex', commands), undefined)
  assert.equal(matchPluginSlash('/new', commands), undefined)
})

test('insertAtCaret / removeTokenBeforeCaret / replaceSlashToken: caret insertion and trigger-token replacement', () => {
  assert.deepEqual(insertAtCaret('hello', 5, '@a1 '), { next: 'hello@a1 ', nextCaret: 9 })
  assert.deepEqual(insertAtCaret('hello', 0, 'x'), { next: 'xhello', nextCaret: 1 })
  assert.deepEqual(insertAtCaret('hello', 99, '!'), { next: 'hello!', nextCaret: 6 })
  assert.deepEqual(insertAtCaret('hello', -3, '!'), { next: '!hello', nextCaret: 1 })
  assert.deepEqual(removeTokenBeforeCaret('/ar rest', 3), { next: ' rest', nextCaret: 0 })
  assert.deepEqual(removeTokenBeforeCaret('text /archi', 10), { next: 'text i', nextCaret: 5 })
  assert.deepEqual(removeTokenBeforeCaret('plain', 5), { next: 'plain', nextCaret: 5 })
  assert.deepEqual(replaceSlashToken('/rev', 4, '/skill:review '), { next: '/skill:review ', nextCaret: 14 })
  assert.deepEqual(
    replaceSlashToken('请用 /rev 检查', 7, '/skill:review '),
    { next: '请用 /skill:review  检查', nextCaret: 17 },
  )
  assert.deepEqual(replaceSlashToken('plain', 5, '/new'), { next: 'plain/new', nextCaret: 9 })
})

test('executePluginSlashAction: unified success/failure notices, optional conversationId, and argField merge', async () => {
  const notices: Array<{ level: string; title: string; target?: unknown }> = []
  const invoked: Array<{ pluginId: string; actionId: string; input?: unknown; conversationId?: number | undefined }> = []
  const invoke = async (pluginId: string, actionId: string, input: unknown, conversationId?: number) => {
    invoked.push({ pluginId, actionId, input, conversationId })
    return { ok: true }
  }
  await executePluginSlashAction(cmd('p1', { slash: 'ping', title: '诊断', actionId: 'ping' }), {
    invokePluginAction: invoke,
    pushNotice: (n) => notices.push(n),
    locale: 'en',
  })
  assert.deepEqual(invoked, [{ pluginId: 'p1', actionId: 'ping', input: undefined, conversationId: undefined }])

  await executePluginSlashAction(
    cmd('p2', { slash: 'btw', acceptsArgs: true, argField: 'question', actionId: 'ask', input: { source: 'slash' } }),
    {
      invokePluginAction: invoke,
      pushNotice: (n) => notices.push(n),
      locale: 'en',
      conversationId: 9,
      args: 'check lint',
    },
  )
  assert.deepEqual(invoked[1], {
    pluginId: 'p2',
    actionId: 'ask',
    input: { source: 'slash', question: 'check lint' },
    conversationId: 9,
  })
  assert.equal(notices[0]!.level, 'info')
  assert.equal(notices[0]!.target, undefined)

  await assert.rejects(
    executePluginSlashAction(cmd('p1', { slash: 'ping', title: '诊断', actionId: 'ping' }), {
      invokePluginAction: async () => {
        throw new Error('offline')
      },
      pushNotice: (n) => notices.push(n),
      locale: 'en',
      conversationId: 7,
    }),
    /offline/,
  )
  assert.equal(notices[2]!.level, 'error')
  assert.deepEqual(notices[2]!.target, { kind: 'conversation', conversationId: 7 })
  assert.match(notices[2]!.title, /\/ping/)
})

test('commandActionPluginId / commandHint: cross-plugin routing and hint derivation', () => {
  assert.equal(commandActionPluginId(cmd('p1', { actionId: 'a' })), 'p1')
  assert.equal(commandActionPluginId(cmd('p1', { actionId: 'a', actionPluginId: 'p2' })), 'p2')
  assert.equal(commandHint({ id: 'x', title: 't', description: '归档当前会话' } as never, 'p1', 'en'), '归档当前会话')
  assert.equal(commandHint({ id: 'x', title: 't', actionId: 'a' } as never, 'p1', 'en'), 'p1 / a')
  assert.equal(commandHint({ id: 'x', title: 't', actionId: 'a', actionPluginId: 'p2' } as never, 'p1', 'en'), 'p2 / a')
  assert.equal(commandHint({ id: 'x', title: 't' } as never, 'p1', 'en'), 'p1')
})

test('LocalizedText 命令元数据：hint 与通知正文按 locale 解析，纯字符串透传', async () => {
  const localizedSpec = {
    id: 'x',
    title: { en: 'Archive', 'zh-CN': '归档会话' },
    description: { en: 'Archive the current conversation.', 'zh-CN': '归档当前会话。' },
    actionId: 'archive',
  } as never
  assert.equal(commandHint(localizedSpec, 'p1', 'zh-CN'), '归档当前会话。')
  assert.equal(commandHint(localizedSpec, 'p1', 'en'), 'Archive the current conversation.')
  assert.equal(commandHint({ id: 'x', title: 't', description: { en: '' } } as never, 'p1', 'zh-CN'), 'p1')

  const items = buildSlashMenuItems(
    [],
    [
      cmd('p1', {
        slash: 'archive',
        actionId: 'archive',
        title: { en: 'Archive', 'zh-CN': '归档' },
        description: { en: 'Archive it.', 'zh-CN': '归档它。' },
      }),
      cmd('p2', { slash: 'clean', actionId: 'clean', title: { en: 'Clean', 'zh-CN': '清理' } }),
    ],
    () => {},
    'zh-CN',
  )
  assert.equal(items.find((i) => i.id === '/new')?.hint, '开始新话题')
  assert.equal(items.find((i) => i.id === '/clear')?.hint, '重置上下文')
  assert.equal(items.find((i) => i.id === '/compact')?.hint, '精简上下文')
  assert.equal(items.find((i) => i.id === 'plugin:p1/cmd-p1')?.hint, '归档它。')
  assert.equal(items.find((i) => i.id === 'plugin:p2/cmd-p2')?.hint, '清理')
  const enItems = buildSlashMenuItems(
    [],
    [cmd('p2', { slash: 'clean', actionId: 'clean', title: { en: 'Clean', 'zh-CN': '清理' } })],
    () => {},
    'en',
  )
  assert.equal(enItems.find((i) => i.id === '/new')?.hint, 'Start new topic')
  assert.equal(enItems.find((i) => i.id === 'plugin:p2/cmd-p2')?.hint, 'Clean')

  const notices: Array<{ level: string; title: string; body?: string }> = []
  const pingCmd = cmd('p3', { slash: 'ping', actionId: 'ping', title: { en: 'Ping', 'zh-CN': '探测' } })
  await executePluginSlashAction(pingCmd, {
    invokePluginAction: async () => undefined,
    pushNotice: (n) => notices.push(n as { level: string; title: string; body?: string }),
    locale: 'zh-CN',
  })
  assert.equal(notices.length, 1)
  assert.equal(notices[0]!.title, '命令已执行')
  assert.equal(notices[0]!.body, '/ping · 探测')
  await assert.rejects(
    executePluginSlashAction(pingCmd, {
      invokePluginAction: async () => {
        throw new Error('down')
      },
      pushNotice: (n) => notices.push(n as { level: string; title: string; body?: string }),
      locale: 'zh-CN',
    }),
    /down/,
  )
  assert.equal(notices.length, 2)
  assert.equal(notices[1]!.level, 'error')
  assert.equal(notices[1]!.title, '命令执行失败：/ping')
  assert.equal(notices[1]!.body, 'down')
})

test('commandsForConversation: ⌘K and / share the same scope filtering', () => {
  const commands = [
    cmd('p1', { slash: 'archive', actionId: 'archive' }),
    cmd('p3', { actionId: 'w', scope: { tags: ['worker'] } }),
  ]
  assert.equal(commandsForConversation(commands, conv(1)).length, 1)
  assert.equal(commandsForConversation(commands, conv(2, ['worker'])).length, 2)
  assert.equal(commandsForConversation(commands, undefined).length, 1)
})

// ---------------------------------------------------------------------------
// Interaction: real mounted Composer + controller
// ---------------------------------------------------------------------------

interface CapturedRequest {
  method: string
  path: string
  body: Record<string, unknown>
}

type SpyStore = HelmxExternalStore & {
  actionCalls: Array<{ pluginId: string; actionId: string; input: unknown; conversationId?: number }>
}

function makeStore(conversation: ConversationSummary, ui: PluginUiContribution[] = []): SpyStore {
  const actionCalls: SpyStore['actionCalls'] = []
  const store = makeTestStore({
    conversations: [conversation],
    uiContributions: ui,
    primaryTarget: { kind: 'conversation', conversationId: conversation.id },
  })
  ;(store.actions as unknown as {
    invokePluginAction: (p: string, a: string, i: unknown, cid?: number) => Promise<unknown>
  }).invokePluginAction = async (pluginId, actionId, input, conversationId) => {
    actionCalls.push({ pluginId, actionId, input, conversationId })
    return { ok: true }
  }
  return Object.assign(store, { actionCalls })
}

const makeInputFetch = (captured: CapturedRequest[], okRef: { ok: boolean }): typeof fetch =>
  async (input, init) => {
    const path = String(input)
    if (path.includes('/client.mjs')) return new Response('', { headers: { 'x-helmx-client-hash': 'seeded' } })
    if (path.startsWith('/api/skills/scoped/catalog')) {
      return jsonOk({ nodeId: 'local', skills: [], shadowedNodeSkillIds: [] })
    }
    captured.push({
      method: String(init?.method ?? 'GET'),
      path,
      body: init?.body ? JSON.parse(String(init.body)) : {},
    })
    return okRef.ok
      ? jsonOk({ submissionId: 's1' }, 202)
      : jsonOk({ error: { code: 'validation_error', message: '服务端拒绝' } }, 400)
  }

async function withComposer(
  conversation: ConversationSummary,
  ui: PluginUiContribution[],
  fn: (ctx: {
    host: HTMLElement
    ta: HTMLElement
    store: SpyStore
    captured: CapturedRequest[]
    okRef: { ok: boolean }
  }) => Promise<void>,
  initialOk = true,
): Promise<void> {
  const captured: CapturedRequest[] = []
  const okRef = { ok: initialOk }
  const store = makeStore(conversation, ui)
  await withFetchStub(makeInputFetch(captured, okRef), async () => {
    await withMountedRoot(
      React.createElement(
        HostStoreProviders,
        { value: store },
        React.createElement(Composer, { conversation, prefill: null }),
      ),
      async ({ host }) => {
        await waitForComposerEditor(host)
        const ta = findVisibleComposerEditor(host)!
        assert.ok(ta !== null, 'the input must render')
        await fn({ host, ta, store, captured, okRef })
      },
    )
  })
}

const typeDraft = async (ta: HTMLElement, text: string): Promise<void> => {
  await act(async () => setComposerText(ta, text))
}
const pressEnter = (ta: HTMLElement, init?: KeyboardEventInit) => actKey(ta, 'Enter', init)

const archiveCommandUi: PluginUiContribution[] = [
  {
    pluginId: 'p1',
    surface: 'commandPalette',
    spec: {
      id: 'arch',
      title: '归档当前会话',
      slash: 'archive',
      description: '归档并释放资源',
      actionId: 'archive',
      input: { mode: 'soft' },
      icon: 'archive',
    },
  },
  {
    pluginId: 'p2',
    surface: 'commandPalette',
    spec: { id: 'cross', title: '跨插件路由命令', slash: 'cross-route', actionId: 'target-action', actionPluginId: 'p9' },
  },
]

test('interaction: type a draft and submit; the draft clears and the request body is correct; failure restores it', async () => {
  await withComposer(summary(1, 'idle'), [], async ({ ta, captured }) => {
    await typeDraft(ta, '你好，世界')
    assert.equal(readComposerText(ta), '你好，世界')
    await pressEnter(ta)
    assert.equal(captured.length, 1)
    assert.equal(captured[0]!.path, '/api/conversations/1/input')
    assert.equal(captured[0]!.body.text, '你好，世界')
    assert.equal(captured[0]!.body.origin, 'human')
    assert.equal(readComposerText(ta), '')
  })
})

test('interaction: draft restore on send failure (rollback after optimistic clear); the error stays visible', async () => {
  await withComposer(
    summary(2, 'idle'),
    [],
    async ({ ta, captured }) => {
      await typeDraft(ta, '会失败的消息')
      await pressEnter(ta)
      await flushAct()
      assert.equal(captured.length, 1)
      assert.equal(readComposerText(ta), '会失败的消息')
    },
    false,
  )
})

test('interaction: busy conversation Enter steers (whenBusy=steer); ⌘Enter queues (followUp)', async () => {
  await withComposer(summary(3, 'working'), [], async ({ ta, captured }) => {
    await typeDraft(ta, '插话')
    await pressEnter(ta)
    assert.equal(captured[0]!.body.whenBusy, 'steer')
    await typeDraft(ta, '排队')
    await pressEnter(ta, { metaKey: true })
    assert.equal(captured[1]!.body.whenBusy, 'followUp')
  })
})

test('interaction: /new without a host callback neither resets nor lands input; /clear still resets the context immediately', async () => {
  await withComposer(summary(4, 'idle'), [], async ({ ta, captured }) => {
    await typeDraft(ta, '/new')
    await pressEnter(ta)
    await flushAct()
    assert.equal(readComposerText(ta), '/new')
    await pressEnter(ta)
    await flushAct()
    assert.equal(captured.filter((c) => c.path.endsWith('/input')).length, 0)
    assert.equal(captured.some((c) => c.path.endsWith('/reset')), false)

    await typeDraft(ta, '/clear')
    await pressEnter(ta)
    await flushAct()
    await pressEnter(ta)
    await flushAct()
    assert.equal(captured.some((c) => c.path.endsWith('/reset')), true)
    assert.equal(captured.filter((c) => c.path.endsWith('/input')).length, 0)
  })
})

test('interaction: unknown slash words never swallow the draft; they submit as plain text', async () => {
  await withComposer(summary(5, 'idle'), [], async ({ ta, captured }) => {
    await typeDraft(ta, '/definitely-not-registered')
    await pressEnter(ta)
    await flushAct()
    await pressEnter(ta)
    await flushAct()
    assert.equal(captured[0]!.body.text, '/definitely-not-registered')
  })
})

test('interaction: a draft whose first token hits a plugin command executes the action (context carries the conversation id) and clears', async () => {
  await withComposer(summary(6, 'idle'), archiveCommandUi, async ({ host, ta, captured }) => {
    await typeDraft(ta, '/archive')
    await pressEnter(ta)
    await flushAct()
    assert.ok(host.querySelector('.composer-popover') === null)
    await pressEnter(ta)
    await flushAct()
    assert.equal(captured.filter((c) => c.path.endsWith('/input')).length, 0)
    assert.equal(readComposerText(ta), '')
  })
})

test('action routing: actionPluginId cross-plugin routing + conversationId as the fourth argument', async () => {
  const store = makeStore(summary(7, 'idle'), archiveCommandUi)
  const cross = store.getGroupedUi().commands.find((c: { spec: { id: string } }) => c.spec.id === 'cross')!
  await store.actions.invokePluginAction(commandActionPluginId(cross), cross.spec.actionId!, cross.spec.input, 7)
  assert.deepEqual(
    store.actionCalls[0],
    { pluginId: 'p9', actionId: 'target-action', input: undefined, conversationId: 7 },
  )
})

test('the slash popover merges plugin commands: typing /ar pops /archive; picking runs without write-back', async () => {
  await withComposer(summary(8, 'idle'), archiveCommandUi, async ({ host, ta }) => {
    await typeDraft(ta, '/')
    await flushAct()
    const popover = host.querySelector('.composer-popover')
    assert.ok(popover !== null)
    assert.match(popover.textContent!, /\/archive/)
    assert.match(popover.textContent!, /跨插件路由命令|\/cross-route/)
    await typeDraft(ta, '/ar')
    await flushAct()
    assert.match(host.querySelector('.composer-popover')!.textContent!, /\/archive/)
  })
})

async function withControllerProbe(
  conversation: ConversationSummary,
  fn: (ctx: {
    host: HTMLElement
    ta: HTMLElement
    controller: ComposerController
    captured: CapturedRequest[]
    okRef: { ok: boolean }
  }) => Promise<void>,
  initialOk = true,
): Promise<void> {
  let controller: ComposerController | undefined
  function Probe(props: { composer: ComposerController }) {
    controller = usePluginContext().composer
    assert.equal(controller, props.composer)
    return React.createElement('span', null, 'controller probe')
  }
  seedPluginClientModule('test:controller', 'probe.tsx', { Probe })
  const ui: PluginUiContribution[] = [
    {
      pluginId: 'test:controller',
      surface: 'plugin.slot',
      spec: { id: 'probe', target: 'builtin:composer/dock', client: { module: 'probe.tsx', export: 'Probe' } },
    },
  ]
  await withComposer(
    conversation,
    ui,
    async (ctx) => {
      assert.ok(controller)
      await fn({ ...ctx, controller: controller! })
    },
    initialOk,
  )
}

test('controller real integration: setDraft then submit in the same event uses the newest draft; a reject busy policy never becomes steer', async () => {
  await withControllerProbe(summary(31, 'working'), async ({ controller, captured }) => {
    await act(async () => {
      controller.setDraft('立即提交的新草稿')
      assert.equal(controller.draft, '立即提交的新草稿')
      await controller.submit(undefined, { whenBusy: 'reject' })
    })
    assert.equal(captured.length, 1)
    assert.equal(captured[0]!.body.text, '立即提交的新草稿')
    assert.equal(captured[0]!.body.whenBusy, 'reject')
  })
})

test('controller real integration: failure rejects and restores the draft; explicit text consumes no draft; insertion replaces the selection', async () => {
  await withControllerProbe(
    summary(32),
    async ({ ta, controller, captured, okRef }) => {
      await act(async () => {
        controller.setDraft('abcdef')
        await assert.rejects(controller.submit(), /服务端拒绝/)
      })
      assert.equal(readComposerText(ta), 'abcdef')
      okRef.ok = true
      await act(async () => {
        await controller.submit('独立消息')
      })
      assert.equal(readComposerText(ta), 'abcdef')
      assert.equal(captured.at(-1)!.body.text, '独立消息')
      await act(async () => {
        setComposerSelection(ta, 1, 4)
        controller.insertText('X')
      })
      assert.equal(readComposerText(ta), 'aXef')
    },
    false,
  )
})

test('a failing plugin slash keeps the original draft and diagnoses explicitly', async () => {
  const ui: PluginUiContribution[] = [
    {
      pluginId: 'test:slash',
      surface: 'commandPalette',
      spec: { id: 'archive', title: '归档', slash: 'archive', actionId: 'archive' },
    },
  ]
  await withComposer(summary(33), ui, async ({ ta, store }) => {
    ;(store.actions as unknown as { invokePluginAction: () => Promise<unknown> }).invokePluginAction = async () => {
      throw new Error('action unavailable')
    }
    await typeDraft(ta, '/archive')
    await pressEnter(ta)
    assert.equal(readComposerText(ta), '/archive')
    assert.ok(store.getNotices().some((n: { title: string }) => String(n.title).includes('Command failed')))
  })
})

test('plugin slash pick clears partial token optimistically, shows in-flight banner + spinner, and settles cleanly', async () => {
  await withComposer(summary(34, 'idle'), archiveCommandUi, async ({ host, ta, store }) => {
    const action = deferred<void>()
    ;(store.actions as unknown as { invokePluginAction: () => Promise<unknown> }).invokePluginAction = () =>
      action.promise
    await typeDraft(ta, '备注 /arch')
    assert.ok(host.querySelector('.composer-popover') !== null)
    await pressEnter(ta)
    assert.equal(readComposerText(ta), '备注 ')
    assert.ok(host.querySelector('.composer-popover') === null)
    const banner = host.querySelector('.composer-command-banner')!
    assert.ok(banner !== null)
    assert.match(banner.textContent ?? '', /\/archive/)
    assert.ok(banner.querySelector('.spin-slow') !== null)
    const sendBtn = host.querySelector<HTMLButtonElement>('button.btn-send')!
    assert.ok(sendBtn !== null && sendBtn.disabled && sendBtn.querySelector('.spin-slow') !== null)

    await act(async () => {
      action.resolve()
      await action.promise
    })
    assert.ok(host.querySelector('.composer-command-banner') === null)
    assert.equal(readComposerText(ta), '备注 ')
    assert.ok(store.getNotices().some((n: { level: string; body?: string }) => n.level === 'info' && String(n.body).includes('/archive')))
  })
})

test('failing plugin slash rolls back untouched draft but preserves user edits made during execution', async () => {
  await withComposer(summary(35, 'idle'), archiveCommandUi, async ({ host, ta, store }) => {
    const action = deferred<void>()
    ;(store.actions as unknown as { invokePluginAction: () => Promise<unknown> }).invokePluginAction = () =>
      action.promise
    await typeDraft(ta, '草稿前缀 /arch')
    await pressEnter(ta)
    assert.equal(readComposerText(ta), '草稿前缀 ')
    assert.ok(host.querySelector('.composer-command-banner') !== null)
    await act(async () => {
      action.reject(new Error('boom'))
      await action.promise.catch(() => {})
    })
    assert.equal(readComposerText(ta), '草稿前缀 /arch')
    assert.ok(host.querySelector('.composer-command-banner') === null)
  })

  await withComposer(summary(36, 'idle'), archiveCommandUi, async ({ host, ta, store }) => {
    const action = deferred<void>()
    ;(store.actions as unknown as { invokePluginAction: () => Promise<unknown> }).invokePluginAction = () =>
      action.promise
    await typeDraft(ta, '/arch')
    await pressEnter(ta)
    assert.equal(readComposerText(ta), '')
    await typeDraft(ta, '新内容')
    await act(async () => {
      action.reject(new Error('boom'))
      await action.promise.catch(() => {})
    })
    assert.equal(readComposerText(ta), '新内容')
    assert.ok(host.querySelector('.composer-command-banner') === null)
  })
})

test('direct plugin slash Enter on working conversation clears optimistically, shows banner, and keeps abort button enabled', async () => {
  await withComposer(summary(37, 'working'), archiveCommandUi, async ({ host, ta, store }) => {
    const action = deferred<void>()
    ;(store.actions as unknown as { invokePluginAction: () => Promise<unknown> }).invokePluginAction = () =>
      action.promise
    await typeDraft(ta, '/archive')
    await actKey(ta, 'Escape')
    await pressEnter(ta)
    assert.equal(readComposerText(ta), '')
    assert.ok(host.querySelector('.composer-command-banner') !== null)
    const abortBtn = host.querySelector<HTMLButtonElement>('.composer-abort-button')
    assert.ok(abortBtn !== null && !abortBtn.disabled)

    await act(async () => {
      action.resolve()
      await action.promise
    })
    assert.ok(host.querySelector('.composer-command-banner') === null)
  })
})

test('busyEnterMode: Enter steers by default, ⌘/Ctrl+Enter queues', () => {
  assert.equal(busyEnterMode(false), 'steer')
  assert.equal(busyEnterMode(true), 'followUp')
})

test('host unified acceptsArgs prefill: declarative command without frontend handler prefills /<slash> + trailing space across shortcut and bare Enter, preserves unrelated drafts, and skips empty RPC', async () => {
  const grepUi: PluginUiContribution[] = [
    {
      pluginId: 'ext:search',
      surface: 'commandPalette',
      spec: {
        id: 'grep',
        title: 'Search workspace',
        slash: 'grep',
        acceptsArgs: true,
        argField: 'query',
        actionId: 'grep',
      },
    },
  ]
  await withComposer(summary(38, 'idle'), grepUi, async ({ host, ta, store }) => {
    const fireGrep = () =>
      act(async () => {
        window.dispatchEvent(
          new CustomEvent('helmx:shortcut', {
            detail: {
              action: 'run-plugin-command',
              panel: 'primary',
              pluginId: 'ext:search',
              commandId: 'grep',
              source: 'shortcut',
            },
          }),
        )
      })

    await fireGrep()
    assert.equal(readComposerText(ta), '/grep ')
    assert.ok(document.activeElement === ta)
    assert.equal(store.actionCalls.length, 0)

    await typeDraft(ta, '')
    const plusBtn = host.querySelector<HTMLButtonElement>('.composer-plus-trigger')!
    await act(async () => {
      plusBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
      plusBtn.click()
    })
    const grepItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) =>
      (el.textContent ?? '').includes('Search workspace'),
    )!
    assert.ok(grepItem !== undefined)
    await actClick(grepItem)
    assert.equal(readComposerText(ta), '/grep ')
    assert.ok(document.activeElement === ta)
    assert.equal(store.actionCalls.length, 0)

    await typeDraft(ta, '/grep')
    await fireGrep()
    assert.equal(readComposerText(ta), '/grep ')
    assert.equal(store.actionCalls.length, 0)

    await typeDraft(ta, '/grep foo')
    await fireGrep()
    assert.equal(readComposerText(ta), '/grep foo')
    assert.equal(store.actionCalls.length, 0)

    await typeDraft(ta, 'keep my message')
    await fireGrep()
    assert.equal(readComposerText(ta), 'keep my message')
    assert.equal(store.actionCalls.length, 0)
    assert.ok(store.getNotices().some((n: { level: string; title?: string }) => n.level === 'info' && String(n.title).includes('/grep')))

    await typeDraft(ta, '/grep lock')
    await pressEnter(ta)
    assert.equal(store.actionCalls.length, 1)
    assert.deepEqual(store.actionCalls[0], {
      pluginId: 'ext:search',
      actionId: 'grep',
      input: { query: 'lock' },
      conversationId: 38,
    })
  })
})
