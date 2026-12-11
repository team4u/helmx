/**
 * 统一右舞台（RightStageShell）桌面端流内双栏、智能宽度、预览表面与 TabStrip 菜单回归。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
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

describe('conversation-right-stage-desktop', () => {
  afterEach(() => {
    reset()
    window.matchMedia = originalMatchMedia
  })

  test('桌面端 (>= 1024px) 流内双栏：智能宽度 (0.58/0.5 不缩窄、手动比例优先)、[Maximize/Restore]+Esc、双向 Dock 互斥与单新话题入口', async () => {
    mockViewportWidth(true)
    await mountReal('#/c/1?right=wb/artifacts', {
      list: conversations,
      ui: [WIDE_PANEL],
    })
    await waitForCondition(
      () =>
        host!.querySelector('.helmx-panes.has-right .helmx-right-pane .right-stage-shell.is-inline') !== null &&
        host!.querySelector('[data-helmx-panel="primary"] [data-composer-draft-managed="true"]') !== null,
    )

    const mainStage = host!.querySelector<HTMLElement>('main.helmx-main-stage')!
    const panesEl = host!.querySelector<HTMLElement>('.helmx-panes')!
    const primaryPane = host!.querySelector<HTMLElement>('.helmx-primary-pane')!
    const rightPane = host!.querySelector<HTMLElement>('.helmx-right-pane')!
    assert.ok(document.querySelector('.right-stage-overlay-backdrop') === null, '流内右舞台不应带模态遮罩')
    assert.equal(mainStage.hasAttribute('inert'), false)
    assert.equal(panesEl.style.getPropertyValue('--helmx-split-ratio'), '0.58', '紧凑工作台初始应 0.58 (右侧 42%)')

    // 切到 wide 插件工作台面板或压入子会话：自动放宽到 0.5 (50/50)
    window.history.replaceState(null, '', '#/c/1?right=wb/plugin%3Asample%2Fwide-inspector')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(() => panesEl.style.getPropertyValue('--helmx-split-ratio') === '0.5')
    assert.equal(panesEl.style.getPropertyValue('--helmx-split-ratio'), '0.5', 'wide 工作台应自动放宽为 0.5 (50/50)')

    // 返回紧凑 Artifacts 时在同一次会话内不自动缩窄回 0.58
    window.history.replaceState(null, '', '#/c/1?right=wb/artifacts')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await settle()
    assert.equal(panesEl.style.getPropertyValue('--helmx-split-ratio'), '0.5', '回切紧凑工作台时不应突兀缩窄')

    // 最大化右侧舞台：显式渲染 [← 退出放大] 并支持点击或 Esc 还原
    const maxBtn = rightPane.querySelector<HTMLButtonElement>('.right-stage-maximize-btn')
    assert.ok(maxBtn !== null, '桌面流内右舞台应提供最大化按钮')
    assert.equal(maxBtn!.getAttribute('aria-pressed'), 'false')
    assert.ok(rightPane.querySelector('.right-stage-exit-maximize-btn') === null)
    await act(async () => {
      maxBtn!.click()
    })
    await waitForCondition(() => panesEl.classList.contains('is-right-maximized'))
    assert.equal(primaryPane.hasAttribute('inert'), true, '最大化右舞台后主屏应 inert')
    assert.equal(maxBtn!.getAttribute('aria-pressed'), 'true')
    const exitMaxBtn = rightPane.querySelector<HTMLButtonElement>('.right-stage-exit-maximize-btn')
    assert.ok(exitMaxBtn !== null, '最大化时应在标签条左侧显式展示退出放大按钮')
    await act(async () => {
      exitMaxBtn!.click()
    })
    await waitForCondition(() => !panesEl.classList.contains('is-right-maximized'))

    await act(async () => {
      maxBtn!.click()
    })
    await waitForCondition(() => panesEl.classList.contains('is-right-maximized'))
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => !panesEl.classList.contains('is-right-maximized'))
    assert.equal(primaryPane.hasAttribute('inert'), false, '按 Escape 应还原分栏而不是关闭或中止')

    // 用户手动保存分栏比例后优先尊重存储值
    window.localStorage.setItem(SPLIT_RATIO_STORAGE_KEY, '0.62')
    window.history.replaceState(null, '', '#/c/1')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(() => host!.querySelector('.helmx-right-pane:not([hidden])') === null)
    assert.ok(host!.querySelector('.helmx-panes.has-right') === null, '折叠后 .helmx-panes 卸载 has-right 归还全宽')
    assert.ok(host!.querySelector('.helmx-right-pane[hidden]') !== null, '折叠后桌面右舞台隐藏保活不卸载')
    window.history.replaceState(null, '', '#/c/1?right=wb/artifacts')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(() => panesEl.style.getPropertyValue('--helmx-split-ratio') === '0.62')
    assert.equal(panesEl.style.getPropertyValue('--helmx-split-ratio'), '0.62', '用户手动比例应覆盖自动建议比例')

    // 双向互斥 1：打开可停靠文件预览并在侧边停靠 -> 自动折叠右舞台
    window.history.replaceState(null, '', '#/c/1?right=wb/artifacts&modal=file&conv=1&path=src/app.ts')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(() => document.querySelector('button[aria-label="Dock to side"]') !== null)
    const dockBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Dock to side"]')!
    await act(async () => {
      dockBtn.click()
    })
    await waitForCondition(
      () =>
        host!.querySelector('.helmx-shell.has-modal-dock') !== null &&
        host!.querySelector('.helmx-right-pane:not([hidden])') === null,
    )

    // 双向互斥 2：停靠态下通过地址栏重新打开右舞台 -> 自动最小化已停靠预览弹窗
    window.history.replaceState(null, '', '#/c/1?right=wb/artifacts&modal=file&conv=1&path=src/app.ts')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(
      () =>
        host!.querySelector('.helmx-right-pane:not([hidden])') !== null &&
        !host!.querySelector('.helmx-shell')!.classList.contains('has-modal-dock'),
    )

    // 右舞台子会话顶栏不渲染 [New topic]，主屏保留入口
    window.history.replaceState(null, '', '#/c/999?right=c/111')
    await act(async () => {
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitForCondition(() => host!.querySelector('.helmx-right-pane .right-stage-conv-frame .pane-topbar') !== null)
    const freshRightPane = host!.querySelector<HTMLElement>('.helmx-right-pane')!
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
    assert.equal(countNewTopic(freshRightPane), 0, '右舞台会话不得渲染新话题按钮')
    assert.equal(countNewTopic(primaryPane.querySelector('.conversation-window-stage')), 1, '主屏保留新话题入口')
  })

  test('桌面端 (>= 1024px) 按会话独立记忆与恢复完整伴随右舞台标签组；< 1024px 窄屏切走保持收起不误弹窗', async () => {
    try {
      mockViewportWidth(true)
      await mountMemory('#/c/1?right=wb/artifacts')
      await act(async () => {
        storeHandle!.openRightConversation(11)
      })
      await settle()
      assert.deepEqual(observed?.rightStage.tabs, [
        { kind: 'workbench', tab: 'artifacts' },
        { kind: 'conversation', conversationId: 11 },
      ])
      assert.ok(document.querySelector('.right-stage-shell.is-inline') !== null, '桌面端初始即应流内渲染')

      // 1. 切到 #999（干净打开），切回 #1 自动恢复 [wb/artifacts, c/11]
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 })
      })
      await settle()
      assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 999 })
      assert.deepEqual(observed?.rightStage.tabs, [], '#999 无记忆时应保持干净')
      assert.equal(window.location.hash, '#/c/999')

      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await settle()
      assert.deepEqual(
        observed?.rightStage.tabs,
        [
          { kind: 'workbench', tab: 'artifacts' },
          { kind: 'conversation', conversationId: 11 },
        ],
        '切回 #1 应自动恢复其完整伴随右舞台标签组',
      )
      assert.match(window.location.hash, /right=c%2F11/)
      assert.ok(document.querySelector('.right-stage-shell.is-inline') !== null)

      // 2. 各会话独立记忆：#999 打开工作台后，#999 <-> #1 各自独立恢复
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 })
      })
      await settle()
      await act(async () => {
        storeHandle!.openRightWorkbench({ tab: 'artifacts' })
      })
      await settle()
      assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'workbench', tab: 'artifacts' }])

      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await settle()
      assert.deepEqual(observed?.rightStage.tabs, [
        { kind: 'workbench', tab: 'artifacts' },
        { kind: 'conversation', conversationId: 11 },
      ])

      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 })
      })
      await settle()
      assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'workbench', tab: 'artifacts' }])

      // 3. 切往设置页后经 openSpace('conversations') 返回已固定的 #1，仍自动恢复记忆右舞台标签组
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 }, { tabMode: 'pinned' })
      })
      await settle()
      await act(async () => {
        storeHandle!.openTarget({ kind: 'profiles' })
      })
      await settle()
      assert.deepEqual(observed?.primary, { kind: 'profiles' })
      assert.deepEqual(observed?.rightStage.tabs, [], '离开会话进入设置页应收起伴随右舞台')

      await act(async () => {
        storeHandle!.openSpace('conversations')
      })
      await settle()
      assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 1 })
      assert.deepEqual(observed?.rightStage.tabs, [
        { kind: 'workbench', tab: 'artifacts' },
        { kind: 'conversation', conversationId: 11 },
      ])

      // 4. 在 #1 再次点击 #1 自身，右舞台保持打开
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await settle()
      assert.deepEqual(observed?.rightStage.tabs, [
        { kind: 'workbench', tab: 'artifacts' },
        { kind: 'conversation', conversationId: 11 },
      ])

      // 5. closeRightTab 更新记忆、closeRightStage 清空记忆
      await act(async () => {
        storeHandle!.closeRightTab('c:11')
      })
      await settle()
      assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'workbench', tab: 'artifacts' }])
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 })
      })
      await settle()
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await settle()
      assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'workbench', tab: 'artifacts' }], 'closeRightTab 关闭标签后切换回来应保持更新后的标签组')

      await act(async () => {
        storeHandle!.openRightConversation(11)
      })
      await settle()
      await act(async () => {
        storeHandle!.closeRightStage()
      })
      await settle()
      assert.deepEqual(observed?.rightStage.tabs, [])
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 })
      })
      await settle()
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await settle()
      assert.deepEqual(observed?.rightStage.tabs, [], 'closeRightStage 显式关闭后切换回来不得自动复活')

      // 6. 在 #999 浏览期间后台删除子会话 #11（SSE conversation.deleted），切回 #1 时不应复活已删 #11
      await act(async () => {
        storeHandle!.openRightWorkbench({ tab: 'artifacts' })
        storeHandle!.openRightConversation(11)
      })
      await settle()
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 })
      })
      await settle()
      assert.ok(sendSseEvent !== undefined)
      await act(async () => {
        sendSseEvent!(
          new TextEncoder().encode(
            `event: message\ndata: ${JSON.stringify({
              seq: 2,
              event: { type: 'conversation.deleted', conversationId: 11 },
            })}\n\n`,
          ),
        )
      })
      await settle()
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await settle()
      assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'workbench', tab: 'artifacts' }], '已删除的子会话 #11 应从 #1 记忆中裁剪')

      // 7. URL 外链真源：在同主会话 #1 下 hashchange 跳转到无 right 的 #/c/1 时无损收起并保留记忆（可随时按展开找回）
      window.history.replaceState(null, '', '#/c/1')
      await act(async () => {
        window.dispatchEvent(new HashChangeEvent('hashchange'))
      })
      await settle()
      assert.equal(storeHandle!.rightOpen, false)
      assert.equal(storeHandle!.rightCollapsed, true)
      assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'workbench', tab: 'artifacts' }])
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 })
      })
      await settle()
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await settle()
      assert.equal(storeHandle!.rightOpen, false, '外部无 right 导航收起后 #1 记忆保留收起态')
      assert.equal(storeHandle!.rightCollapsed, true)
      assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'workbench', tab: 'artifacts' }])

      // 8. 窄屏守卫（< 1024px）：覆盖弹窗下切走再切回无损保留标签但保持收起，绝不自动弹出模态右舞台
      mockViewportWidth(false)
      await mountMemory('#/c/1?right=wb/artifacts')
      assert.ok(document.querySelector('.right-stage-overlay-dialog') !== null, '窄屏应为模态右舞台')
      assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'workbench', tab: 'artifacts' }])
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 999 })
      })
      await settle()
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await settle()
      assert.equal(storeHandle!.rightOpen, false, '窄屏切走再切回不得自动弹出模态右舞台')
      assert.equal(storeHandle!.rightCollapsed, true, '窄屏切回时保留标签组并保持折叠态')
      assert.ok(document.querySelector('.right-stage-overlay-dialog') === null, '窄屏切回时不得弹出覆盖弹窗')
      assert.deepEqual(observed?.rightStage.tabs, [{ kind: 'workbench', tab: 'artifacts' }], '窄屏切回无损保留已开标签')
    } finally {
      window.matchMedia = originalMatchMedia
    }
  })

  test('端到端集成：桌面文件/产物点击挂载真实 PreviewSurface、预览槽复用与双击固定、active 保活切换及窄屏弹窗/深链回退', async () => {
    const origCreateObjectUrl = URL.createObjectURL
    const origRevokeObjectUrl = URL.revokeObjectURL
    let urlSeq = 0
    const liveUrls = new Set<string>()
    URL.createObjectURL = (() => {
      urlSeq += 1
      const url = `blob:e2e-preview-${urlSeq}`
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
          data: {
            id: 'in-10',
            text: 'Check workspace previews',
            origin: 'human',
            attachments: [artifactMeta],
          },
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
              const parsed = new URL(url, 'http://localhost')
              const filePath = parsed.searchParams.get('path') ?? ''
              fileFetches.set(filePath, (fileFetches.get(filePath) ?? 0) + 1)
              if (filePath === 'src/first.ts') {
                return new Response(
                  new Blob(['const a = 1\nconst b = 2\nconst target = 3\n'], { type: 'text/plain' }),
                  { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } },
                )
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

      await waitForCondition(
        () => host!.querySelectorAll('.msg-ai-body button.attachment-chip').length >= 2,
      )

      // 1. 桌面端点击 Markdown 工作区文件链接 -> 打开真实 <WorkspaceFileSurface> 且标签为斜体预览槽
      const firstChip = [...host!.querySelectorAll<HTMLButtonElement>('.msg-ai-body button.attachment-chip')].find(
        (btn) => btn.textContent?.includes('first.ts'),
      )
      assert.ok(firstChip !== undefined, '应渲染 first.ts 文件链接按钮')
      await act(async () => {
        firstChip.click()
      })

      await waitForCondition(
        () =>
          host!.querySelector(
            '.helmx-right-pane [data-preview-surface="file"] .preview-modal-code .code-line[data-line="3"]',
          ) !== null,
      )
      const tabStrip = host!.querySelector<HTMLElement>('.right-stage-tab-bar')!
      assert.ok(tabStrip !== null, '右舞台应挂载 TabStrip')
      assert.ok(host!.querySelector('main.helmx-main-stage > .workspace-tab-bar') !== null, '顶层工作区标签栏应跨越整个主舞台')
      assert.ok(
        host!.querySelector('.helmx-right-pane [data-preview-surface="file"] .preview-surface-toolbar') !== null,
        '右侧文件表面应渲染紧凑 .preview-surface-toolbar',
      )
      const firstTabItem = tabStrip.querySelector<HTMLElement>('[data-tab-key="file:1:src/first.ts"]')
      assert.ok(firstTabItem !== null && firstTabItem.getAttribute('data-preview') === 'true', '首次点击文件应为斜体预览标签')
      assert.ok(firstTabItem.classList.contains('is-preview'))
      assert.equal(
        host!.querySelector('.helmx-right-pane .code-line[data-line="3"]')?.getAttribute('data-highlighted'),
        'true',
        '文件预览表面应高亮 #L3 目标行',
      )

      // 2. 点击第二个文件 -> 原地复用单一预览槽位并切换真实 <WorkspaceFileSurface> 内容
      const secondChip = [...host!.querySelectorAll<HTMLButtonElement>('.msg-ai-body button.attachment-chip')].find(
        (btn) => btn.textContent?.includes('second.ts'),
      )
      assert.ok(secondChip !== undefined)
      await act(async () => {
        secondChip.click()
      })
      await waitForCondition(
        () =>
          (host!.querySelector('.helmx-right-pane [data-preview-surface="file"] .artifact-markdown-preview')?.textContent ?? '').includes(
            'Second File v1',
          ),
      )
      assert.equal(tabStrip.querySelectorAll('[role="tab"]').length, 1, '再次预览文件应原地复用预览槽位')
      assert.ok(tabStrip.querySelector('[data-tab-key="file:1:src/first.ts"]') === null)
      const secondTabItem = tabStrip.querySelector<HTMLElement>('[data-tab-key="file:1:src/second.ts"]')!
      assert.ok(secondTabItem !== null && secondTabItem.getAttribute('data-preview') === 'true')

      // 3. 双击预览标签将其固定（退出斜体预览态）
      const secondTabTrigger = secondTabItem.querySelector<HTMLButtonElement>('[role="tab"]')!
      await act(async () => {
        secondTabTrigger.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }))
      })
      await waitForCondition(() => secondTabItem.getAttribute('data-preview') === null)
      assert.equal(secondTabItem.classList.contains('is-preview'), false, '双击后应固定标签页')

      // 4. 点击产物链接 -> 新增斜体预览标签并挂载真实 <ArtifactPreviewSurface>；隐藏的 file 表面 active=false 不触发 focus 刷新
      const artifactChip = [...host!.querySelectorAll<HTMLButtonElement>('.msg-ai-body button.attachment-chip')].find(
        (btn) => btn.textContent?.includes('report'),
      )
      assert.ok(artifactChip !== undefined)
      await act(async () => {
        artifactChip.click()
      })
      await waitForCondition(
        () =>
          (host!.querySelector('.helmx-right-pane [data-preview-surface="artifact"] .artifact-markdown-preview')?.textContent ?? '').includes(
            'Artifact Report',
          ),
      )
      assert.equal(tabStrip.querySelectorAll('[role="tab"]').length, 2, '已固定文件标签旁应新增产物预览标签')
      const artifactTabItem = tabStrip.querySelector<HTMLElement>('[data-tab-key="artifact:art-e2e-1"]')!
      assert.ok(artifactTabItem.getAttribute('data-preview') === 'true')

      const secondFetchCountBeforeHiddenFocus = fileFetches.get('src/second.ts') ?? 0
      secondFileBody = '# Second File v2\n\nRevalidated on activate'
      await act(async () => {
        window.dispatchEvent(new Event('focus'))
      })
      await flushMacrotask(10)
      assert.equal(
        fileFetches.get('src/second.ts'),
        secondFetchCountBeforeHiddenFocus,
        '隐藏中的 WorkspaceFileSurface (active=false) 不得响应 focus 后台重验',
      )

      // 5. 切回 src/second.ts 标签 -> active 翻转为 true 并触发重验刷新正文
      await act(async () => {
        secondTabTrigger.click()
      })
      await waitForCondition(
        () =>
          (fileFetches.get('src/second.ts') ?? 0) > secondFetchCountBeforeHiddenFocus &&
          (
            host!.querySelector(
              '.right-stage-frame[data-right-frame-visible="true"] [data-preview-surface="file"] .artifact-markdown-preview',
            )?.textContent ?? ''
          ).includes('Second File v2'),
      )

      // 6. 窄屏 (< 1024px) 下点击文件/产物打开 activeModal；?modal=file 与 ?modal=artifact 深链仍渲染弹窗
      const collapseAllRight = host!.querySelector<HTMLButtonElement>('.right-stage-collapse-btn')!
      await act(async () => {
        collapseAllRight.click()
      })
      await waitForCondition(() => host!.querySelector('.helmx-right-pane:not([hidden])') === null)

      mockViewportWidth(false)
      await act(async () => {
        firstChip.click()
      })
      await waitForCondition(
        () =>
          document.querySelector('[role="dialog"].preview-modal .code-line[data-line="3"]') !== null,
      )
      assert.ok(document.querySelector('.right-stage-overlay-dialog') === null, '窄屏点击文件不得打开右舞台')
      assert.match(document.querySelector('[role="dialog"].preview-modal')?.textContent ?? '', /L3/)
      const closeFileModalBtn = document.querySelector<HTMLButtonElement>(
        '[role="dialog"].preview-modal button[aria-label="Close preview"]',
      )!
      await act(async () => {
        closeFileModalBtn.click()
      })
      await waitForCondition(() => document.querySelector('[role="dialog"].preview-modal') === null)

      await act(async () => {
        artifactChip.click()
      })
      await waitForCondition(
        () =>
          (document.querySelector('[role="dialog"].preview-modal .artifact-markdown-preview')?.textContent ?? '').includes(
            'Artifact Report',
          ),
      )
      const closeArtModalBtn = document.querySelector<HTMLButtonElement>(
        '[role="dialog"].preview-modal button[aria-label="Close preview"]',
      )!
      await act(async () => {
        closeArtModalBtn.click()
      })
      await waitForCondition(() => document.querySelector('[role="dialog"].preview-modal') === null)

      // 深链 ?modal=file 与 ?modal=artifact
      window.history.replaceState(null, '', '#/c/1?modal=file&conv=1&path=src%2Ffirst.ts&line=2')
      await act(async () => {
        window.dispatchEvent(new HashChangeEvent('hashchange'))
      })
      await waitForCondition(
        () =>
          document.querySelector('[role="dialog"].preview-modal .code-line[data-line="2"]')?.getAttribute('data-highlighted') === 'true',
      )

      window.history.replaceState(null, '', '#/c/1?modal=artifact&conv=1&id=art-e2e-1')
      await act(async () => {
        window.dispatchEvent(new HashChangeEvent('hashchange'))
      })
      await waitForCondition(
        () =>
          (document.querySelector('[role="dialog"].preview-modal .artifact-markdown-preview')?.textContent ?? '').includes(
            'Artifact Report',
          ),
      )
    } finally {
      reset()
      URL.createObjectURL = origCreateObjectUrl
      URL.revokeObjectURL = origRevokeObjectUrl
      window.matchMedia = originalMatchMedia
    }
  })

  test('右舞台 TabStrip 动作菜单（···）：screen/conversation 显示 Move to main 并晋升为主视图，workbench/file/artifact 不显示 Move to main', async () => {
    const screenUi = {
      pluginId: 'sample',
      surface: 'screen',
      spec: {
        id: 'board',
        label: 'Sample Board',
        title: 'Sample Board',
      },
    }
    mockViewportWidth(true)
    try {
      await mount('#/c/1?right=wb/artifacts', {
        list: conversations,
        ui: [screenUi],
      })
      await act(async () => {
        storeHandle!.openFilePreview({ conversationId: 1, path: 'src/app.ts' })
      })
      await act(async () => {
        storeHandle!.pinRightTab('file:1:src/app.ts')
        storeHandle!.openArtifactPreview({ artifactId: 'art-ctx-1', conversationId: 1 })
      })
      await act(async () => {
        storeHandle!.openTarget({ kind: 'screen', pluginId: 'sample', screenId: 'board' }, { split: true })
        storeHandle!.openRightConversation(11)
      })
      await settle()

      const openContextMenuForTab = async (tabKey: string): Promise<{ tabItem: HTMLElement; trigger: HTMLButtonElement; items: HTMLElement[] }> => {
        const tabItem = document.querySelector<HTMLElement>(
          `.right-stage-tab-bar .helmx-tab-strip-item[data-tab-key="${tabKey}"]`,
        )
        assert.ok(tabItem !== null, `应存在右舞台页签 ${tabKey}`)
        const trigger = tabItem.querySelector<HTMLButtonElement>('[role="tab"]')
        assert.ok(trigger !== null)
        const ctxEv = new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          button: 2,
          clientX: 64,
          clientY: 16,
        })
        await act(async () => {
          tabItem.dispatchEvent(ctxEv)
        })
        await waitForCondition(() => document.body.querySelector('[role="menu"]') !== null)
        assert.equal(ctxEv.defaultPrevented, true, `右舞台页签 ${tabKey} 右键应打开统一上下文菜单`)
        assert.equal(tabItem.getAttribute('data-context-menu-open'), 'true')
        return {
          tabItem,
          trigger,
          items: [...document.body.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')],
        }
      }

      const openMenuForTab = async (tabKey: string): Promise<HTMLElement[]> => {
        const tabItem = document.querySelector<HTMLElement>(
          `.right-stage-tab-bar .helmx-tab-strip-item[data-tab-key="${tabKey}"]`,
        )
        assert.ok(tabItem !== null, `应存在右舞台页签 ${tabKey}`)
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
        assert.equal(shiftCtxEv.defaultPrevented, false, 'Shift+右键应放行浏览器原生菜单')

        const trigger = tabItem.querySelector<HTMLButtonElement>('[role="tab"]')
        assert.ok(trigger !== null)
        await act(async () => {
          trigger.click()
        })
        await settle()

        const menuBtn = document.querySelector<HTMLButtonElement>('.right-stage-tab-bar .helmx-tab-strip-menu-btn')
        assert.ok(menuBtn !== null, `右舞台激活页签 ${tabKey} 时应显示 ··· 动作菜单按钮`)
        await act(async () => {
          menuBtn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }))
        })
        await waitForCondition(() => document.body.querySelector('[role="menu"]') !== null)
        return [...document.body.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')]
      }

      const dismissMenu = async (): Promise<void> => {
        const menu = document.body.querySelector<HTMLElement>('[role="menu"]')
        if (menu === null) return
        await act(async () => {
          menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
        })
        await waitForCondition(() => document.body.querySelector('[role="menu"]') === null)
        // Flush Radix FocusScope deferred onCloseAutoFocus timer before opening the next menu.
        await flushMacrotask(0)
      }

      // 1. workbench / file / artifact 页签（含右键与 ··· 菜单）不得包含 Move to main
      for (const nonPromotableKey of ['wb:primary:artifacts', 'file:1:src/app.ts', 'artifact:art-ctx-1']) {
        const ctxOpened = await openContextMenuForTab(nonPromotableKey)
        assert.ok(ctxOpened.items.length > 0, `${nonPromotableKey} 右键应渲染内置页签菜单项`)
        assert.equal(
          ctxOpened.items.some((el) => el.textContent?.trim() === 'Move to main'),
          false,
          `${nonPromotableKey} 右键菜单不得显示 Move to main`,
        )
        await dismissMenu()
        assert.equal(ctxOpened.tabItem.getAttribute('data-context-menu-open'), null)
        assert.ok(document.activeElement === ctxOpened.trigger, `${nonPromotableKey} Esc 关闭后应把焦点归还给页签按钮`)

        const items = await openMenuForTab(nonPromotableKey)
        assert.ok(items.length > 0, `${nonPromotableKey} 应渲染内置页签菜单项`)
        assert.equal(
          items.some((el) => el.textContent?.trim() === 'Move to main'),
          false,
          `${nonPromotableKey} 不得显示 Move to main`,
        )
        await dismissMenu()
      }

      // 2. screen 页签动作菜单显示 Move to main，点击后晋升为主视图；c/1 保留其伴生右舞台，screen 启用独立伴生右舞台
      const screenItems = await openMenuForTab('views:sample/board')
      const promoteScreenItem = screenItems.find((el) => el.textContent?.trim() === 'Move to main')
      assert.ok(promoteScreenItem !== undefined, 'screen 页签动作菜单应显示 Move to main')
      await act(async () => {
        promoteScreenItem.click()
      })
      await waitForCondition(() => observed?.primary.kind === 'screen')
      await flushMacrotask(0)
      assert.deepEqual(observed?.primary, { kind: 'screen', pluginId: 'sample', screenId: 'board' })
      assert.deepEqual(
        observed?.rightStage.tabs,
        [],
        '移至主屏后该 screen 使用自身独立伴生右舞台（初始为空，不混入 c/1 的右舞台）',
      )

      // 3. 切回 c/1 恢复其保留的右舞台（不含已移走的 screen），直接右键 conversation 页签执行 Move to main 晋升为主视图
      await act(async () => {
        storeHandle!.openTarget({ kind: 'conversation', conversationId: 1 })
      })
      await waitForCondition(() => observed?.primary.kind === 'conversation' && observed.primary.conversationId === 1)
      await settle()
      assert.equal(
        storeHandle!.rightStage.tabs.some((frame) => frame.kind === 'screen'),
        false,
        'c/1 记忆中已移走的 screen 页签已被移除',
      )
      const convCtx = await openContextMenuForTab('c:11')
      const promoteConvItem = convCtx.items.find((el) => el.textContent?.trim() === 'Move to main')
      assert.ok(promoteConvItem !== undefined, 'conversation 页签右键菜单应显示 Move to main')
      await act(async () => {
        promoteConvItem.click()
      })
      await waitForCondition(() => observed?.primary.kind === 'conversation' && observed.primary.conversationId === 11)
      assert.deepEqual(observed?.primary, { kind: 'conversation', conversationId: 11 })
      assert.equal(
        storeHandle!.rightStage.tabs.some((frame) => frame.kind === 'conversation' && frame.conversationId === 11),
        false,
        '移至主屏后该会话页签应从右舞台移除',
      )
    } finally {
      window.matchMedia = originalMatchMedia
    }
  })
})
