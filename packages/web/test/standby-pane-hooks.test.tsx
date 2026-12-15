/**
 * AgentStandbyPane 拆分出的 agent-standby/ 子 hook 与纯函数测试。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { Profile } from '@helmx/protocol'
import { ensureHappyDom, mountDomRoot, resetHappyDom } from './helpers/dom-harness.js'
import { HelmxExternalStoreContext, makeTestStore } from './helpers/store.js'
import { conversationsApi, pluginsApi } from '../src/lib/api.js'
import type { QualifiedCommand } from '../src/lib/commands-model.js'
import {
  getStandbyDraft,
  getStandbyFocusRequest,
  resetStandbyDrafts,
  standbyDraftKey,
  updateStandbyDraft,
} from '../src/conversation/standby-model.js'
import { buildStandbyAttachmentItems } from '../src/conversation/agent-standby/standby-attachment-items.js'
import { useStandbyDraftActions, type StandbyDraftActions } from '../src/conversation/agent-standby/use-standby-draft-actions.js'
import { useStandbyPluginCommands, type StandbyPluginCommands } from '../src/conversation/agent-standby/use-standby-plugin-commands.js'
import { useStandbySend, type StandbySendActions } from '../src/conversation/agent-standby/use-standby-send.js'
import { useStandbyProfileNavigation, type StandbyProfileNavigation } from '../src/conversation/agent-standby/use-standby-profile-navigation.js'
import { createWebTranslator } from '../src/i18n/catalog.js'

ensureHappyDom()

const profiles: Profile[] = [{ id: 'assistant', name: 'Assistant' }, { id: 'coder', name: 'Coder' }]
const pingCommand: QualifiedCommand = { pluginId: 'builtin:demo', spec: { id: 'ping', title: 'Ping', slash: 'ping', actionId: 'ping' } }
const keyOf = (profileId = 'assistant', nodeId?: string) => standbyDraftKey({ panel: 'primary', profileId, nodeId })

async function mountHarness(profileId = 'assistant', nodeId?: string) {
  const store = makeTestStore({
    profiles,
    primaryTarget: { kind: 'agent', profileId, ...(nodeId !== undefined ? { nodeId } : {}) },
    rightTarget: null,
    focusedPanel: 'primary',
  })
  const draftKey = keyOf(profileId, nodeId)
  let draftActions!: StandbyDraftActions
  let commands!: StandbyPluginCommands
  let send!: StandbySendActions
  let navigation!: StandbyProfileNavigation
  const textareaRef = { current: null as HTMLTextAreaElement | null }
  const t = createWebTranslator('zh-CN')

  const Probe = (): React.ReactNode => {
    const { invokePluginAction, pushNotice } = store.actions
    draftActions = useStandbyDraftActions({ draftKey, textareaRef, pushNotice, t })
    commands = useStandbyPluginCommands({ draftKey, textareaRef, invokePluginAction, pushNotice, locale: 'zh-CN', t })
    send = useStandbySend({
      draftKey,
      profileId,
      inheritedNodeId: nodeId,
      inheritedCwd: undefined,
      commandPendingRef: commands.commandPendingRef,
      executeStandbyPluginCommand: commands.executeStandbyPluginCommand,
      slashPluginCommands: [pingCommand],
      pushNotice,
      t,
    })
    navigation = useStandbyProfileNavigation({ draftKey, draft: getStandbyDraft(draftKey), panel: 'primary', profileId, pushNotice, t })
    return null
  }

  const el = () => React.createElement(HelmxExternalStoreContext.Provider, { value: store }, React.createElement(Probe))
  const root = await mountDomRoot(el())
  return {
    store,
    draftActions: () => draftActions,
    commands: () => commands,
    send: () => send,
    navigation: () => navigation,
    rerender: () => root.rerender(el()),
    notices: () => store.getNotices(),
    unmount: root.unmount,
  }
}

function stubPluginAction() {
  const original = pluginsApi.invokeAction
  const actions: string[] = []
  pluginsApi.invokeAction = (async (_p: string, actionId: string) => { actions.push(actionId); return { ok: true } }) as typeof pluginsApi.invokeAction
  return { actions, restore: () => { pluginsApi.invokeAction = original } }
}

afterEach(() => {
  resetStandbyDrafts()
  resetHappyDom()
})

test('buildStandbyAttachmentItems：待上传中性徽标、已上传 ok 徽标、移除即改草稿', () => {
  const key = keyOf()
  updateStandbyDraft(key, {
    localFiles: [{ key: 'lf-1', file: new File(['x'], 'local.txt', { type: 'text/plain' }), name: 'local.txt', size: 1, mimeType: 'text/plain' }],
    uploaded: [{ artifactId: 'art-9', name: 'up.png', size: 2, mimeType: 'image/png' }],
  })
  const items = buildStandbyAttachmentItems(getStandbyDraft(key), key, false, createWebTranslator('zh-CN'))
  assert.equal(items.length, 2)
  assert.equal(items[0]!.icon, 'file')
  assert.equal(items[0]!.badge?.tone, 'neutral')
  assert.equal(items[1]!.icon, 'paperclip')
  assert.equal(items[1]!.badge?.tone, 'ok')
  items.forEach((i) => i.onRemove())
  assert.equal(getStandbyDraft(key).localFiles.length + getStandbyDraft(key).uploaded.length, 0)
  assert.equal(buildStandbyAttachmentItems(getStandbyDraft(key), key, true, createWebTranslator('zh-CN')).length, 0)
})

test('useStandbyDraftActions：addFiles、applyPinnedStarter 非空保护、applyStarter 纯文本插入与模板拒绝', async () => {
  const h = await mountHarness()
  try {
    const key = keyOf()
    act(() => h.draftActions().addFiles([new File(['abc'], 'note.txt', { type: 'text/plain' })]))
    assert.equal(getStandbyDraft(key).localFiles.length, 1)
    act(() => h.draftActions().applyPinnedStarter('引导词'))
    assert.equal(getStandbyDraft(key).text, '引导词')
    assert.equal(getStandbyDraft(key).localFiles.length, 1)
    act(() => h.draftActions().applyPinnedStarter('另一个引导词'))
    assert.equal(h.notices().at(-1)!.level, 'warning')
    assert.equal(getStandbyDraft(key).text, '引导词')
    act(() => h.draftActions().applyStarter(' · 补充'))
    assert.equal(getStandbyDraft(key).text, '引导词 · 补充')
    act(() => h.draftActions().applyStarter('请处理 {{目标}}'))
    assert.equal(h.notices().at(-1)!.level, 'warning')
    assert.equal(getStandbyDraft(key).templateSession, undefined)
    assert.equal(getStandbyDraft(key).text, '引导词 · 补充')
  } finally {
    h.unmount()
  }
})

test('useStandbyPluginCommands：runPluginCommand 身份稳定、乐观清理、发送中忽略', async () => {
  const stub = stubPluginAction()
  const h = await mountHarness()
  const key = keyOf()
  try {
    const run = h.commands().runPluginCommand
    await h.rerender()
    assert.ok(h.commands().runPluginCommand === run)
    updateStandbyDraft(key, { text: '/ping' })
    act(() => run(pingCommand))
    assert.equal(getStandbyDraft(key).text, '')
    await act(async () => {})
    assert.deepEqual(stub.actions, ['ping'])
    assert.equal(h.commands().runningCommand, null)

    updateStandbyDraft(key, { text: '/ping', sending: true })
    act(() => h.commands().executeStandbyPluginCommand(pingCommand, 'clear'))
    assert.equal(getStandbyDraft(key).text, '/ping')
    assert.deepEqual(stub.actions, ['ping'])
  } finally {
    stub.restore()
    h.unmount()
  }
})

test('useStandbySend.submitDraft：/new 清空草稿，/clear /compact 提示需会话，命中插件命令走命令路径', async () => {
  const stub = stubPluginAction()
  const h = await mountHarness()
  const key = keyOf()
  const origCreate = conversationsApi.create
  let creates = 0
  conversationsApi.create = (async () => { creates += 1; throw new Error('must not create') }) as typeof conversationsApi.create
  try {
    updateStandbyDraft(key, { text: '/new', localFiles: [{ key: 'k', file: new File(['x'], 'a.txt'), name: 'a.txt', size: 1, mimeType: 'text/plain' }] })
    act(() => h.send().submitDraft())
    assert.equal(getStandbyDraft(key).text, '')
    assert.equal(getStandbyDraft(key).localFiles.length, 0)
    assert.equal(h.notices().at(-1)!.title, '已开始新草稿')

    for (const cmd of ['/clear', '/compact']) {
      updateStandbyDraft(key, { text: cmd })
      act(() => h.send().submitDraft())
      assert.match(String(h.notices().at(-1)!.title), new RegExp(cmd.replace('/', '\\/')))
    }
    updateStandbyDraft(key, { text: '/ping' })
    act(() => h.send().submitDraft())
    await act(async () => {})
    assert.deepEqual(stub.actions, ['ping'])
    assert.equal(creates, 0)
  } finally {
    conversationsApi.create = origCreate
    stub.restore()
    h.unmount()
  }
})

test('useStandbyProfileNavigation：resetEnvToDefault 与 switchProfile 迁移草稿并登记聚焦请求', async () => {
  const defaultKey = keyOf()
  const custom = await mountHarness('assistant', 'remote-1')
  updateStandbyDraft(keyOf('assistant', 'remote-1'), { text: '自定义环境草稿', envCustomized: true, envNodeId: 'remote-1' })
  act(() => custom.navigation().resetEnvToDefault())
  assert.equal(getStandbyDraft(defaultKey).text, '自定义环境草稿')
  assert.deepEqual(custom.store.getSnapshot().primaryTarget, { kind: 'agent', profileId: 'assistant' })
  custom.unmount()

  const h = await mountHarness('assistant')
  try {
    let closed = 0
    act(() => h.navigation().switchProfile('assistant', () => { closed += 1 }))
    assert.equal(closed, 1)

    updateStandbyDraft(defaultKey, { text: '随行草稿' })
    act(() => h.navigation().switchProfile('coder'))
    assert.equal(getStandbyDraft(keyOf('coder')).text, '随行草稿')
    assert.equal(getStandbyDraft(defaultKey).text, '')
    assert.deepEqual(h.store.getSnapshot().primaryTarget, { kind: 'agent', profileId: 'coder' })
    const focus = getStandbyFocusRequest()
    assert.ok(focus !== null && focus.profileId === 'coder' && focus.explicit)
  } finally {
    h.unmount()
  }
})
