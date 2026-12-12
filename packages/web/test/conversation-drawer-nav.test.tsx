/**
 * 统一右舞台（RightStageShell）窄屏覆盖、历史后退、Activity 保活与每会话记忆回归。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { act } from 'react'
import { actClick, waitForCondition } from './helpers/dom-harness.js'
import { readComposerText, setComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'
import {
  mockViewportWidth,
  mount,
  mountReal,
  observed,
  originalMatchMedia,
  reset,
  rightWorkbenchFixture,
  settle,
  storeHandle,
  summary,
} from './helpers/right-stage-nav-harness.js'

const doAndSettle = async (fn: () => void): Promise<void> => {
  await act(async () => fn())
  await settle()
}
const navHash = async (hash: string): Promise<void> => {
  window.history.replaceState(null, '', hash)
  await act(async () => window.dispatchEvent(new HashChangeEvent('hashchange')))
}

describe('conversation-right-stage-nav', () => {
  afterEach(() => {
    reset()
    window.matchMedia = originalMatchMedia
  })

  test('窄屏覆盖右舞台标签组：TabStrip 打开、激活、关闭单项、[收起] 无损折叠与桌面斜体预览', async () => {
    const wbArt = { kind: 'workbench', tab: 'artifacts' }
    const conv11 = { kind: 'conversation', conversationId: 11 }
    mockViewportWidth(false)
    await mount('#/c/1?right=wb/artifacts')
    assert.deepEqual(observed?.rightStage.tabs, [wbArt])
    const overlayDialog = document.querySelector<HTMLElement>('.right-stage-overlay-dialog')!
    const overlayCollapseBtn =
      overlayDialog.querySelector<HTMLButtonElement>('.right-stage-tab-trailing .right-stage-collapse-btn')!
    assert.ok(overlayDialog && overlayDialog.querySelector('.right-stage-tab-bar') && overlayCollapseBtn)
    assert.ok(document.activeElement === overlayDialog && document.activeElement !== overlayCollapseBtn)
    assert.ok(document.querySelector('.helmx-tooltip-content') === null)

    await doAndSettle(() => storeHandle!.openRightConversation(11))
    assert.deepEqual(observed?.rightStage.tabs, [wbArt, conv11])
    assert.equal(observed?.rightStage.activeKey, 'c:11')
    assert.equal(document.querySelectorAll('.right-stage-tab-bar [role="tab"]').length, 2)

    await doAndSettle(() => storeHandle!.openRightConversation(111))
    assert.deepEqual(observed?.rightStage.tabs, [wbArt, conv11, { kind: 'conversation', conversationId: 111 }])
    await actClick(document.querySelector<HTMLElement>('.right-stage-tab-bar [role="tab"]')!)
    await settle()
    assert.equal(observed?.rightStage.activeKey, 'wb:primary:artifacts')
    assert.equal(observed?.rightStage.tabs.length, 3)

    await doAndSettle(() => storeHandle!.setLocale('zh-CN'))
    const overflowBtn = document.querySelector<HTMLButtonElement>('.right-stage-tab-bar .helmx-tab-strip-overflow-btn')!
    assert.ok(overflowBtn !== null)
    await actClick(overflowBtn)
    await waitForCondition(() => document.querySelector('.helmx-tab-strip-popover') !== null)
    assert.match(document.querySelector('.helmx-tab-strip-popover')?.textContent ?? '', /3 个已打开标签页/)
    await doAndSettle(() => {
      overflowBtn.click()
      storeHandle!.setLocale('en')
    })

    await doAndSettle(() => storeHandle!.closeRightTabsToRight('c:11'))
    assert.deepEqual(observed?.rightStage.tabs, [wbArt, conv11])
    await doAndSettle(() => storeHandle!.closeRightTab('c:11'))
    assert.deepEqual(observed?.rightStage.tabs, [wbArt])

    await doAndSettle(() => storeHandle!.openRightConversation(11))
    await actClick(
      document.querySelector<HTMLButtonElement>(
        '.right-stage-overlay-dialog .right-stage-tab-trailing .right-stage-collapse-btn'
      )!,
    )
    await settle()
    assert.equal(storeHandle!.rightOpen, false)
    assert.equal(storeHandle!.rightCollapsed, true)
    assert.equal(observed?.rightStage.tabs.length, 2)
    await doAndSettle(() => storeHandle!.expandRightStage())
    assert.equal(storeHandle!.rightOpen, true)
    await doAndSettle(() => storeHandle!.closeRightStage())
    assert.deepEqual(observed?.rightStage.tabs, [])

    mockViewportWidth(true)
    await doAndSettle(() => storeHandle!.openFilePreview({ conversationId: 1, path: 'src/App.tsx', startLine: 12 }))
    assert.equal(observed?.rightStage.previewKey, 'file:1:src/App.tsx')
    assert.ok(document.querySelector('.helmx-tab-strip-item.is-preview') &&
      document.querySelector('[data-right-frame-kind="file"]'))
    await doAndSettle(() => storeHandle!.openArtifactPreview({ artifactId: 'art-55', conversationId: 1 }))
    assert.equal(observed?.rightStage.previewKey, 'artifact:art-55')
    assert.equal(observed?.rightStage.tabs.length, 1)
    assert.ok(document.querySelector('[data-right-frame-kind="artifact"]') !== null)
    await doAndSettle(() => storeHandle!.pinRightTab('artifact:art-55'))
    assert.equal(observed?.rightStage.previewKey, undefined)
    await doAndSettle(() => storeHandle!.closeRightStage())

    mockViewportWidth(false)
    await act(async () => storeHandle!.openFilePreview({ conversationId: 1, path: 'src/narrow.ts', startLine: 3 }))
    assert.deepEqual(
      observed?.modal,
      { kind: 'workspace-file', conversationId: 1, path: 'src/narrow.ts', startLine: 3 },
    )
    await act(async () => storeHandle!.setActiveModal(null))
  })

  test('浏览器后退同主屏切换激活右侧帧时保留同行背景页签', async () => {
    mockViewportWidth(false)
    await mount('#/c/1?right=wb/artifacts')
    assert.equal(observed?.workbenchOpen, true)
    await doAndSettle(() => storeHandle!.openRightConversation(11))
    assert.deepEqual(observed?.rightStage.tabs, [
      { kind: 'workbench', tab: 'artifacts' },
      { kind: 'conversation', conversationId: 11 },
    ])
    assert.equal(observed?.rightStage.activeKey, 'c:11')
    await act(async () => window.history.back())
    await waitForCondition(() => observed?.rightStage.activeKey === 'wb:primary:artifacts')
    assert.deepEqual(observed?.rightStage.tabs, [
      { kind: 'workbench', tab: 'artifacts' },
      { kind: 'conversation', conversationId: 11 },
    ])
    assert.equal(observed?.workbenchOpen, true)
  })

  test('下层帧通过 <Activity> 保活：切换同行标签再切回，草稿输入不丢失', async () => {
    mockViewportWidth(true)
    await mount('#/c/1?right=c/11')
    const frame11 =
      document.querySelector<HTMLElement>(
        '.right-stage-frame[data-right-frame-visible="true"] .right-stage-conv-frame'
      )!
    assert.ok(frame11 !== null)
    const editor11 = await waitForComposerEditor(frame11)
    await doAndSettle(() => setComposerText(editor11, '保留草稿内容'))

    await doAndSettle(() => storeHandle!.openRightConversation(111))
    assert.equal(
      document.querySelectorAll('.right-stage-frame[data-right-frame-visible="true"] .right-stage-conv-frame').length,
      1,
    )
    await doAndSettle(() => storeHandle!.closeRightTab('c:111'))
    const restoredFrame =
      document.querySelector<HTMLElement>(
        '.right-stage-frame[data-right-frame-visible="true"] .right-stage-conv-frame'
      )!
    assert.equal(readComposerText(await waitForComposerEditor(restoredFrame)), '保留草稿内容')
  })

  test('右舞台平级标签（c:11 与 #11 · 工作台）、草稿保活、零嵌套条与 [Move to main]', async () => {
    mockViewportWidth(true)
    await mount('#/c/1?right=c/11', rightWorkbenchFixture())

    const convFrame = document.querySelector<HTMLElement>('.right-stage-conv-frame')!
    assert.ok(convFrame !== null)
    assert.ok(convFrame.querySelector('.pane-actions button[aria-label^="Workbench"]') === null)
    assert.ok(document.querySelector('.right-conv-surface-bar') === null)

    const chatEditor = await waitForComposerEditor(convFrame)
    await act(async () => setComposerText(chatEditor, '平级标签切换草稿保活'))
    assert.ok(document.querySelector('.right-stage-wb-picker-btn') !== null)
    await doAndSettle(() => storeHandle!.openRightWorkbench({ tab: 'plugin:sample/drawer-only', conversationId: 11 }))
    assert.deepEqual(observed?.rightStage.tabs, [
      { kind: 'conversation', conversationId: 11 },
      { kind: 'workbench', conversationId: 11, tab: 'plugin:sample/drawer-only' },
    ])
    assert.equal(observed?.workbenchOpen, true)
    assert.match(window.location.hash, /right=wb%4011%2Fplugin%3Asample%2Fdrawer-only/)
    const wbTabLabel = [...document.querySelectorAll<HTMLElement>('.right-stage-tab-bar [role="tab"]')]
      .find((el) => el.textContent?.includes('专属紧凑面板'))
      ?.textContent
    assert.ok(wbTabLabel?.includes('#11 · 专属紧凑面板'))

    const convTabBtn = [...document.querySelectorAll<HTMLElement>('.right-stage-tab-bar [role="tab"]')].find(
      (el) => el.getAttribute('data-tab-key') === 'c:11' || el.textContent?.includes('#11'),
    )!
    await actClick(convTabBtn)
    await settle()
    assert.equal(observed?.rightStage.activeKey, 'c:11')
    assert.equal(
      readComposerText(await waitForComposerEditor(document.querySelector<HTMLElement>('.right-stage-conv-frame')!)),
      '平级标签切换草稿保活',
    )

    await actClick(document.querySelector<HTMLButtonElement>('.right-stage-promote-btn')!)
    await settle()
    assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 11 })
    assert.deepEqual(observed?.rightStage.tabs, [])

    await doAndSettle(() => storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 }))
    assert.deepEqual(
      observed?.rightStage.tabs,
      [{ kind: 'workbench', conversationId: 11, tab: 'plugin:sample/drawer-only' }],
    )
  })

  test('顶层预览弹窗（文件预览）与右舞台正交：打开与关闭预览不破坏右舞台标签组', async () => {
    mockViewportWidth(false)
    await mountReal('#/c/1?right=wb/artifacts')
    await navHash('#/c/1?right=c/11')
    await waitForCondition(() => document.querySelector('.right-stage-overlay-dialog')?.getAttribute('data-right-tab-count') === '2')

    await navHash('#/c/1?right=c/11&modal=file&conv=11&path=src/app.ts')
    await waitForCondition(() => document.querySelector('.preview-modal-body') !== null)
    assert.ok(document.querySelector('.right-stage-overlay-dialog') !== null)

    const rightZ = Number(document.querySelector<HTMLElement>('.right-stage-overlay-dialog')?.style.zIndex || 0)
    const modalZ = Number(document.querySelector<HTMLElement>('.helmx-modal')?.style.zIndex || 0)
    assert.ok(modalZ > rightZ)

    await actClick(document.querySelector<HTMLButtonElement>('.helmx-modal-header button[aria-label="Close preview"]')!)
    await waitForCondition(() => document.querySelector('.preview-modal-body') === null)
    assert.equal(document.querySelector('.right-stage-overlay-dialog')?.getAttribute('data-right-tab-count'), '2')
  })

  test('右舞台 aria-label 展示有意义的会话标题，占位标题与空白回退标准文案', async () => {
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
    assert.equal(
      document.querySelector('.right-stage-overlay-dialog')?.getAttribute('aria-label'),
      'Conversation #11 · 排查构建失败',
    )

    for (const id of [12, 13, 14, 15] as const) {
      await act(async () => {
        storeHandle!.closeRightStage()
        storeHandle!.openRightConversation(id)
      })
      assert.equal(document.querySelector('.right-stage-overlay-dialog')?.getAttribute('aria-label'), `Conversation #${id}`)
    }

    await act(async () => {
      storeHandle!.closeRightStage()
      storeHandle!.openRightConversation(20)
    })
    await waitForCondition(
      () =>
        document.querySelector('.right-stage-overlay-dialog')
          ?.getAttribute('aria-label') === 'Conversation #20 · 详情兜底标题',
    )
  })

  test('每会话独立记忆右侧标签组与折叠状态，主屏往返切换无损恢复', async () => {
    mockViewportWidth(true)
    await mount('#/c/1?right=wb/artifacts')
    await doAndSettle(() => storeHandle!.openRightConversation(11))
    assert.equal(observed?.rightStage.tabs.length, 2)

    await doAndSettle(() => storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 }))
    assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 999 })
    assert.deepEqual(observed?.rightStage.tabs, [])

    await doAndSettle(() => storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 }, { split: true }))
    await doAndSettle(() => storeHandle!.collapseRightStage())
    assert.equal(storeHandle!.rightOpen, false)
    assert.equal(storeHandle!.rightCollapsed, true)

    await doAndSettle(() => storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 }, { history: 'push' }))
    assert.equal(storeHandle!.rightOpen, true)
    assert.equal(storeHandle!.rightCollapsed, false)
    assert.deepEqual(observed?.rightStage.tabs, [
      { kind: 'workbench', tab: 'artifacts' },
      { kind: 'conversation', conversationId: 11 },
    ])

    await doAndSettle(() => storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 }, { history: 'push' }))
    assert.equal(storeHandle!.rightOpen, false)
    assert.equal(storeHandle!.rightCollapsed, true)
    assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'conversation', conversationId: 1 }])
  })
})
