/**
 * 统一右舞台（RightStageShell）窄屏覆盖、历史后退、Activity 保活与每会话记忆回归。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { act } from 'react'
import { actClick, actKey, actType, mockMatchMedia, waitForCondition } from './helpers/dom-harness.js'
import { clickMenuItem } from './helpers/dom-interactions.js'
import { RIGHT_STAGE_OVERLAY_COMPACT_MAX_WIDTH, SPLIT_NARROW_MAX_WIDTH } from '../src/lib/types.js'
import { readComposerText, setComposerText, waitForComposerEditor } from './helpers/composer-editor-harness.js'
import {
  doAndSettle, mockViewportWidth, mount, mountReal, navHash, observed, originalMatchMedia,
  reset, rightWorkbenchFixture, settle, storeHandle, summary,
} from './helpers/right-stage-nav-harness.js'

const q = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel)
const qa = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => [...root.querySelectorAll<T>(sel)]
const wbArt = { kind: 'workbench', tab: 'artifacts' }, conv11 = { kind: 'conversation', conversationId: 11 }

describe('conversation-right-stage-nav', () => {
  afterEach(() => { reset(); window.matchMedia = originalMatchMedia })

  test('窄屏覆盖标签组、浏览器后退保留同行页签、收起折叠、桌面斜体预览与窄屏弹窗回退', async () => {
    mockViewportWidth(false)
    await mount('#/c/1?right=wb/artifacts')
    assert.deepEqual(observed?.rightStage.tabs, [wbArt])
    // Overlay merges navigation into the frame topbar: no separate tab bar, back + [N] live in the header.
    const dialog = q('.right-stage-overlay-dialog')!
    assert.ok(dialog && q('.right-stage-tab-bar', dialog) === null)
    const frameHeader = () => q('.right-stage-frame[data-right-frame-visible="true"] .pane-topbar')!
    assert.ok(frameHeader().querySelector('.right-stage-back-btn') && frameHeader().querySelector('.right-stage-tab-count-btn') && frameHeader().querySelector('.right-stage-tab-count-btn')!.getAttribute('data-count') === '1')
    assert.ok(document.activeElement === dialog && !q('.helmx-tooltip-content'))

    await doAndSettle(() => storeHandle!.openRightConversation(11))
    assert.deepEqual([observed?.rightStage.tabs, observed?.rightStage.activeKey, frameHeader().querySelector('.right-stage-tab-count-btn')!.getAttribute('data-count')], [[wbArt, conv11], 'c:11', '2'])

    // 浏览器后退切回 wb/artifacts 但保留同行 c:11
    await act(async () => window.history.back())
    await waitForCondition(() => observed?.rightStage.activeKey === 'wb:primary:artifacts')
    assert.deepEqual(observed?.rightStage.tabs, [wbArt, conv11])

    // The [N] switcher lists every tab and switches in one step from the merged header.
    await actClick(frameHeader().querySelector('.right-stage-tab-count-btn')!); await waitForCondition(() => q('.helmx-tab-switcher') !== null)
    assert.deepEqual(qa('.helmx-tab-switcher [data-tab-key]').map((el) => el.getAttribute('data-tab-key')), ['wb:primary:artifacts', 'c:11'])
    await actClick(q<HTMLButtonElement>('.helmx-tab-switcher [data-tab-key="c:11"] .helmx-tab-switcher-item')!); await settle()
    assert.equal(observed?.rightStage.activeKey, 'c:11')

    await doAndSettle(() => { storeHandle!.openRightConversation(111) })
    await actClick(frameHeader().querySelector('.right-stage-tab-count-btn')!); await waitForCondition(() => q('.helmx-tab-switcher') !== null)
    await doAndSettle(() => storeHandle!.setLocale('zh-CN'))
    assert.match(q('.helmx-tab-switcher')?.textContent ?? '', /3 个已打开标签页|3/)
    await doAndSettle(() => { storeHandle!.setLocale('en'); storeHandle!.setActiveModal(null) })
    await actKey(document.body, 'Escape'); await waitForCondition(() => q('.helmx-tab-switcher') === null)

    await doAndSettle(() => storeHandle!.closeRightTabsToRight('c:11'))
    assert.deepEqual(observed?.rightStage.tabs, [wbArt, conv11])
    await doAndSettle(() => storeHandle!.closeRightTab('c:11'))
    assert.deepEqual(observed?.rightStage.tabs, [wbArt])

    await doAndSettle(() => storeHandle!.openRightConversation(11))
    await actClick(frameHeader().querySelector('.right-stage-back-btn')!); await settle()
    assert.deepEqual([storeHandle!.rightOpen, storeHandle!.rightCollapsed, observed?.rightStage.tabs.length], [false, true, 2])
    await doAndSettle(() => storeHandle!.expandRightStage()); assert.equal(storeHandle!.rightOpen, true)
    await doAndSettle(() => storeHandle!.closeRightStage()); assert.deepEqual(observed?.rightStage.tabs, [])

    mockViewportWidth(true)
    await doAndSettle(() => storeHandle!.openFilePreview({ mode: 'preview', conversationId: 1, path: 'src/App.tsx', startLine: 12 }))
    assert.equal(observed?.rightStage.previewKey, 'file:1:src/App.tsx')
    assert.ok(q('.helmx-tab-strip-item.is-preview') && q('[data-right-frame-kind="file"]'))
    await doAndSettle(() => storeHandle!.openArtifactPreview({ mode: 'preview', artifactId: 'art-55', conversationId: 1 }))
    assert.equal(observed?.rightStage.previewKey, 'artifact:art-55')
    assert.ok(observed?.rightStage.tabs.length === 1 && q('[data-right-frame-kind="artifact"]'))
    await doAndSettle(() => storeHandle!.pinRightTab('artifact:art-55')); assert.equal(observed?.rightStage.previewKey, undefined)
    await doAndSettle(() => storeHandle!.closeRightStage())

    mockViewportWidth(false)
    await act(async () => storeHandle!.openFilePreview({ conversationId: 1, path: 'src/narrow.ts', startLine: 3 }))
    assert.deepEqual(observed?.modal, { kind: 'workspace-file', conversationId: 1, path: 'src/narrow.ts', startLine: 3 })
    await act(async () => storeHandle!.setActiveModal(null))
  })

  test('Activity 草稿保活、平级标签与 [Move to main]、每会话独立记忆', async () => {
    mockViewportWidth(true)
    await mount('#/c/1?right=c/11', rightWorkbenchFixture())
    const visibleConv = () => q('.right-stage-frame[data-right-frame-visible="true"] .right-stage-conv-frame')!
    assert.ok(visibleConv() && !q('.pane-actions button[aria-label^="Workbench"]', visibleConv()) && !q('.right-conv-surface-bar'))

    const ed = await waitForComposerEditor(visibleConv())
    await doAndSettle(() => setComposerText(ed, '保留草稿内容'))
    await doAndSettle(() => { storeHandle!.openRightConversation(11); storeHandle!.openRightConversation(111) })
    assert.equal(qa('.right-stage-frame[data-right-frame-visible="true"] .right-stage-conv-frame').length, 1)
    await doAndSettle(() => storeHandle!.closeRightTab('c:111'))
    assert.equal(readComposerText(await waitForComposerEditor(visibleConv())), '保留草稿内容')

    assert.ok(q('.right-stage-wb-picker-btn') !== null)
    await doAndSettle(() => storeHandle!.openRightWorkbench({ tab: 'plugin:sample/drawer-only', conversationId: 11 }))
    assert.deepEqual(observed?.rightStage.tabs, [conv11, { kind: 'workbench', conversationId: 11, tab: 'plugin:sample/drawer-only' }])
    assert.ok(observed?.workbenchOpen && /right=wb%4011%2Fplugin%3Asample%2Fdrawer-only/.test(window.location.hash))
    assert.ok(qa('.right-stage-tab-bar [role="tab"]').some((el) => el.textContent?.includes('#11 · 专属紧凑面板')))

    await actClick(qa('.right-stage-tab-bar [role="tab"]').find((el) => el.getAttribute('data-tab-key') === 'c:11' || el.textContent?.includes('#11'))!)
    await settle()
    assert.ok(observed?.rightStage.activeKey === 'c:11' && readComposerText(await waitForComposerEditor(visibleConv())) === '保留草稿内容')

    await act(async () => { q('.right-stage-tab-bar .helmx-tab-strip-menu-btn')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 })) })
    await waitForCondition(() => qa('[role="menuitem"]').some((item) => item.textContent?.trim() === 'Move to main tabs'))
    await clickMenuItem(qa('[role="menuitem"]').find((item) => item.textContent?.trim() === 'Move to main tabs')!); await settle()
    assert.deepEqual([observed?.primary, observed?.rightStage.tabs], [{ kind: 'conversation', conversationId: 11 }, []])
    await doAndSettle(() => storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 }))
    assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'workbench', conversationId: 11, tab: 'plugin:sample/drawer-only' }])

    // 每会话独立记忆折叠与标签组
    await mount('#/c/1?right=wb/artifacts')
    await doAndSettle(() => storeHandle!.openRightConversation(11))
    await doAndSettle(() => storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 }))
    assert.deepEqual([observed?.primary, observed?.rightStage.tabs], [{ kind: 'conversation', conversationId: 999 }, []])
    await doAndSettle(() => storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 }, { split: true }))
    await doAndSettle(() => storeHandle!.collapseRightStage())
    assert.deepEqual([storeHandle!.rightOpen, storeHandle!.rightCollapsed], [false, true])
    await doAndSettle(() => storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 }, { history: 'push' }))
    assert.deepEqual([storeHandle!.rightOpen, storeHandle!.rightCollapsed, observed?.rightStage.tabs], [true, false, [wbArt, conv11]])
    await doAndSettle(() => storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 }, { history: 'push' }))
    assert.deepEqual([storeHandle!.rightOpen, storeHandle!.rightCollapsed, observed?.rightStage.tabs], [false, true, [{ kind: 'conversation', conversationId: 1 }]])
  })

  test('窄屏工作台的标题和模型浮层在覆盖层内交互，收起后可直接恢复原页', async () => {
    mockMatchMedia((query) => query === `(max-width: ${RIGHT_STAGE_OVERLAY_COMPACT_MAX_WIDTH}px)` || query === `(max-width: ${SPLIT_NARROW_MAX_WIDTH}px)`)
    await mountReal('#/c/1?right=c/11')
    await waitForCondition(() => q('.right-stage-overlay-dialog .composer-model-button') !== null)
    const dialog = q('.right-stage-overlay-dialog')!
    const title = q('.pane-title-btn', dialog)!
    const model = q('.composer-model-button', dialog)!

    await actClick(title)
    await waitForCondition(() => q('.pane-title-popover', dialog) !== null)
    assert.match(q('.pane-title-popover', dialog)!.textContent ?? '', /会话 11/)
    await actKey(title, 'Escape')
    await waitForCondition(() => q('.pane-title-popover') === null)
    assert.ok(q('.right-stage-overlay-dialog') === dialog)

    assert.equal((await actKey(model, 'L', { ctrlKey: true, shiftKey: true })).defaultPrevented, true)
    await waitForCondition(() => q('.composer-model-popover[data-mode="next-turn"]', dialog) !== null)
    const search = q<HTMLInputElement>('.composer-model-search-input input', dialog)!
    assert.ok(search !== null)
    await act(async () => search.focus())
    assert.ok(document.activeElement === search)
    await actType(search, 'model')

    await actClick(q('.right-stage-back-btn', dialog)!)
    await waitForCondition(() => q('.right-stage-overlay-dialog') === null)
    const parked = q('.composer-model-popover')
    assert.ok(parked === null || parked.closest('.right-stage-shell[hidden]') !== null)
    await actClick(q('.helmx-primary-pane .conv-right-stage-restore-btn')!)
    await waitForCondition(() => q('.right-stage-overlay-dialog .composer-model-button') !== null)
    assert.ok(q('.composer-model-popover') === null)
  })

  test('顶层预览弹窗正交 z-index 与右舞台 aria-label 标题回退', async () => {
    mockViewportWidth(false)
    await mountReal('#/c/1?right=wb/artifacts')
    await navHash('#/c/1?right=c/11')
    await waitForCondition(() => q('.right-stage-overlay-dialog')?.getAttribute('data-right-tab-count') === '2')
    await navHash('#/c/1?right=c/11&modal=file&conv=11&path=src/app.ts')
    await waitForCondition(() => q('.preview-modal-body') !== null)
    assert.ok(q('.right-stage-overlay-dialog') && Number(q('.helmx-modal')?.style.zIndex || 0) > Number(q('.right-stage-overlay-dialog')?.style.zIndex || 0))
    await actClick(q<HTMLButtonElement>('.helmx-modal-header button[aria-label="Close preview"]')!)
    await waitForCondition(() => q('.preview-modal-body') === null)
    assert.equal(q('.right-stage-overlay-dialog')?.getAttribute('data-right-tab-count'), '2')

    await mount('#/c/1?right=c/11', {
      list: [summary(1), summary(11, 1, '排查构建失败'), summary(12, 1, 'Subagent 12'), summary(13, 1, '子代理 13'), summary(14, 1, '子会话 14'), summary(15, 1, '   ')],
      detailMap: { 20: summary(20, 1, '详情兜底标题') },
    })
    const label = () => q('.right-stage-overlay-dialog')?.getAttribute('aria-label')
    assert.equal(label(), 'Conversation #11 · 排查构建失败')
    for (const id of [12, 13, 14, 15] as const) {
      await act(async () => { storeHandle!.closeRightStage(); storeHandle!.openRightConversation(id) })
      assert.equal(label(), `Conversation #${id}`)
    }
    await act(async () => { storeHandle!.closeRightStage(); storeHandle!.openRightConversation(20) })
    await waitForCondition(() => label() === 'Conversation #20 · 详情兜底标题')
  })
})
