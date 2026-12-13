/**
 * 统一右舞台（RightStageShell）桌面端流内双栏、智能宽度、预览表面与 TabStrip 菜单回归。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { act } from 'react'
import { actClick, actKey, flushMacrotask, waitForCondition } from './helpers/dom-harness.js'
import { SPLIT_RATIO_STORAGE_KEY } from '../src/shell/split-ratio-model.js'
import { clearRightStageTabDirty, setRightStageTabDirty } from '../src/conversation/right-stage-dirty.js'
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
  sendSseEvent,
  settle,
  storeHandle,
  summary,
} from './helpers/right-stage-nav-harness.js'

const navHash = async (hash: string): Promise<void> => {
  window.history.replaceState(null, '', hash)
  await act(async () => {
    window.dispatchEvent(new HashChangeEvent('hashchange'))
  })
}
const doAndSettle = async (fn: () => void): Promise<void> => {
  await act(async () => fn())
  await settle()
}
const openConv = (id: number, opts?: { tabMode?: 'pinned' }) =>
  doAndSettle(() => storeHandle!.openTarget({ kind: 'conversation', conversationId: id }, opts))

describe('conversation-right-stage-desktop', () => {
  afterEach(() => {
    reset()
    window.matchMedia = originalMatchMedia
  })

  test('桌面端 (>= 1024px) 流内双栏：智能宽度 (0.58/0.5 不缩窄、手动比例优先)、[Maximize/Restore]+Esc、双向 Dock 互斥与单新话题入口', async () => {
    mockViewportWidth(true)
    await mountReal('#/c/1?right=wb/artifacts', { list: conversations, ui: [WIDE_PANEL] })
    await waitForCondition(
      () =>
        host!.querySelector('.helmx-panes.has-right .helmx-right-pane .right-stage-shell.is-inline') !== null &&
        host!.querySelector('[data-helmx-panel="primary"] [data-composer-draft-managed="true"]') !== null,
    )

    const mainStage = host!.querySelector<HTMLElement>('main.helmx-main-stage')!
    const panesEl = host!.querySelector<HTMLElement>('.helmx-panes')!
    const primaryPane = host!.querySelector<HTMLElement>('.helmx-primary-pane')!
    const rightPane = host!.querySelector<HTMLElement>('.helmx-right-pane')!
    const splitRatio = () => panesEl.style.getPropertyValue('--helmx-split-ratio')
    assert.ok(document.querySelector('.right-stage-overlay-backdrop') === null)
    assert.equal(mainStage.hasAttribute('inert'), false)
    assert.equal(splitRatio(), '0.58')

    await navHash('#/c/1?right=wb/plugin%3Asample%2Fwide-inspector')
    await waitForCondition(() => splitRatio() === '0.5')
    assert.equal(splitRatio(), '0.5')

    await navHash('#/c/1?right=wb/artifacts')
    await settle()
    assert.equal(splitRatio(), '0.5')

    const maxBtn = rightPane.querySelector<HTMLButtonElement>('.right-stage-maximize-btn')!
    assert.ok(maxBtn !== null)
    assert.equal(maxBtn.getAttribute('aria-pressed'), 'false')
    assert.ok(rightPane.querySelector('.right-stage-exit-maximize-btn') === null)
    await actClick(maxBtn)
    await waitForCondition(() => panesEl.classList.contains('is-right-maximized'))
    assert.equal(primaryPane.hasAttribute('inert'), true)
    assert.equal(maxBtn.getAttribute('aria-pressed'), 'true')
    const exitMaxBtn = rightPane.querySelector<HTMLButtonElement>('.right-stage-exit-maximize-btn')!
    assert.ok(exitMaxBtn !== null)
    await actClick(exitMaxBtn)
    await waitForCondition(() => !panesEl.classList.contains('is-right-maximized'))

    await actClick(maxBtn)
    await waitForCondition(() => panesEl.classList.contains('is-right-maximized'))
    await actKey(window, 'Escape')
    await waitForCondition(() => !panesEl.classList.contains('is-right-maximized'))
    assert.equal(primaryPane.hasAttribute('inert'), false)

    window.localStorage.setItem(SPLIT_RATIO_STORAGE_KEY, '0.62')
    await navHash('#/c/1')
    await waitForCondition(() => host!.querySelector('.helmx-right-pane:not([hidden])') === null)
    assert.ok(host!.querySelector('.helmx-panes.has-right') === null)
    assert.ok(host!.querySelector('.helmx-right-pane[hidden]') !== null)
    await navHash('#/c/1?right=wb/artifacts')
    await waitForCondition(() => splitRatio() === '0.62')
    assert.equal(splitRatio(), '0.62')

    await navHash('#/c/1?right=wb/artifacts&modal=file&conv=1&path=src/app.ts')
    await waitForCondition(() => document.querySelector('button[aria-label="Dock to side"]') !== null)
    await actClick(document.querySelector<HTMLButtonElement>('button[aria-label="Dock to side"]')!)
    await waitForCondition(
      () =>
        host!.querySelector('.helmx-shell.has-modal-dock') !== null &&
        host!.querySelector('.helmx-right-pane:not([hidden])') === null,
    )

    await navHash('#/c/1?right=wb/artifacts&modal=file&conv=1&path=src/app.ts')
    await waitForCondition(
      () =>
        host!.querySelector('.helmx-right-pane:not([hidden])') !== null &&
        !host!.querySelector('.helmx-shell')!.classList.contains('has-modal-dock'),
    )

    await navHash('#/c/999?right=c/111')
    await waitForCondition(() => host!.querySelector('.helmx-right-pane .right-stage-conv-frame .pane-topbar') !== null)
    const countNewTopic = (scope: Element | null): number =>
      scope === null
        ? 0
        : [...scope.querySelectorAll<HTMLButtonElement>('button')].filter(
            (b) =>
              b.getAttribute('aria-label') === 'New topic' &&
              b.closest('[hidden]') === null &&
              window.getComputedStyle(b).display !== 'none' &&
              b.closest('.helmx-pane')?.getAttribute('style')?.includes('display: none') !== true &&
              b.closest('[style*="display: none"]') === null,
          ).length
    assert.equal(countNewTopic(host!.querySelector<HTMLElement>('.helmx-right-pane')), 0)
    assert.equal(countNewTopic(primaryPane.querySelector('.conversation-window-stage')), 1)
  })

  test('桌面端 (>= 1024px) 按会话独立记忆与恢复完整伴随右舞台标签组；< 1024px 窄屏切走保持收起不误弹窗', async () => {
    const wbArt = { kind: 'workbench', tab: 'artifacts' }
    const conv11 = { kind: 'conversation', conversationId: 11 }
    try {
      mockViewportWidth(true)
      await mountMemory('#/c/1?right=wb/artifacts')
      await doAndSettle(() => storeHandle!.openRightConversation(11))
      assert.deepEqual(observed?.rightStage.tabs, [wbArt, conv11])
      assert.ok(document.querySelector('.right-stage-shell.is-inline') !== null)

      await openConv(999)
      assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 999 })
      assert.deepEqual(observed?.rightStage.tabs, [])
      assert.equal(window.location.hash, '#/c/999')

      await openConv(1)
      assert.deepEqual(observed?.rightStage.tabs, [wbArt, conv11])
      assert.match(window.location.hash, /right=c%2F11/)
      assert.ok(document.querySelector('.right-stage-shell.is-inline') !== null)

      await openConv(999)
      await doAndSettle(() => storeHandle!.openRightWorkbench({ tab: 'artifacts' }))
      assert.deepEqual(observed?.rightStage.tabs, [wbArt])

      await openConv(1)
      assert.deepEqual(observed?.rightStage.tabs, [wbArt, conv11])
      await openConv(999)
      assert.deepEqual(observed?.rightStage.tabs, [wbArt])

      await openConv(1, { tabMode: 'pinned' })
      await doAndSettle(() => storeHandle!.openTarget({ kind: 'profiles' }))
      assert.deepEqual(observed?.primary, { kind: 'profiles' })
      assert.deepEqual(observed?.rightStage.tabs, [])

      await doAndSettle(() => storeHandle!.openSpace('conversations'))
      assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 1 })
      assert.deepEqual(observed?.rightStage.tabs, [wbArt, conv11])

      await openConv(1)
      assert.deepEqual(observed?.rightStage.tabs, [wbArt, conv11])

      await doAndSettle(() => storeHandle!.closeRightTab('c:11'))
      assert.deepEqual(observed?.rightStage.tabs, [wbArt])
      await openConv(999)
      await openConv(1)
      assert.deepEqual(observed?.rightStage.tabs, [wbArt])

      await doAndSettle(() => storeHandle!.openRightConversation(11))
      await doAndSettle(() => storeHandle!.closeRightStage())
      assert.deepEqual(observed?.rightStage.tabs, [])
      await openConv(999)
      await openConv(1)
      assert.deepEqual(observed?.rightStage.tabs, [])

      await doAndSettle(() => {
        storeHandle!.openRightWorkbench({ tab: 'artifacts' })
        storeHandle!.openRightConversation(11)
      })
      await openConv(999)
      assert.ok(sendSseEvent !== undefined)
      await doAndSettle(() =>
        sendSseEvent!(
          new TextEncoder().encode(
            `event: message\ndata: ${JSON.stringify({
              seq: 2,
              event: { type: 'conversation.deleted', conversationId: 11 },
            })}\n\n`,
          ),
        ),
      )
      await openConv(1)
      assert.deepEqual(observed?.rightStage.tabs, [wbArt])

      await navHash('#/c/1')
      await settle()
      assert.equal(storeHandle!.rightOpen, false)
      assert.equal(storeHandle!.rightCollapsed, true)
      assert.deepEqual(observed?.rightStage.tabs, [wbArt])
      await openConv(999)
      await openConv(1)
      assert.equal(storeHandle!.rightOpen, false)
      assert.equal(storeHandle!.rightCollapsed, true)
      assert.deepEqual(observed?.rightStage.tabs, [wbArt])

      mockViewportWidth(false)
      await mountMemory('#/c/1?right=wb/artifacts')
      assert.ok(document.querySelector('.right-stage-overlay-dialog') !== null)
      assert.deepEqual(observed?.rightStage.tabs, [wbArt])
      await openConv(999)
      await openConv(1)
      assert.equal(storeHandle!.rightOpen, false)
      assert.equal(storeHandle!.rightCollapsed, true)
      assert.ok(document.querySelector('.right-stage-overlay-dialog') === null)
      assert.deepEqual(observed?.rightStage.tabs, [wbArt])
    } finally {
      window.matchMedia = originalMatchMedia
    }
  })

  test('端到端集成：桌面文件/产物点击挂载真实 PreviewSurface、预览槽复用与双击固定、active 保活切换及窄屏弹窗/深链回退', async () => {
    const origCreate = URL.createObjectURL
    const origRevoke = URL.revokeObjectURL
    let urlSeq = 0
    const liveUrls = new Set<string>()
    URL.createObjectURL = (() => {
      const url = `blob:e2e-preview-${++urlSeq}`
      liveUrls.add(url)
      return url
    }) as typeof URL.createObjectURL
    URL.revokeObjectURL = ((url: string) => {
      liveUrls.delete(url)
    }) as typeof URL.revokeObjectURL

    const fileFetches = new Map<string, number>()
    let secondFileBody = '# Second File v1\n\nInitial content'
    const artifactBody = '# Artifact Report\n\nDelivered output'
    const artifactMeta = {
      id: 'art-e2e-1',
      conversationId: 1,
      kind: 'upload',
      name: 'report.md',
      path: 'artifacts/1/report.md',
      mimeType: 'text/markdown',
      size: artifactBody.length,
      createdAt: 1767225600000,
    }
    const conv1Detail = {
      ...summary(1, undefined, 'E2E Preview Topic'),
      cwd: '/repo',
      entries: [
        {
          id: '10',
          kind: 'helmx.input',
          data: { id: 'in-10', text: 'Check workspace previews', origin: 'human', attachments: [artifactMeta] },
          createdAt: 1000,
        },
        {
          id: '11',
          kind: 'pi.assistant',
          model: [
            {
              role: 'assistant',
              content: [
                {
                  type: 'text',
                  text: 'Inspect [first.ts](src/first.ts#L3) and [second.ts](src/second.ts) plus [report](artifact:art-e2e-1).',
                },
              ],
            },
          ],
          createdAt: 2000,
        },
      ],
    }

    try {
      mockViewportWidth(true)
      await mountReal(
        '#/c/1',
        {
          list: [summary(1, undefined, 'E2E Preview Topic'), summary(11, 1, 'Child Topic')],
          detailMap: { 1: conv1Detail },
          onFetch: (url) => {
            if (url === '/api/conversations/1/artifacts') {
              return new Response(JSON.stringify([artifactMeta]), {
                status: 200,
                headers: { 'content-type': 'application/json' },
              })
            }
            if (url.includes('/api/artifacts/art-e2e-1/content')) {
              return new Response(new Blob([artifactBody], { type: 'text/markdown' }), { status: 200 })
            }
            if (url.includes('/api/conversations/1/files/content')) {
              const filePath = new URL(url, 'http://localhost').searchParams.get('path') ?? ''
              fileFetches.set(filePath, (fileFetches.get(filePath) ?? 0) + 1)
              if (filePath === 'src/first.ts') {
                return new Response(new Blob(
                  ['const a = 1\nconst b = 2\nconst target = 3\n'],
                  { type: 'text/plain' },
                ), {
                  status: 200,
                  headers: { 'content-type': 'text/plain; charset=utf-8' },
                })
              }
              if (filePath === 'src/second.ts') {
                return new Response(new Blob([secondFileBody], { type: 'text/markdown' }), {
                  status: 200,
                  headers: { 'content-type': 'text/markdown; charset=utf-8' },
                })
              }
            }
            return undefined
          },
        },
        { waitForRightStage: false },
      )

      await waitForCondition(() => host!.querySelectorAll('.msg-ai-body button.attachment-chip').length >= 2)
      const findChip = (label: string) =>
        [...host!.querySelectorAll<HTMLButtonElement>('.msg-ai-body button.attachment-chip')].find((b) =>
          b.textContent?.includes(label),
        )
      const firstChip = findChip('first.ts')!
      assert.ok(firstChip !== undefined)
      await actClick(firstChip)

      await waitForCondition(
        () =>
          host!.querySelector(
            '.helmx-right-pane [data-preview-surface="file"] .preview-modal-code .code-line[data-line="3"]'
          ) !==
          null,
      )
      const tabStrip = host!.querySelector<HTMLElement>('.right-stage-tab-bar')!
      assert.ok(tabStrip !== null)
      assert.ok(host!.querySelector('main.helmx-main-stage > .workspace-tab-bar') !== null)
      assert.ok(
        host!.querySelector('.helmx-right-pane [data-preview-surface="file"] .preview-surface-toolbar') !== null
      )
      const firstTabItem = tabStrip.querySelector<HTMLElement>('[data-tab-key="file:1:src/first.ts"]')!
      assert.ok(firstTabItem !== null && firstTabItem.getAttribute('data-preview') === 'true')
      assert.ok(firstTabItem.classList.contains('is-preview'))
      assert.equal(
        host!.querySelector('.helmx-right-pane .code-line[data-line="3"]')?.getAttribute('data-highlighted'),
        'true',
      )

      const secondChip = findChip('second.ts')!
      assert.ok(secondChip !== undefined)
      await actClick(secondChip)
      await waitForCondition(() =>
        (host!.querySelector(
          '.helmx-right-pane [data-preview-surface="file"] .artifact-markdown-preview'
        )?.textContent ?? '').includes(
          'Second File v1',
        ),
      )
      assert.equal(tabStrip.querySelectorAll('[role="tab"]').length, 1)
      assert.ok(tabStrip.querySelector('[data-tab-key="file:1:src/first.ts"]') === null)
      const secondTabItem = tabStrip.querySelector<HTMLElement>('[data-tab-key="file:1:src/second.ts"]')!
      assert.ok(secondTabItem !== null && secondTabItem.getAttribute('data-preview') === 'true')

      const secondTabTrigger = secondTabItem.querySelector<HTMLButtonElement>('[role="tab"]')!
      await act(async () => {
        secondTabTrigger.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
      })
      await waitForCondition(() => secondTabItem.getAttribute('data-preview') === null)
      assert.equal(secondTabItem.classList.contains('is-preview'), false)

      const artifactChip = findChip('report')!
      assert.ok(artifactChip !== undefined)
      await actClick(artifactChip)
      await waitForCondition(() =>
        (host!.querySelector(
          '.helmx-right-pane [data-preview-surface="artifact"] .artifact-markdown-preview'
        )?.textContent ?? '').includes(
          'Artifact Report',
        ),
      )
      assert.equal(tabStrip.querySelectorAll('[role="tab"]').length, 2)
      assert.equal(
        tabStrip.querySelector<HTMLElement>('[data-tab-key="artifact:art-e2e-1"]')?.getAttribute('data-preview'),
        'true',
      )

      const beforeHiddenFocus = fileFetches.get('src/second.ts') ?? 0
      secondFileBody = '# Second File v2\n\nRevalidated on activate'
      await act(async () => {
        window.dispatchEvent(new Event('focus'))
      })
      await flushMacrotask(10)
      assert.equal(fileFetches.get('src/second.ts'), beforeHiddenFocus)

      await actClick(secondTabTrigger)
      await waitForCondition(
        () =>
          (fileFetches.get('src/second.ts') ?? 0) > beforeHiddenFocus &&
          (
            host!.querySelector(
              '.right-stage-frame[data-right-frame-visible="true"] [data-preview-surface="file"] .artifact-markdown-preview',
            )?.textContent ?? ''
          ).includes('Second File v2'),
      )

      await actClick(host!.querySelector<HTMLButtonElement>('.right-stage-collapse-btn')!)
      await waitForCondition(() => host!.querySelector('.helmx-right-pane:not([hidden])') === null)

      const closeModal = async () => {
        await actClick(
          document.querySelector<HTMLButtonElement>(
            '[role="dialog"].preview-modal button[aria-label="Close preview"]'
          )!,
        )
        await waitForCondition(() => document.querySelector('[role="dialog"].preview-modal') === null)
      }
      mockViewportWidth(false)
      await actClick(firstChip)
      await waitForCondition(() => document.querySelector('[role="dialog"].preview-modal .code-line[data-line="3"]') !== null)
      assert.ok(document.querySelector('.right-stage-overlay-dialog') === null)
      assert.match(document.querySelector('[role="dialog"].preview-modal')?.textContent ?? '', /L3/)
      await closeModal()

      await actClick(artifactChip)
      await waitForCondition(() =>
        (document.querySelector(
          '[role="dialog"].preview-modal .artifact-markdown-preview'
        )?.textContent ?? '').includes(
          'Artifact Report',
        ),
      )
      await closeModal()

      await navHash('#/c/1?modal=file&conv=1&path=src%2Ffirst.ts&line=2')
      await waitForCondition(
        () =>
          document.querySelector(
            '[role="dialog"].preview-modal .code-line[data-line="2"]'
          )?.getAttribute('data-highlighted') ===
          'true',
      )

      await navHash('#/c/1?modal=artifact&conv=1&id=art-e2e-1')
      await waitForCondition(() =>
        (document.querySelector(
          '[role="dialog"].preview-modal .artifact-markdown-preview'
        )?.textContent ?? '').includes(
          'Artifact Report',
        ),
      )
    } finally {
      reset()
      URL.createObjectURL = origCreate
      URL.revokeObjectURL = origRevoke
      window.matchMedia = originalMatchMedia
    }
  })

  test('右舞台 TabStrip 动作菜单（···）：screen/conversation 显示 Move to main 并晋升为主视图，workbench/file/artifact 不显示 Move to main', async () => {
    const screenUi = {
      pluginId: 'sample',
      surface: 'screen',
      spec: { id: 'board', label: 'Sample Board', title: 'Sample Board' },
    }
    mockViewportWidth(true)
    try {
      await mount('#/c/1?right=wb/artifacts', { list: conversations, ui: [screenUi] })
      await act(async () => storeHandle!.openFilePreview({ conversationId: 1, path: 'src/app.ts' }))
      await act(async () => {
        storeHandle!.pinRightTab('file:1:src/app.ts')
        storeHandle!.openArtifactPreview({ artifactId: 'art-ctx-1', conversationId: 1 })
      })
      await doAndSettle(() => {
        storeHandle!.openTarget({ kind: 'screen', pluginId: 'sample', screenId: 'board' }, { split: true })
        storeHandle!.openRightConversation(11)
      })

      const findTab = (tabKey: string) => {
        const tabItem =
          document.querySelector<HTMLElement>(`.right-stage-tab-bar .helmx-tab-strip-item[data-tab-key="${tabKey}"]`)!
        assert.ok(tabItem !== null, `应存在右舞台页签 ${tabKey}`)
        const trigger = tabItem.querySelector<HTMLButtonElement>('[role="tab"]')!
        assert.ok(trigger !== null)
        return { tabItem, trigger }
      }
      const menuItems = () => [...document.body.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')]
      const openContextMenuForTab = async (tabKey: string) => {
        const { tabItem, trigger } = findTab(tabKey)
        const ctxEv = new MouseEvent(
          'contextmenu',
          { bubbles: true, cancelable: true, button: 2, clientX: 64, clientY: 16 },
        )
        await act(async () => {
          tabItem.dispatchEvent(ctxEv)
        })
        await waitForCondition(() => document.body.querySelector('[role="menu"]') !== null)
        assert.equal(ctxEv.defaultPrevented, true)
        assert.equal(tabItem.getAttribute('data-context-menu-open'), 'true')
        return { tabItem, trigger, items: menuItems() }
      }
      const openMenuForTab = async (tabKey: string) => {
        const { tabItem, trigger } = findTab(tabKey)
        const shiftCtxEv = new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          button: 2,
          shiftKey: true,
          clientX: 64,
          clientY: 16,
        })
        await act(async () => {
          tabItem.dispatchEvent(shiftCtxEv)
        })
        assert.equal(shiftCtxEv.defaultPrevented, false)
        await actClick(trigger)
        await settle()
        const menuBtn = document.querySelector<HTMLButtonElement>('.right-stage-tab-bar .helmx-tab-strip-menu-btn')!
        assert.ok(menuBtn !== null)
        await act(async () => {
          menuBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }))
        })
        await waitForCondition(() => document.body.querySelector('[role="menu"]') !== null)
        return menuItems()
      }
      const dismissMenu = async () => {
        const menu = document.body.querySelector<HTMLElement>('[role="menu"]')
        if (menu === null) return
        await actKey(menu, 'Escape')
        await waitForCondition(() => document.body.querySelector('[role="menu"]') === null)
        await flushMacrotask(0)
      }

      for (const key of ['wb:primary:artifacts', 'file:1:src/app.ts', 'artifact:art-ctx-1']) {
        const ctx = await openContextMenuForTab(key)
        assert.ok(ctx.items.length > 0)
        assert.equal(ctx.items.some((el) => el.textContent?.trim() === 'Move to main'), false)
        await dismissMenu()
        assert.equal(ctx.tabItem.getAttribute('data-context-menu-open'), null)
        assert.ok(document.activeElement === ctx.trigger)

        const items = await openMenuForTab(key)
        assert.ok(items.length > 0)
        assert.equal(items.some((el) => el.textContent?.trim() === 'Move to main'), false)
        await dismissMenu()
      }

      const promoteScreen =
        (await openMenuForTab('views:sample/board')).find((el) => el.textContent?.trim() === 'Move to main')!
      assert.ok(promoteScreen !== undefined)
      await actClick(promoteScreen)
      await waitForCondition(() => observed?.primary.kind === 'screen')
      await flushMacrotask(0)
      assert.deepEqual(observed?.primary, { kind: 'screen', pluginId: 'sample', screenId: 'board' })
      assert.deepEqual(observed?.rightStage.tabs, [])

      await openConv(1)
      await waitForCondition(() => observed?.primary.kind === 'conversation' && observed.primary.conversationId === 1)
      assert.equal(storeHandle!.rightStage.tabs.some((f) => f.kind === 'screen'), false)

      const promoteConv =
        (await openContextMenuForTab('c:11')).items.find((el) => el.textContent?.trim() === 'Move to main')!
      assert.ok(promoteConv !== undefined)
      await actClick(promoteConv)
      await waitForCondition(() => observed?.primary.kind === 'conversation' && observed.primary.conversationId === 11)
      assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 11 })
      assert.equal(
        storeHandle!.rightStage.tabs.some((f) => f.kind === 'conversation' && f.conversationId === 11),
        false,
      )
    } finally {
      window.matchMedia = originalMatchMedia
    }
  })

  test('右舞台支持跨会话锁定未显式绑定 ID 的工作台、暴露子任务父上下文并校验左右交换对象/脏态守卫', async () => {
    mockViewportWidth(true)
    try {
      const conv2 = summary(2, undefined, '会话 2')
      await mount('#/c/1', { list: [...conversations, conv2] })
      await settle()

      // 1) 在会话 #1 打开未显式绑定 conversationId 的 artifacts 工作台并锁定右舞台，切到会话 #2 时保持锁定 #1
      await doAndSettle(() => storeHandle!.openRightWorkbench({ tab: 'artifacts' }))
      await waitForCondition(() => host!.querySelector('.right-stage-shell.is-inline') !== null)
      const lockBtn = host!.querySelector<HTMLButtonElement>('.right-stage-lock-btn')!
      await actClick(lockBtn)
      await waitForCondition(() => observed?.rightStage.tabs.length === 1 && storeHandle!.rightLocked === true)

      await openConv(2)
      await waitForCondition(() => observed?.primary.kind === 'conversation' && observed.primary.conversationId === 2)
      const lockedWbTab = host!.querySelector<HTMLElement>('.right-stage-tab-bar .helmx-tab-strip-item[data-tab-key="wb:primary:artifacts"]')!
      assert.equal(lockedWbTab.textContent?.includes('#1'), true)

      // 不可交换对象（workbench）下交换按钮禁用
      const swapBtnOnWb = host!.querySelector<HTMLButtonElement>('.right-stage-swap-btn')!
      assert.equal(swapBtnOnWb.disabled, true)

      await actClick(lockBtn)
      await waitForCondition(() => storeHandle!.rightLocked === false)

      // 2) 打开子任务 #11（parentConversationId: 1）：Tab 带父上下文 tooltip，··· 菜单含 Open parent (#1)，干净时可执行左右交换
      await doAndSettle(() => storeHandle!.openTarget({ kind: 'conversation', conversationId: 11 }, { split: true }))
      await waitForCondition(() => host!.querySelector('.right-stage-tab-bar .helmx-tab-strip-item[data-tab-key="c:11"]') !== null)
      const subTab = host!.querySelector<HTMLElement>('.right-stage-tab-bar .helmx-tab-strip-item[data-tab-key="c:11"]')!
      const subTrigger = subTab.querySelector<HTMLButtonElement>('[role="tab"]')!
      assert.match(subTrigger.getAttribute('title') ?? '', /#1/)

      const menuBtn = host!.querySelector<HTMLButtonElement>('.right-stage-tab-bar .helmx-tab-strip-menu-btn')!
      await act(async () => {
        menuBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }))
      })
      await waitForCondition(() => document.body.querySelector('[role="menu"]') !== null)
      const menuItems = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      assert.ok(menuItems.some((el) => /Open parent \(#1\)/.test(el.textContent ?? '')))
      await actKey(document.body.querySelector('[role="menu"]')!, 'Escape')
      await waitForCondition(() => document.body.querySelector('[role="menu"]') === null)

      // 脏态保护：右舞台存在未保存状态时阻止交换，清理后恢复可交换
      await act(async () => {
        setRightStageTabDirty('c:11', true)
      })
      const swapBtnWhenDirty = host!.querySelector<HTMLButtonElement>('.right-stage-swap-btn')!
      assert.equal(swapBtnWhenDirty.disabled, true)
      assert.match(swapBtnWhenDirty.getAttribute('aria-label') ?? '', /unsaved edits/)
      await act(async () => {
        clearRightStageTabDirty('c:11')
      })

      const swapBtnEnabled = host!.querySelector<HTMLButtonElement>('.right-stage-swap-btn')!
      assert.equal(swapBtnEnabled.disabled, false)
      await actClick(swapBtnEnabled)
      await waitForCondition(() => observed?.primary.kind === 'conversation' && observed.primary.conversationId === 11)
      assert.equal(
        storeHandle!.rightStage.tabs.some((f) => f.kind === 'conversation' && f.conversationId === 2),
        true,
      )
    } finally {
      window.matchMedia = originalMatchMedia
    }
  })
})
