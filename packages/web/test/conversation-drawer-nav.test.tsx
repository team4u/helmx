/**
 * 统一右舞台（RightStageShell）窄屏覆盖、历史后退、Activity 保活与每会话记忆回归。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'node:test'
import { act } from 'react'
import { flushMacrotask, waitForCondition } from './helpers/dom-harness.js'
import { readComposerText, setComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'
import { SPLIT_RATIO_STORAGE_KEY } from '../src/shell/split-ratio-model.js'
import { activeRightStageFrame } from '../src/lib/right-stage-model.js'
import {
  WIDE_PANEL,
  conversations,
  host,
  mockViewportWidth,
  mount,
  mountMemory,
  mountReal,
  observed,
  originalMatchMedia,
  reset,
  rightWorkbenchFixture,
  sendSseEvent,
  settle,
  storeHandle,
  summary,
} from './helpers/right-stage-nav-harness.js'

describe('conversation-right-stage-nav', () => {
  afterEach(() => {
    reset()
    window.matchMedia = originalMatchMedia
  }, { timeout: 60_000 })

  test('窄屏覆盖右舞台标签组：TabStrip 打开、激活、关闭单项、[收起] 无损折叠与桌面斜体预览', { timeout: 60_000 }, async () => {
    mockViewportWidth(false)
    await mount('#/c/1?right=wb/artifacts')
    assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'workbench', tab: 'artifacts' }])
    const overlayDialog = document.querySelector<HTMLElement>('.right-stage-overlay-dialog')
    const overlayCollapseBtn = overlayDialog?.querySelector<HTMLButtonElement>('.right-stage-tab-trailing .right-stage-collapse-btn') ?? null
    assert.ok(overlayDialog !== null, '< 1024px 应以单模态 Dialog 渲染')
    assert.ok(overlayDialog.querySelector('.right-stage-tab-bar') !== null, '顶部应挂载 <RightStageTabBar>')
    assert.ok(overlayCollapseBtn !== null, '右舞台收起按钮应位于标签栏尾部')
    assert.ok(document.activeElement === overlayDialog, '打开窄屏右舞台工作台时应聚焦 Dialog 容器本身')
    assert.ok(document.activeElement !== overlayCollapseBtn, '不得自动聚焦右上角收起按钮')
    assert.ok(document.querySelector('.helmx-tooltip-content') === null, '打开工作台时不得默认弹出收起按钮 Tooltip 浮层')

    // 工作台 -> 子会话 #11：同行平级追加页签而不替换已有工作台
    await act(async () => {
      storeHandle!.openRightConversation(11)
    })
    await settle()
    assert.deepEqual(observed?.rightStage.tabs, [
      { kind: 'workbench', tab: 'artifacts' },
      { kind: 'conversation', conversationId: 11 },
    ])
    assert.equal(observed?.rightStage.activeKey, 'c:11')
    assert.equal(document.querySelectorAll('.right-stage-tab-bar [role="tab"]').length, 2)

    // 再打开 #111 -> 通过标签页切换激活回 wb:primary:artifacts（非重排）
    await act(async () => {
      storeHandle!.openRightConversation(111)
    })
    await settle()
    assert.deepEqual(observed?.rightStage.tabs, [
      { kind: 'workbench', tab: 'artifacts' },
      { kind: 'conversation', conversationId: 11 },
      { kind: 'conversation', conversationId: 111 },
    ])
    const tabBtns = [...document.querySelectorAll<HTMLElement>('.right-stage-tab-bar [role="tab"]')]
    await act(async () => {
      tabBtns[0]!.click()
    })
    await settle()
    assert.equal(observed?.rightStage.activeKey, 'wb:primary:artifacts')
    assert.equal(observed?.rightStage.tabs.length, 3, '点击标签切换不得关闭或重排同行标签')

    // 溢出「全部标签」浮层在 zh-CN 下使用本地化 openTabsCount 文案
    await act(async () => {
      storeHandle!.setLocale('zh-CN')
    })
    await settle()
    const overflowBtn = document.querySelector<HTMLButtonElement>('.right-stage-tab-bar .helmx-tab-strip-overflow-btn')
    assert.ok(overflowBtn !== null, '多标签右舞台应渲染溢出标签按钮')
    await act(async () => {
      overflowBtn!.click()
    })
    await waitForCondition(() => document.querySelector('.helmx-tab-strip-popover') !== null)
    assert.match(document.querySelector('.helmx-tab-strip-popover')?.textContent ?? '', /3 个已打开标签页/)
    await act(async () => {
      overflowBtn!.click()
      storeHandle!.setLocale('en')
    })
    await settle()

    // closeOtherRightTabs / closeRightTabsToRight 契约
    await act(async () => {
      storeHandle!.closeRightTabsToRight('c:11')
    })
    await settle()
    assert.deepEqual(observed?.rightStage.tabs, [
      { kind: 'workbench', tab: 'artifacts' },
      { kind: 'conversation', conversationId: 11 },
    ])
    await act(async () => {
      storeHandle!.closeRightTab('c:11')
    })
    await settle()
    assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'workbench', tab: 'artifacts' }])

    // 点击尾部 [⇥ 收起] 无损折叠右舞台（保留内部标签组），再展开/关闭全部清理
    await act(async () => {
      storeHandle!.openRightConversation(11)
    })
    await settle()
    const collapseBtn = document.querySelector<HTMLButtonElement>(
      '.right-stage-overlay-dialog .right-stage-tab-trailing .right-stage-collapse-btn',
    )
    assert.ok(collapseBtn !== null)
    await act(async () => {
      collapseBtn!.click()
    })
    await settle()
    assert.equal(storeHandle!.rightOpen, false, '收起应隐藏右舞台')
    assert.equal(storeHandle!.rightCollapsed, true)
    assert.equal(observed?.rightStage.tabs.length, 2, '无损收起必须保留内部标签组')
    await act(async () => {
      storeHandle!.expandRightStage()
    })
    await settle()
    assert.equal(storeHandle!.rightOpen, true, 'expandRightStage 应原样重新展开保存的标签组')
    await act(async () => {
      storeHandle!.closeRightStage()
    })
    await settle()
    assert.deepEqual(observed?.rightStage.tabs, [], 'closeRightStage 应彻底清空右舞台标签组')

    // 桌面端斜体预览标签（openFilePreview / openArtifactPreview）复用预览槽与 pinRightTab 固定，窄屏退回 modal
    mockViewportWidth(true)
    await act(async () => {
      storeHandle!.openFilePreview({ conversationId: 1, path: 'src/App.tsx', startLine: 12 })
    })
    await settle()
    assert.equal(observed?.rightStage.previewKey, 'file:1:src/App.tsx')
    assert.ok(document.querySelector('.helmx-tab-strip-item.is-preview') !== null, '预览标签应带 is-preview 斜体类名')
    assert.ok(document.querySelector('[data-right-frame-kind="file"]') !== null)
    await act(async () => {
      storeHandle!.openArtifactPreview({ artifactId: 'art-55', conversationId: 1 })
    })
    await settle()
    assert.equal(observed?.rightStage.previewKey, 'artifact:art-55')
    assert.equal(observed?.rightStage.tabs.length, 1, '再次预览应原地复用单一预览槽位')
    assert.ok(document.querySelector('[data-right-frame-kind="artifact"]') !== null)
    await act(async () => {
      storeHandle!.pinRightTab('artifact:art-55')
    })
    await settle()
    assert.equal(observed?.rightStage.previewKey, undefined, 'pinRightTab 固定后预览槽清空')
    await act(async () => {
      storeHandle!.closeRightStage()
    })
    await settle()
    mockViewportWidth(false)
    await act(async () => {
      storeHandle!.openFilePreview({ conversationId: 1, path: 'src/narrow.ts', startLine: 3 })
    })
    assert.deepEqual(observed?.modal, { kind: 'workspace-file', conversationId: 1, path: 'src/narrow.ts', startLine: 3 })
    await act(async () => {
      storeHandle!.setActiveModal(null)
    })
  })

  test('浏览器后退同主屏切换激活右侧帧时保留同行背景页签', { timeout: 60_000 }, async () => {
    mockViewportWidth(false)
    await mount('#/c/1?right=wb/artifacts')
    assert.equal(observed?.workbenchOpen, true)
    await act(async () => {
      storeHandle!.openRightConversation(11)
    })
    await settle()
    assert.deepEqual(observed?.rightStage.tabs, [
      { kind: 'workbench', tab: 'artifacts' },
      { kind: 'conversation', conversationId: 11 },
    ])
    assert.equal(observed?.rightStage.activeKey, 'c:11')
    await act(async () => {
      window.history.back()
    })
    await waitForCondition(() => observed?.rightStage.activeKey === 'wb:primary:artifacts')
    assert.deepEqual(
      observed?.rightStage.tabs,
      [
        { kind: 'workbench', tab: 'artifacts' },
        { kind: 'conversation', conversationId: 11 },
      ],
      '同主屏历史回退仅切回激活页签，保留背景页签 #11',
    )
    assert.equal(observed?.workbenchOpen, true)
  })

  test('下层帧通过 <Activity> 保活：切换同行标签再切回，草稿输入不丢失', { timeout: 60_000 }, async () => {
    mockViewportWidth(true)
    await mount('#/c/1?right=c/11')
    const frame11 = document.querySelector<HTMLElement>('.right-stage-frame[data-right-frame-visible="true"] .right-stage-conv-frame')
    assert.ok(frame11 !== null, '右舞台 #11 帧应存在')
    const editor11 = await waitForComposerEditor(frame11)
    await act(async () => {
      setComposerText(editor11, '保留草稿内容')
    })
    await settle()

    // 打开 #111 为同行页签，再关闭/切回 #11
    await act(async () => {
      storeHandle!.openRightConversation(111)
    })
    await settle()
    assert.equal(
      document.querySelectorAll('.right-stage-frame[data-right-frame-visible="true"] .right-stage-conv-frame').length,
      1,
      '仅激活帧可见',
    )
    await act(async () => {
      storeHandle!.closeRightTab('c:111')
    })
    await settle()
    const restoredFrame = document.querySelector<HTMLElement>('.right-stage-frame[data-right-frame-visible="true"] .right-stage-conv-frame')!
    const restoredEditor = await waitForComposerEditor(restoredFrame)
    assert.equal(readComposerText(restoredEditor), '保留草稿内容', '切回同行页签时输入框草稿应经 <Activity> 完整保留')
  })

  test('右舞台平级标签（c:11 与 #11 · 工作台）、草稿保活、零嵌套条与 [Move to main]', { timeout: 60_000 }, async () => {
    mockViewportWidth(true)
    await mount('#/c/1?right=c/11', rightWorkbenchFixture())

    const convFrame = document.querySelector<HTMLElement>('.right-stage-conv-frame')
    assert.ok(convFrame !== null)
    assert.ok(
      convFrame.querySelector('.pane-actions button[aria-label^="Workbench"]') === null,
      '右舞台内不再渲染嵌套工作台按钮',
    )
    assert.ok(
      document.querySelector('.right-conv-surface-bar') === null,
      '右舞台会话不再渲染内联二级表面页签条',
    )

    // 在右侧会话输入草稿 -> 通过面板选择器/动作打开同会话工作台页签 -> 切回 c:11 草稿完整保留
    const chatEditor = await waitForComposerEditor(convFrame)
    await act(async () => {
      setComposerText(chatEditor, '平级标签切换草稿保活')
    })

    const pickerBtn = document.querySelector<HTMLButtonElement>('.right-stage-wb-picker-btn')
    assert.ok(pickerBtn !== null, '右舞台标签栏尾部应提供面板选择器')
    await act(async () => {
      storeHandle!.openRightWorkbench({ tab: 'plugin:sample/drawer-only', conversationId: 11 })
    })
    await settle()
    assert.deepEqual(observed?.rightStage.tabs, [
      { kind: 'conversation', conversationId: 11 },
      { kind: 'workbench', conversationId: 11, tab: 'plugin:sample/drawer-only' },
    ])
    assert.equal(observed?.workbenchOpen, true)
    assert.match(window.location.hash, /right=wb%4011%2Fplugin%3Asample%2Fdrawer-only/)
    const wbTabLabel = [...document.querySelectorAll<HTMLElement>('.right-stage-tab-bar [role="tab"]')]
      .find((el) => el.textContent?.includes('专属紧凑面板'))
      ?.textContent
    assert.ok(wbTabLabel?.includes('#11 · 专属紧凑面板'), `非主会话工作台标签应带 #11 上下文前缀，实际: ${wbTabLabel}`)

    // 切回 c:11：草稿完整保留
    const convTabBtn = [...document.querySelectorAll<HTMLElement>('.right-stage-tab-bar [role="tab"]')]
      .find((el) => el.getAttribute('data-tab-key') === 'c:11' || el.textContent?.includes('#11'))
    assert.ok(convTabBtn !== undefined)
    await act(async () => {
      convTabBtn!.click()
    })
    await settle()
    assert.equal(observed?.rightStage.activeKey, 'c:11')
    const restoredChatEditor = await waitForComposerEditor(document.querySelector<HTMLElement>('.right-stage-conv-frame')!)
    assert.equal(
      readComposerText(restoredChatEditor),
      '平级标签切换草稿保活',
    )

    // 点击 [Move to main] 将 #11 移至主屏；剩余右侧标签保存在原主会话 #1 的记忆中，切回 #1 可见
    const promoteBtn = document.querySelector<HTMLButtonElement>('.right-stage-promote-btn')
    assert.ok(promoteBtn !== null, '右舞台会话顶栏应提供 Move to main 按钮')
    await act(async () => {
      promoteBtn!.click()
    })
    await settle()
    assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 11 })
    assert.deepEqual(observed?.rightStage.tabs, [])

    await act(async () => {
      storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
    })
    await settle()
    assert.deepEqual(observed?.rightStage.tabs, [
      { kind: 'workbench', conversationId: 11, tab: 'plugin:sample/drawer-only' },
    ])
  })

  test('顶层预览弹窗（文件预览）与右舞台正交：打开与关闭预览不破坏右舞台标签组', { timeout: 60_000 }, async () => {
    mockViewportWidth(false)
    await mountReal('#/c/1?right=wb/artifacts')
    window.history.replaceState(null, '', '#/c/1?right=c/11')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(() => document.querySelector('.right-stage-overlay-dialog')?.getAttribute('data-right-tab-count') === '2')
    assert.ok(document.querySelector('.right-stage-overlay-dialog') !== null, '右舞台应打开')

    window.history.replaceState(null, '', '#/c/1?right=c/11&modal=file&conv=11&path=src/app.ts')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(() => document.querySelector('.preview-modal-body') !== null)
    assert.ok(document.querySelector('.right-stage-overlay-dialog') !== null, '文件预览打开时右舞台应保留在下方')
    assert.ok(document.querySelector('.preview-modal-body') !== null)

    const rightZ = Number(document.querySelector<HTMLElement>('.right-stage-overlay-dialog')?.style.zIndex || 0)
    const modalZ = Number(document.querySelector<HTMLElement>('.helmx-modal')?.style.zIndex || 0)
    assert.ok(modalZ > rightZ, `预览弹窗 zIndex(${modalZ}) 应高于右舞台(${rightZ})`)

    const previewClose = document.querySelector<HTMLButtonElement>('.helmx-modal-header button[aria-label="Close preview"]')
    assert.ok(previewClose !== null)
    await act(async () => {
      previewClose!.click()
    })
    await waitForCondition(() => document.querySelector('.preview-modal-body') === null)
    assert.ok(document.querySelector('.right-stage-overlay-dialog') !== null, '关预览后右舞台标签组完整保留')
    assert.equal(document.querySelector('.right-stage-overlay-dialog')?.getAttribute('data-right-tab-count'), '2')
  })

  test('右舞台 aria-label 展示有意义的会话标题，占位标题与空白回退标准文案', { timeout: 60_000 }, async () => {
    mockViewportWidth(false)
    await mount('#/c/1?right=c/11', {
      list: [
        summary(1),
        summary(11, 1, '排查构建失败'),
        summary(12, 1, 'Subagent 12'),
        summary(13, 1, '子代理 13'),
        summary(14, 1, '子会话 14'),
        summary(15, 1, '   '),
      ],
      detailMap: { 20: summary(20, 1, '详情兜底标题') },
    })
    const dialog = document.querySelector('.right-stage-overlay-dialog')
    assert.ok(dialog !== null)
    assert.equal(dialog!.getAttribute('aria-label'), 'Conversation #11 · 排查构建失败')

    for (const id of [12, 13, 14, 15] as const) {
      await act(async () => {
        storeHandle!.closeRightStage()
        storeHandle!.openRightConversation(id)
      })
      const dlg = document.querySelector('.right-stage-overlay-dialog')
      assert.ok(dlg !== null)
      assert.equal(dlg!.getAttribute('aria-label'), `Conversation #${id}`)
    }

    await act(async () => {
      storeHandle!.closeRightStage()
      storeHandle!.openRightConversation(20)
    })
    await waitForCondition(
      () => document.querySelector('.right-stage-overlay-dialog')?.getAttribute('aria-label') === 'Conversation #20 · 详情兜底标题',
    )
    assert.equal(
      document.querySelector('.right-stage-overlay-dialog')?.getAttribute('aria-label'),
      'Conversation #20 · 详情兜底标题',
    )
  })

  test('每会话独立记忆右侧标签组与折叠状态，主屏往返切换无损恢复', { timeout: 60_000 }, async () => {
    mockViewportWidth(true)
    await mount('#/c/1?right=wb/artifacts')
    await act(async () => {
      storeHandle!.openRightConversation(11)
    })
    await settle()
    assert.equal(observed?.rightStage.tabs.length, 2)

    // 切换主屏到干净 Root 会话 #999：右侧切换为 #999 的独立记忆（空）
    await act(async () => {
      storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 })
    })
    await settle()
    assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 999 })
    assert.deepEqual(observed?.rightStage.tabs, [], '离开 #1 切换到无记忆的 #999 时右舞台应为空')

    // 在 #999 下对照打开 #1 后无损收起，切回 #1 恢复 #1 的工作台+c:11，再切回 #999 恢复已折叠的 c:1
    await act(async () => {
      storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 }, { split: true })
    })
    await settle()
    await act(async () => {
      storeHandle!.collapseRightStage()
    })
    await settle()
    assert.equal(storeHandle!.rightOpen, false)
    assert.equal(storeHandle!.rightCollapsed, true)

    await act(async () => {
      storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 }, { history: 'push' })
    })
    await settle()
    assert.equal(storeHandle!.rightOpen, true)
    assert.equal(storeHandle!.rightCollapsed, false)
    assert.deepEqual(
      observed?.rightStage.tabs,
      [
        { kind: 'workbench', tab: 'artifacts' },
        { kind: 'conversation', conversationId: 11 },
      ],
      '切回 #1 应恢复 #1 原先展开的工作台与 c:11 标签',
    )

    await act(async () => {
      storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 }, { history: 'push' })
    })
    await settle()
    assert.equal(storeHandle!.rightOpen, false, '切回 #999 应保留其收起态')
    assert.equal(storeHandle!.rightCollapsed, true)
    assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'conversation', conversationId: 1 }], '且后台 c:1 标签仍在')
  })

})
