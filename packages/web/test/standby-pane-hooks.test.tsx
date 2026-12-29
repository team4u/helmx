/**
 * AgentStandbyPane 拆分出的 agent-standby/ 子 hook 与纯函数测试。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { deferred } from '@helmx/test-kit'
import { afterEach, test, vi } from 'vitest'
import { conversationHooks } from './helpers/conversation-hooks.js'
import { act } from 'react'
import type { Profile } from '@helmx/protocol'
import { resetHappyDom } from './helpers/dom-harness.js'
import { makeTestStore } from './helpers/store.js'
import { conversationsApi, pluginsApi } from '../src/lib/api.js'
import type { QualifiedCommand } from '../src/lib/commands-model.js'
import {
  getStandbyDraft, resetStandbyDrafts, standbyDraftKey, updateStandbyDraft,
} from '../src/conversation/agent-standby/standby-drafts.js'
import { getStandbyFocusRequest } from '../src/conversation/standby-focus.js'
import {
  buildStandbyAttachmentItems, useStandbyDraftActions, useStandbyPluginCommands, useStandbySend, useStandbyProfileNavigation,
} from '../src/conversation/agent-standby/standby-hooks.js'
import { createWebTranslator } from '../src/i18n/catalog.js'

const profiles: Profile[] = [{ id: 'assistant', name: 'Assistant' }, { id: 'coder', name: 'Coder' }]
const pingCommand: QualifiedCommand = { pluginId: 'builtin:demo', spec: { id: 'ping', title: 'Ping', slash: 'ping', actionId: 'ping' } }
const keyOf = (profileId = 'assistant', nodeId?: string) => standbyDraftKey({ panel: 'primary', profileId, nodeId })

const { mountHook, unmountHooks } = conversationHooks()
const t = createWebTranslator('zh-CN')

function mountHarness(profileId = 'assistant', nodeId?: string) {
  const target = { kind: 'agent' as const, draftId: keyOf(profileId, nodeId), profileId, ...(nodeId !== undefined ? { nodeId } : {}) }
  const store = makeTestStore({ profiles, primaryTarget: target, rightTarget: null, focusedPanel: 'primary' })
  const common = { draftKey: target.draftId, pushNotice: store.actions.pushNotice, t }
  const textareaRef = { current: null as HTMLTextAreaElement | null }
  return mountHook(store, () => {
    const draftActions = useStandbyDraftActions({ ...common, textareaRef })
    const commands = useStandbyPluginCommands({ ...common, textareaRef, invokePluginAction: store.actions.invokePluginAction, locale: 'zh-CN' })
    const send = useStandbySend({
      ...common, target, slashPluginCommands: [pingCommand], commandPendingRef: commands.commandPendingRef,
      executeStandbyPluginCommand: commands.executeStandbyPluginCommand,
    })
    const navigation = useStandbyProfileNavigation({ ...common, panel: 'primary', target })
    return { draftActions, commands, send, navigation }
  })
}

function stubPluginAction() {
  const actions: string[] = []
  vi.spyOn(pluginsApi, 'invokeAction').mockImplementation(async (_p, actionId) => {
    actions.push(actionId)
    return { ok: true }
  })
  return actions
}

afterEach(() => {
  vi.restoreAllMocks()
  unmountHooks()
  resetStandbyDrafts()
  resetHappyDom()
})

test('buildStandbyAttachmentItems：待上传中性徽标、已上传 ok 徽标、移除即改草稿', () => {
  const key = keyOf()
  updateStandbyDraft(key, {
    localFiles: [{ key: 'lf-1', file: new File(['x'], 'local.txt', { type: 'text/plain' }), name: 'local.txt', size: 1, mimeType: 'text/plain' }],
    uploaded: [{ artifactId: 'art-9', name: 'up.png', size: 2, mimeType: 'image/png' }],
  })
  const items = buildStandbyAttachmentItems(getStandbyDraft(key), key, false, t)
  assert.equal(items.length, 2)
  assert.equal(items[0]!.icon, 'file')
  assert.equal(items[0]!.badge?.tone, 'neutral')
  assert.equal(items[1]!.icon, 'paperclip')
  assert.equal(items[1]!.badge?.tone, 'ok')
  items.forEach((i) => i.onRemove())
  assert.equal(getStandbyDraft(key).localFiles.length + getStandbyDraft(key).uploaded.length, 0)
  assert.equal(buildStandbyAttachmentItems(getStandbyDraft(key), key, true, t).length, 0)
})

test('useStandbyDraftActions：addFiles、applyPinnedStarter 非空保护、applyStarter 纯文本插入与模板拒绝', async () => {
  const h = await mountHarness()
  const key = keyOf()
  act(() => h.api().draftActions.addFiles([new File(['abc'], 'note.txt', { type: 'text/plain' })]))
  assert.equal(getStandbyDraft(key).localFiles.length, 1)
  act(() => h.api().draftActions.applyPinnedStarter('引导词'))
  assert.equal(getStandbyDraft(key).text, '引导词')
  assert.equal(getStandbyDraft(key).localFiles.length, 1)
  act(() => h.api().draftActions.applyPinnedStarter('另一个引导词'))
  assert.equal(h.notices().at(-1)!.level, 'warning')
  assert.equal(getStandbyDraft(key).text, '引导词')
  act(() => h.api().draftActions.applyStarter(' · 补充'))
  assert.equal(getStandbyDraft(key).text, '引导词 · 补充')
  act(() => h.api().draftActions.applyStarter('请处理 {{目标}}'))
  assert.equal(h.notices().at(-1)!.level, 'warning')
  assert.equal(getStandbyDraft(key).templateSession, undefined)
  assert.equal(getStandbyDraft(key).text, '引导词 · 补充')
})

test('useStandbyPluginCommands：runPluginCommand 身份稳定、乐观清理、发送中忽略', async () => {
  const actions = stubPluginAction()
  const h = await mountHarness()
  const key = keyOf()
  const run = h.api().commands.runPluginCommand
  await h.rerender()
  assert.ok(h.api().commands.runPluginCommand === run)
  updateStandbyDraft(key, { text: '/ping' })
  act(() => run(pingCommand))
  assert.equal(getStandbyDraft(key).text, '')
  await act(async () => {})
  assert.deepEqual(actions, ['ping'])
  assert.equal(h.api().commands.runningCommand, null)

  updateStandbyDraft(key, { text: '/ping', sending: true })
  act(() => h.api().commands.executeStandbyPluginCommand(pingCommand, 'clear'))
  assert.equal(getStandbyDraft(key).text, '/ping')
  assert.deepEqual(actions, ['ping'])
})

test.each(['附件', '重新编辑', '恢复默认环境'])('插件命令失败保留新增附件，仅在正文未重新编辑时恢复参数（%s）', async change => {
  const gate = deferred<never>()
  vi.spyOn(pluginsApi, 'invokeAction').mockReturnValue(gate.promise)
  const h = await mountHarness()
  const key = keyOf(), text = '/ping 详细要求'
  updateStandbyDraft(key, { text, envCustomized: true, envCwd: '/app' })
  act(() => h.api().commands.executeStandbyPluginCommand(pingCommand, 'clear', { source: 'slash', args: '详细要求' }))
  assert.equal(getStandbyDraft(key).text, '')
  act(() => h.api().draftActions.addFiles([new File(['abc'], 'note.txt', { type: 'text/plain' })]))
  if (change === '恢复默认环境') {
    act(() => h.api().navigation.resetEnvToDefault())
    assert.equal(getStandbyDraft(key).envCustomized, false)
  }
  if (change === '重新编辑') {
    updateStandbyDraft(key, { text: '新输入' })
    updateStandbyDraft(key, { text: '' })
  }
  await act(async () => gate.reject(new Error('command failed')))
  assert.equal(h.api().commands.runningCommand, null)
  assert.equal(getStandbyDraft(key).text, change === '重新编辑' ? '' : text)
  assert.deepEqual(getStandbyDraft(key).localFiles.map(file => file.name), ['note.txt'])
})

test('useStandbySend.submitDraft：/new 清空草稿，/clear /compact 提示需会话，命中插件命令走命令路径', async () => {
  const actions = stubPluginAction()
  const h = await mountHarness()
  const key = keyOf()
  const create = vi.spyOn(conversationsApi, 'create').mockRejectedValue(new Error('must not create'))
  updateStandbyDraft(key, { text: '/new', localFiles: [{ key: 'k', file: new File(['x'], 'a.txt'), name: 'a.txt', size: 1, mimeType: 'text/plain' }] })
  act(() => h.api().send.submitDraft())
  assert.equal(getStandbyDraft(key).text, '')
  assert.equal(getStandbyDraft(key).localFiles.length, 0)
  assert.equal(h.notices().at(-1)!.title, '已开始新草稿')

  for (const cmd of ['/clear', '/compact']) {
    updateStandbyDraft(key, { text: cmd })
    act(() => h.api().send.submitDraft())
    assert.match(String(h.notices().at(-1)!.title), new RegExp(cmd.replace('/', '\\/')))
  }
  updateStandbyDraft(key, { text: '/ping' })
  act(() => h.api().send.submitDraft())
  await act(async () => {})
  assert.deepEqual(actions, ['ping'])
  assert.equal(create.mock.calls.length, 0)
})

test('useStandbyProfileNavigation：resetEnvToDefault 与 switchProfile 保留草稿 ID 并登记聚焦请求', async () => {
  const custom = await mountHarness('assistant', 'remote-1')
  const draftId = keyOf('assistant', 'remote-1')
  updateStandbyDraft(draftId, { text: '自定义环境草稿', envCustomized: true, envNodeId: 'remote-1' })
  act(() => custom.api().navigation.resetEnvToDefault())
  assert.equal(getStandbyDraft(draftId).text, '自定义环境草稿')
  assert.equal(getStandbyDraft(draftId).envCustomized, false)
  assert.deepEqual(custom.store.getSnapshot().primaryTarget, { kind: 'agent', profileId: 'assistant', draftId })
  custom.unmount()

  const h = await mountHarness('assistant')
  let closed = 0
  act(() => h.api().navigation.switchProfile('assistant', () => { closed += 1 }))
  assert.equal(closed, 1)

  updateStandbyDraft(draftId, { text: '随行草稿' })
  act(() => h.api().navigation.switchProfile('coder'))
  assert.equal(getStandbyDraft(draftId).text, '随行草稿')
  assert.deepEqual(h.store.getSnapshot().primaryTarget, { kind: 'agent', profileId: 'coder', draftId })
  const focus = getStandbyFocusRequest()
  assert.ok(focus !== null && focus.profileId === 'coder' && focus.draftId === draftId && focus.explicit)
})
