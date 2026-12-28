/**
 * 统一右舞台（RightStageShell）桌面端流内双栏、智能宽度、预览表面与 TabStrip 菜单回归。
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test, vi } from 'vitest'
import { act } from 'react'
import { actClick, actKey, flushMacrotask, mockMatchMedia, waitForCondition } from './helpers/dom-harness.js'
import { trackObjectUrls } from './helpers/preview.js'
import { jsonOk } from './helpers/fetch-stub.js'
import { makeAssistantEntry, makeUserEntry } from './helpers/fixtures.js'
import { SPLIT_RATIO_STORAGE_KEY } from '../src/shell/split-ratio-model.js'
import { isApplePlatform } from '../src/shell/shortcuts-model.js'
import {
  WIDE_PANEL, conversations, doAndSettle, host, mockViewportWidth, mount, mountMemory, mountReal,
  navHash, observed, originalMatchMedia, reset, sendSseEvent, settle, storeHandle, summary,
} from './helpers/right-stage-nav-harness.js'

const openConv = (id: number, opts?: { tabMode?: 'pinned' }) => doAndSettle(() => storeHandle!.openTarget({ kind: 'conversation', conversationId: id }, opts))
const q = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => root.querySelector<T>(sel)
const qa = <T extends Element = HTMLElement>(sel: string, root: ParentNode = document) => [...root.querySelectorAll<T>(sel)]

describe('conversation-right-stage-desktop', () => {
  afterEach(() => { reset(); window.matchMedia = originalMatchMedia })

  test('桌面端 (>= 1024px) 流内双栏：智能宽度 (0.58/0.5 不缩窄、手动比例优先)、[Maximize/Restore]+Esc、弹窗原位全屏与单新话题入口', async () => {
    mockViewportWidth(true)
    await mountReal('#/c/1?right=wb/artifacts', { list: conversations, ui: [WIDE_PANEL] })
    await waitForCondition(() => q('.helmx-panes.has-right .helmx-right-pane .right-stage-shell.is-inline', host!) !== null && q('[data-helmx-panel="primary"] [data-composer-draft-managed="true"]', host!) !== null)

    const panesEl = q('.helmx-panes', host!)!, primaryPane = q('.helmx-primary-pane', host!)!, rightPane = q('.helmx-right-pane', host!)!
    const splitRatio = () => panesEl.style.getPropertyValue('--helmx-split-ratio')
    assert.ok(!q('.right-stage-overlay-backdrop') && !q('main.helmx-main-stage', host!)!.hasAttribute('inert') && splitRatio() === '0.58')

    await navHash('#/c/1?right=wb/plugin%3Asample%2Fwide-inspector')
    await waitForCondition(() => splitRatio() === '0.5')
    await navHash('#/c/1?right=wb/artifacts'); await settle()
    assert.equal(splitRatio(), '0.5')

    // Maximize/restore is a single highlighted toggle in the trailing cluster; no second exit button.
    const maxBtn = q<HTMLButtonElement>('.right-stage-maximize-btn', rightPane)!
    assert.ok(maxBtn.getAttribute('aria-pressed') === 'false' && maxBtn.classList.contains('btn-ghost') && q('.helmx-tab-strip-leading', rightPane) === null)
    await actClick(maxBtn); await waitForCondition(() => panesEl.classList.contains('is-right-maximized'))
    assert.ok(primaryPane.hasAttribute('inert') && maxBtn.getAttribute('aria-pressed') === 'true' && maxBtn.classList.contains('btn-primary'))
    assert.equal(maxBtn.getAttribute('aria-label'), 'Restore workbench width')
    assert.equal(q('.right-stage-exit-maximize-btn', rightPane), null)
    await actClick(maxBtn); await waitForCondition(() => !panesEl.classList.contains('is-right-maximized'))
    assert.ok(maxBtn.getAttribute('aria-pressed') === 'false' && maxBtn.classList.contains('btn-ghost'))

    await actClick(maxBtn); await waitForCondition(() => panesEl.classList.contains('is-right-maximized'))
    await actKey(window, 'Escape'); await waitForCondition(() => !panesEl.classList.contains('is-right-maximized'))
    assert.equal(primaryPane.hasAttribute('inert'), false)

    window.localStorage.setItem(SPLIT_RATIO_STORAGE_KEY, '0.62')
    await navHash('#/c/1'); await waitForCondition(() => q('.helmx-right-pane:not([hidden])', host!) === null)
    assert.ok(!q('.helmx-panes.has-right', host!) && q('.helmx-right-pane[hidden]', host!) !== null)
    await navHash('#/c/1?right=wb/artifacts'); await waitForCondition(() => splitRatio() === '0.62')

    await navHash('#/c/1?right=wb/artifacts&modal=skill&conv=1&id=example')
    await waitForCondition(() => !!q('.skill-preview-modal [aria-label="Fullscreen"]'))
    await actClick(q('.skill-preview-modal [aria-label="Fullscreen"]'))
    await waitForCondition(() => !!q('.skill-preview-modal.helmx-modal-fullscreen'))
    await actClick(q('.skill-preview-modal [aria-label="Exit fullscreen"]'))
    assert.ok(q('.helmx-right-pane:not([hidden])', host!) === rightPane && splitRatio() === '0.62')

    const reader = q('.skill-preview-modal')!
    await doAndSettle(() => mockViewportWidth(false))
    assert.ok(reader.isConnected && !reader.closest('[aria-hidden="true"]') && !q('.right-stage-overlay-dialog'))
    await navHash('#/c/1?right=wb/artifacts')
    await waitForCondition(() => !!q('.right-stage-overlay-dialog'))
    await doAndSettle(() => mockViewportWidth(true))
    await navHash('#/c/999?right=c/111')
    await waitForCondition(() => q('.helmx-right-pane .right-stage-conv-frame .pane-topbar', host!) !== null)
    // One new-topic entry per main stage: the workspace tab bar `+` (the sidebar keeps the role
    // picker); neither the primary nor the right-hand conversation repeats it in its top bar.
    const countNewTopic = (scope: Element | null) =>
      scope === null ? 0 : qa<HTMLButtonElement>('button', scope).filter((b) =>
        b.getAttribute('aria-label') === 'New topic' && !b.closest('[hidden]') && window.getComputedStyle(b).display !== 'none' &&
        b.closest('.helmx-pane')?.getAttribute('style')?.includes('display: none') !== true && !b.closest('[style*="display: none"]'),
      ).length
    assert.deepEqual([countNewTopic(q('.workspace-tab-bar', host!)), countNewTopic(q('.conversation-window-stage', primaryPane)), countNewTopic(q('.helmx-right-pane', host!))], [1, 0, 0])
    assert.ok(q('.helmx-right-pane .conv-new-topic-btn', host!) === null && q('.conversation-window-stage .conv-new-topic-btn', host!) === null)
  })

  test('会话详情加载失败（503）时可恢复右侧舞台，重试成功后工作台按钮可切回原分屏页', async () => {
    mockViewportWidth(true)
    let failDetail = true
    await mountReal('#/c/1?right=overview', {
      list: conversations,
      onFetch: (url, init) => (failDetail && /^\/api\/conversations\/1(?:\?|$)/.test(url) && (init?.method ?? 'GET') === 'GET' ? new Response('detail down', { status: 503 }) : undefined),
    }, { waitForRightStage: false })
    const inlineOpen = (): boolean => q('.helmx-panes.has-right .helmx-right-pane:not([hidden])', host!) !== null
    await waitForCondition(() => q('.pane-error[role="alert"]', host!) !== null && inlineOpen())
    assert.ok(q('.conversation-topbar', host!) === null)

    await actClick(q<HTMLButtonElement>('.right-stage-collapse-btn', host!)!)
    await waitForCondition(() => !inlineOpen() && q('.helmx-right-pane[hidden]', host!) !== null)
    const restoreBtn = q<HTMLButtonElement>('[data-testid="workspace-tab-split-expand-btn"]', host!)
    assert.ok(restoreBtn !== null, 'the tab bar restores a collapsed right stage while the conversation top bar is missing')
    await actClick(restoreBtn)
    await waitForCondition(() => inlineOpen())

    // The workbench button retains the overview page and toggles back to it.
    failDetail = false
    await actClick(q<HTMLButtonElement>('.pane-error-actions button', host!)!)
    await waitForCondition(() => q('.conversation-topbar button[aria-label="Workbench"]', host!) !== null)
    const workbenchButton = q<HTMLButtonElement>('.conversation-topbar button[aria-label="Workbench"]', host!)!
    await actClick(workbenchButton)
    await waitForCondition(() => q('[data-tab-key="wb:1:artifacts"] [aria-selected="true"]', host!) !== null)
    await actClick(workbenchButton)
    await waitForCondition(() => inlineOpen() && q('[data-tab-key="overview"] [aria-selected="true"]', host!) !== null)
  })

  test('桌面端按会话独立记忆与恢复伴随右舞台标签组；窄屏切走保持收起不误弹窗', async () => {
    const wbArt = { kind: 'workbench', conversationId: 1, tab: 'artifacts' }, conv11 = { kind: 'conversation', conversationId: 11 }
    mockViewportWidth(true)
    await mountMemory('#/c/1?right=wb@1/artifacts')
    await doAndSettle(() => storeHandle!.openRightConversation(11))
    assert.deepEqual(observed?.rightStage.tabs, [wbArt, conv11])
    assert.ok(q('.right-stage-shell.is-inline') !== null)

    await openConv(999)
    assert.deepEqual([observed?.primary, observed?.rightStage.tabs, window.location.hash], [{ kind: 'conversation', conversationId: 999 }, [], '#/c/999'])
    await openConv(1)
    assert.deepEqual(observed?.rightStage.tabs, [wbArt, conv11])
    assert.ok(/right=c%2F11/.test(window.location.hash) && q('.right-stage-shell.is-inline'))

    await openConv(999); await doAndSettle(() => storeHandle!.openRightWorkbench({ tab: 'artifacts' }))
    const wb999 = { ...wbArt, conversationId: 999 }
    assert.deepEqual(observed?.rightStage.tabs, [wb999])
    await openConv(1); assert.deepEqual(observed?.rightStage.tabs, [wbArt, conv11])
    await openConv(999); assert.deepEqual(observed?.rightStage.tabs, [wb999])

    await openConv(1, { tabMode: 'pinned' })
    await doAndSettle(() => storeHandle!.openTarget({ kind: 'profiles' }))
    assert.deepEqual([observed?.primary, observed?.rightStage.tabs], [{ kind: 'profiles' }, []])
    await doAndSettle(() => storeHandle!.openSpace('conversations'))
    assert.deepEqual([observed?.primary, observed?.rightStage.tabs], [{ kind: 'conversation', conversationId: 1 }, [wbArt, conv11]])

    await doAndSettle(() => storeHandle!.closeRightTab('c:11'))
    await openConv(999); await openConv(1); assert.deepEqual(observed?.rightStage.tabs, [wbArt])

    await doAndSettle(() => storeHandle!.openRightConversation(11))
    await doAndSettle(() => storeHandle!.closeRightStage())
    await openConv(999); await openConv(1); assert.deepEqual(observed?.rightStage.tabs, [])

    await doAndSettle(() => { storeHandle!.openRightWorkbench({ tab: 'artifacts' }); storeHandle!.openRightConversation(11) })
    await openConv(999)
    await doAndSettle(() => sendSseEvent!(new TextEncoder().encode(`event: message\ndata: ${JSON.stringify({ seq: 2, event: { type: 'conversation.deleted', conversationId: 11 } })}\n\n`)))
    await openConv(1); assert.deepEqual(observed?.rightStage.tabs, [wbArt])

    await navHash('#/c/1'); await settle()
    assert.deepEqual([storeHandle!.rightOpen, storeHandle!.rightCollapsed, observed?.rightStage.tabs], [false, true, [wbArt]])
    await openConv(999); await openConv(1)
    assert.deepEqual([storeHandle!.rightOpen, storeHandle!.rightCollapsed, observed?.rightStage.tabs], [false, true, [wbArt]])

    mockViewportWidth(false)
    await mountMemory('#/c/1?right=wb@1/artifacts')
    assert.ok(q('.right-stage-overlay-dialog') !== null)
    await openConv(999); await openConv(1)
    assert.ok(!storeHandle!.rightOpen && storeHandle!.rightCollapsed && !q('.right-stage-overlay-dialog'))
    assert.deepEqual(observed?.rightStage.tabs, [wbArt])
  })

  test('文件与产物在空工作台后复用原预览，关闭或删除来源会释放实例', async () => {
    const urls = trackObjectUrls('parked-preview')
    const calls = { file: 0, artifact: 0, decode: 0 }
    const fileWatches: AbortSignal[] = []
    const markdown = (text: string) => {
      const blob = new Blob([text], { type: 'text/markdown' })
      const read = blob.text.bind(blob)
      blob.text = () => { calls.decode++; return read() }
      const response = new Response(blob)
      response.blob = async () => blob
      return response
    }
    try {
      mockViewportWidth(true)
      await mountReal('#/c/1', { onFetch: (url, init) => {
        if (url.includes('/files/content')) { calls.file++; return markdown('# Workspace guide') }
        if (url.includes('/files/watch')) {
          if (init?.signal) fileWatches.push(init.signal)
          return new Response(new ReadableStream<Uint8Array>(), { headers: { 'content-type': 'application/x-ndjson' } })
        }
        if (url.includes('/api/artifacts/parked-report/content')) { calls.artifact++; return markdown('# Artifact report') }
      } }, { waitForRightStage: false })
      await navHash(`#/c/1?right=${encodeURIComponent('file@1?path=guide.md')}`)
      const fileHeading = () => q('[data-right-frame-kind="file"] .artifact-markdown-preview h1')
      const artifactHeading = () => q('[data-right-frame-kind="artifact"] .artifact-markdown-preview h1')
      await waitForCondition(() => !!fileHeading() && fileWatches.length === 1)
      const file = fileHeading()!
      await navHash(`#/c/1?right=${encodeURIComponent('artifact/parked-report?conv=1')}`)
      await waitForCondition(() => !!artifactHeading() && fileWatches[0]!.aborted)
      const artifact = artifactHeading()!
      const stageUrls = urls.active()
      assert.deepEqual(calls, { file: 1, artifact: 1, decode: 2 })

      await navHash('#/c/999')
      assert.equal(window.location.hash, '#/c/999')
      assert.ok(file.isConnected && artifact.isConnected && file.closest('[inert]') && artifact.closest('[inert]'))
      assert.equal(q('.right-stage-tab-bar'), null)
      assert.deepEqual(urls.active(), stageUrls)

      await actClick(q('.workspace-tab-bar [data-tab-key="c/1"] [role="tab"]'))
      await waitForCondition(() => !!artifact.closest('[data-right-frame-visible="true"]'))
      assert.ok(artifactHeading() === artifact)
      assert.deepEqual(calls, { file: 1, artifact: 1, decode: 2 })
      await actClick(q('.right-stage-tab-bar [data-tab-key="file:1:guide.md"] [role="tab"]'))
      await waitForCondition(() => fileWatches.length === 2 && calls.file === 2)
      await flushMacrotask(0)
      assert.ok(fileHeading() === file)
      assert.deepEqual(urls.active(), stageUrls)
      assert.equal(calls.decode, 2)

      await actClick(q('.right-stage-tab-bar [data-tab-key="artifact:parked-report"] .helmx-tab-strip-close'))
      await waitForCondition(() => !artifact.isConnected && urls.active().length === 1)
      await navHash('#/c/999')
      assert.ok(file.isConnected && fileWatches[1]!.aborted)
      await doAndSettle(() => sendSseEvent!(new TextEncoder().encode(`event: message\ndata: ${JSON.stringify({ seq: 2, event: { type: 'conversation.deleted', conversationId: 1 } })}\n\n`)))
      await waitForCondition(() => !file.isConnected && urls.active().length === 0)
      assert.equal(window.location.hash, '#/c/999')
    } finally { urls.restore() }
  })

  test('Markdown 预览跨分栏与覆盖层、手机后退再前进时恢复同一阅读容器的滚动位置', async () => {
    const urls = trackObjectUrls('stage-scroll')
    try {
      mockViewportWidth(true)
      await mountReal('#/settings/profiles', {
        onFetch: (url) => url.includes('/files/content')
          ? new Response('## Section\n\nText\n\n'.repeat(30), { headers: { 'content-type': 'text/markdown' } })
          : undefined,
      }, { waitForRightStage: false })
      await act(async () => { window.location.hash = '#/settings/profiles?right=file%401%3Fpath%3DREADME.md' })
      await waitForCondition(() => !!q('.right-stage-shell .artifact-markdown-preview'))
      const reader = q('.right-stage-shell .preview-modal-body')!
      let width = 400
      Object.defineProperties(reader, {
        clientHeight: { get: () => reader.closest('[hidden]') ? 0 : 440 },
        clientWidth: { get: () => width },
        scrollHeight: { get: () => 2500 },
      })
      const resize = (inline: boolean) => act(async () => { width = inline ? 400 : 720; mockViewportWidth(inline) })
      const scroll = (top: number) => act(() => {
        reader.scrollTop = top
        reader.dispatchEvent(new Event('scroll'))
      })
      const overlay = '.right-stage-overlay-dialog .preview-modal-body'
      await scroll(522)
      // Chrome loses the offset without a scroll event when the host is hidden and reparented.
      reader.scrollTop = 0
      await resize(false)
      await waitForCondition(() => q(overlay) === reader)
      assert.equal(reader.scrollTop, 522)

      await scroll(760)
      await act(async () => window.history.back())
      await waitForCondition(() => q('.right-stage-shell[hidden] .preview-modal-body') === reader)
      await scroll(0)
      await act(async () => window.history.forward())
      await waitForCondition(() => q(overlay) === reader)
      assert.equal(reader.scrollTop, 760)

      await scroll(580)
      reader.scrollTop = 0
      await resize(true)
      await waitForCondition(() => q('.right-stage-shell:not([hidden]) .preview-modal-body') === reader)
      assert.equal(reader.scrollTop, 580)

      await scroll(0)
      await resize(false)
      await waitForCondition(() => q(overlay) === reader)
      assert.equal(reader.scrollTop, 0, 'a deliberate scroll to the top clears the remembered offset')
    } finally { urls.restore() }
  })

  test('端到端集成：桌面文件/产物 PreviewSurface、预览槽复用与双击固定、active 保活及窄屏弹窗/深链回退', async t => {
    const urls = trackObjectUrls('e2e-preview')
    const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.matches('.preview-modal-body') && !this.closest('[hidden]') ? 400 : 0
    })
    t.onTestFinished(() => height.mockRestore())

    const fileFetches = new Map<string, number>()
    let secondFileBody = '# Second File v1\n\n[First](first.ts#L3)\n\n[Report](artifact:art-e2e-1)'
    const artifactBody = '# Artifact Report\n\nDelivered output'
    const artifactMeta = { id: 'art-e2e-1', conversationId: 1, kind: 'upload', name: 'report.md', path: 'artifacts/1/report.md', mimeType: 'text/markdown', size: artifactBody.length, createdAt: 1767225600000 }
    const secondArtifact = { ...artifactMeta, id: 'art-e2e-2', name: 'notes.md' }
    const conv1Detail = {
      ...summary(1, undefined, 'E2E Preview Topic'), cwd: '/repo',
      entries: [
        makeUserEntry('Check workspace previews', { id: 10, createdAt: 1000, data: { id: 'in-10', text: 'Check workspace previews', origin: 'human', attachments: [artifactMeta, secondArtifact] } }),
        { id: 11, kind: 'pi.assistant', model: [{ role: 'assistant', content: [{ type: 'toolCall', id: 'read-first', name: 'read', arguments: { path: 'src/first.ts' } }] }] },
        { id: 12, kind: 'pi.tool-result', model: [{ role: 'toolResult', toolCallId: 'read-first', toolName: 'read', content: [{ type: 'text', text: 'const a = 1' }], isError: false }] },
        makeAssistantEntry('Inspect [first.ts](src/first.ts#L3) and [second.ts](src/second.ts) plus [report](artifact:art-e2e-1).', { id: 13, createdAt: 2000 }),
      ],
    }

    try {
      mockViewportWidth(true)
      await mountReal('#/c/1', {
        list: [summary(1, undefined, 'E2E Preview Topic'), summary(11, 1, 'Child Topic')], detailMap: { 1: conv1Detail },
        onFetch: (url) => {
          if (url === '/api/conversations/1/artifacts') return jsonOk([artifactMeta, secondArtifact])
          if (url.includes('/api/artifacts/art-e2e-2/content')) return new Response(new Blob(['# Further notes'], { type: 'text/markdown' }), { status: 200 })
          if (url.includes('/api/artifacts/art-e2e-1/content')) return new Response(new Blob([artifactBody], { type: 'text/markdown' }), { status: 200 })
          if (url.includes('/api/conversations/1/files/content')) {
            const p = new URL(url, 'http://localhost').searchParams.get('path') ?? ''
            fileFetches.set(p, (fileFetches.get(p) ?? 0) + 1)
            if (p === 'src/first.ts') return new Response(new Blob(['const a = 1\nconst b = 2\nconst target = 3\n'], { type: 'text/plain' }), { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' } })
            if (p === 'src/second.ts') return new Response(new Blob([secondFileBody], { type: 'text/markdown' }), { status: 200, headers: { 'content-type': 'text/markdown; charset=utf-8' } })
          }
          return undefined
        },
      }, { waitForRightStage: false })

      await waitForCondition(() => qa('.msg-ai-body button.attachment-chip', host!).length >= 2)
      const findChip = (label: string) => qa<HTMLButtonElement>('.msg-ai-body button.attachment-chip', host!).find((b) => b.textContent?.includes(label))!
      const firstChip = findChip('first.ts'), secondChip = findChip('second.ts'), artifactChip = findChip('report')

      await actClick(secondChip)
      await waitForCondition(() => q('.preview-modal .artifact-markdown-preview .attachment-chip') !== null)
      assert.ok(!q('.helmx-right-pane:not([hidden])'))
      const reader = q<HTMLElement>('.preview-modal-body')!
      const go = await actKey(reader, 'g', isApplePlatform() ? { metaKey: true } : { ctrlKey: true })
      assert.ok(go.defaultPrevented && q('.preview-modal .conversation-outline-trigger[aria-expanded="true"]'))
      await actKey(reader, 'g', isApplePlatform() ? { metaKey: true } : { ctrlKey: true })
      await act(() => { reader.scrollTop = 184; reader.dispatchEvent(new Event('scroll')) })
      await actClick(q<HTMLButtonElement>('.preview-modal .attachment-chip')!)
      await waitForCondition(() => q('.preview-modal .code-line[data-highlighted="true"]') !== null)
      await actClick(q<HTMLButtonElement>('button[aria-label="Back to previous document"]')!)
      await waitForCondition(() => q('.preview-modal .artifact-markdown-preview') !== null)
      assert.equal(q<HTMLElement>('.preview-modal-body')!.scrollTop, 184)
      await actClick(q<HTMLButtonElement>('button[aria-label="Go forward"]')!)
      await waitForCondition(() => q('.preview-modal .code-line[data-highlighted="true"]') !== null)
      await actClick(q<HTMLButtonElement>('.preview-modal button[aria-label="Open in workbench"]')!)
      await waitForCondition(() => q('.helmx-right-pane [data-preview-surface="file"] .preview-modal-code .code-line[data-line="3"]', host!) !== null)
      const tabStrip = q('.right-stage-tab-bar', host!)!
      assert.ok(q('main.helmx-main-stage > .workspace-header > .workspace-tab-bar', host!) && q('.helmx-right-pane [data-preview-surface="file"] .preview-surface-toolbar', host!))
      const firstTab = q('[data-tab-key="file:1:src/first.ts"]', tabStrip)!
      assert.ok(firstTab && !firstTab.hasAttribute('data-preview') && !q('.preview-modal'))
      await act(async () => window.history.back())
      await waitForCondition(() => !q('.helmx-right-pane:not([hidden])') && !q('.preview-modal') && window.location.hash === '#/c/1')
      await act(async () => window.history.forward())
      await waitForCondition(() => q('.right-stage-frame[data-right-frame-visible="true"] .code-line[data-highlighted="true"]') !== null)
      assert.equal(q('.helmx-right-pane .code-line[data-line="3"]', host!)?.getAttribute('data-highlighted'), 'true')

      await actClick(secondChip)
      await waitForCondition(() => q('.preview-modal .artifact-markdown-preview') !== null)
      await actClick(q<HTMLButtonElement>('.preview-modal button[aria-label="Open in workbench"]')!)
      await waitForCondition(() => (q('.helmx-right-pane [data-preview-surface="file"] .artifact-markdown-preview', host!)?.textContent ?? '').includes('Second File v1'))
      assert.ok(qa('[role="tab"]', tabStrip).length === 2 && q('[data-tab-key="file:1:src/first.ts"]', tabStrip))
      const secondTab = q('[data-tab-key="file:1:src/second.ts"]', tabStrip)!
      const secondTrigger = q<HTMLButtonElement>('[role="tab"]', secondTab)!
      assert.equal(secondTab.getAttribute('data-preview'), null)
      const report = qa<HTMLButtonElement>('.preview-surface-body button.attachment-chip', host!).find((b) => b.textContent?.includes('Report'))!
      await actClick(report)
      await waitForCondition(() => (q('.helmx-right-pane [data-preview-surface="artifact"] .artifact-markdown-preview', host!)?.textContent ?? '').includes('Artifact Report'))
      const artifactTab = q('[data-tab-key="artifact:art-e2e-1"]', tabStrip)!
      assert.ok(qa('[role="tab"]', tabStrip).length === 3 && artifactTab.getAttribute('data-preview') === 'true')
      await act(async () => { q('[role="tab"]', artifactTab)!.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true })) })
      await waitForCondition(() => artifactTab.getAttribute('data-preview') === null)

      const beforeFocus = fileFetches.get('src/second.ts') ?? 0
      secondFileBody = '# Second File v2\n\nRevalidated on activate'
      await act(async () => { window.dispatchEvent(new Event('focus')) }); await flushMacrotask(10)
      assert.equal(fileFetches.get('src/second.ts'), beforeFocus)

      await actClick(secondTrigger)
      await waitForCondition(() => (fileFetches.get('src/second.ts') ?? 0) > beforeFocus && (q('.right-stage-frame[data-right-frame-visible="true"] [data-preview-surface="file"] .artifact-markdown-preview', host!)?.textContent ?? '').includes('Second File v2'))

      await actClick(q<HTMLButtonElement>('.right-stage-collapse-btn', host!)!)
      await waitForCondition(() => q('.helmx-right-pane:not([hidden])', host!) === null)

      const closeModal = async () => {
        await actClick(q<HTMLButtonElement>('[role="dialog"].preview-modal button[aria-label="Close preview"]')!)
        await waitForCondition(() => q('[role="dialog"].preview-modal') === null)
      }
      await act(async () => mockViewportWidth(false))
      await actClick(firstChip)
      await waitForCondition(() => q('[role="dialog"].preview-modal .code-line[data-line="3"]') !== null)
      assert.ok(!q('.right-stage-overlay-dialog') && /L3/.test(q('[role="dialog"].preview-modal')?.textContent ?? ''))
      await closeModal()

      await actClick(artifactChip)
      await waitForCondition(() => (q('[role="dialog"].preview-modal .artifact-markdown-preview')?.textContent ?? '').includes('Artifact Report'))
      await closeModal()

      const process = q<HTMLButtonElement>('button[data-process-toggle="shell"]', host!)!
      if (process.getAttribute('aria-expanded') === 'false') await actClick(process)
      const tool = qa<HTMLButtonElement>('.helmx-timeline-row-body[aria-haspopup="dialog"]', host!).find((element) => element.textContent?.includes('read'))!
      await actClick(tool)
      const toolLink = q<HTMLButtonElement>('.helmx-timeline-detail .trace-path-link')!
      await act(async () => toolLink.focus())
      await actClick(toolLink)
      await waitForCondition(() => q('.preview-modal .preview-modal-code') !== null)
      await closeModal()
      await waitForCondition(() => document.activeElement === toolLink)
      await actClick(toolLink)
      await waitForCondition(() => q('.preview-modal .preview-modal-code') !== null)
      await actClick(q<HTMLButtonElement>('.preview-modal button[aria-label="Open in workbench"]')!)
      await waitForCondition(() => !q('.preview-modal') && q('.right-stage-overlay-dialog [data-preview-surface="file"]') !== null)
      assert.equal(q('.helmx-timeline-detail'), null)
      await actClick(q('.right-stage-overlay-dialog .right-stage-back-btn, .right-stage-overlay-dialog .right-stage-collapse-btn'))
      await waitForCondition(() => !q('.right-stage-overlay-dialog'))

      mockMatchMedia(query => query.includes('max-width'))
      const attachment = q<HTMLButtonElement>('.msg-attachments-wrap .attachment-chip', host!)!
      await act(async () => attachment.focus())
      await actClick(attachment)
      await waitForCondition(() => q('[role="dialog"].preview-modal .preview-sequence')?.textContent?.includes('1/2') === true)
      await actClick(q('.preview-modal [aria-label="Suspend preview"]'))
      const resume = q('[data-resume-preview]')!
      assert.ok(resume && !window.location.hash.includes('modal='))
      assert.equal((await actKey(resume, 'ArrowRight')).defaultPrevented, false)
      assert.ok(!window.location.hash.includes('modal='))
      await actClick(resume)
      const moved = await actKey(q('.preview-modal .preview-modal-body')!, 'ArrowRight')
      assert.equal(moved.defaultPrevented, true)
      assert.match(window.location.hash, /art-e2e-2/)
      await waitForCondition(() => q('.preview-modal .artifact-markdown-preview')?.textContent?.includes('Further notes') === true)
      await closeModal()
      await waitForCondition(() => document.activeElement === attachment)
      await act(async () => window.history.forward())
      await waitForCondition(() => q<HTMLButtonElement>('button[aria-label="Go forward"]')?.disabled === false)
      await actClick(q<HTMLButtonElement>('button[aria-label="Go forward"]')!)
      await waitForCondition(() => q('.preview-modal .artifact-markdown-preview')?.textContent?.includes('Further notes') === true)
      await closeModal()

      await navHash('#/c/1?modal=file&conv=1&path=src%2Ffirst.ts&line=2')
      await waitForCondition(() => q('[role="dialog"].preview-modal .code-line[data-line="2"]')?.getAttribute('data-highlighted') === 'true')
      await navHash('#/c/1?modal=artifact&conv=1&id=art-e2e-1')
      await waitForCondition(() => (q('[role="dialog"].preview-modal .artifact-markdown-preview')?.textContent ?? '').includes('Artifact Report'))
    } finally { urls.restore() }
  })

  test('Mod+G 大纲只对激活面板生效：右舞台 Markdown 预览与主会话各管各的，无大纲面板不回退也不劫持按键', async () => {
    const urls = trackObjectUrls('e2e-outline')
    // Primary conversation carries assistant headings (live outline) and links to two Markdown files:
    // one with headings (outline in PreviewShell) and one without (no outline to claim).
    const conv1Detail = {
      ...summary(1, undefined, 'Outline Routing'), cwd: '/repo',
      entries: [
        makeUserEntry('Check outline routing', { id: 10, createdAt: 1000 }),
        makeAssistantEntry('## Left answer\n\nOpen [right.md](docs/right.md) or [flat.txt](docs/flat.txt).', { id: 11, createdAt: 2000 }),
      ],
    }
    const mdBody = '# Right Doc\n\n## Section A\n\n## Section B\n'
    const flatBody = 'No headings here at all.\n'
    const fired: Array<{ action: string; panel: string }> = []
    const listener = (ev: Event) => { const d = (ev as CustomEvent<{ action?: string; panel?: string }>).detail; if (d?.action === 'toggle-outline') fired.push({ action: d.action, panel: d.panel ?? '' }) }
    window.addEventListener('helmx:shortcut', listener)
    const primaryPane = () => q('[data-helmx-panel="primary"]', host!)!
    const rightPane = () => q('[data-helmx-panel="split"]', host!)!
    // Popover content is portalled to <body>, so openness is read from each pane's trigger.
    const outlineOpenIn = (pane: Element) => pane.querySelector<HTMLElement>('.conversation-outline-trigger')?.getAttribute('aria-expanded') === 'true'
    const outlineTriggerIn = (pane: Element) => pane.querySelector<HTMLElement>('.conversation-outline-trigger')
    const focusedPanel = () => document.querySelector('[data-helmx-panel-focused="true"]')?.getAttribute('data-helmx-panel')
    const pressG = async (target: Element) => {
      const before = fired.length
      const ev = await actKey(target, 'g', isApplePlatform() ? { metaKey: true } : { ctrlKey: true })
      await flushMacrotask()
      return { consumed: ev.defaultPrevented, dispatched: fired.slice(before) }
    }
    const openLink = async (label: string) => {
      await act(async () => { qa<HTMLElement>('.msg-ai-body .attachment-chip', primaryPane()).find((a) => a.textContent?.includes(label))!.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true })) })
      // Rich-text render and heading extraction settle asynchronously; wait for the preview body.
      await waitForCondition(() => (q('.right-stage-frame[data-right-frame-visible="true"] [data-preview-surface="file"] .artifact-markdown-preview', host!)?.textContent ?? '').includes(label === 'right.md' ? 'Section B' : 'No headings'))
      await flushMacrotask()
    }
    try {
      mockViewportWidth(true)
      await mountReal('#/c/1', {
        list: [summary(1, undefined, 'Outline Routing')], detailMap: { 1: conv1Detail },
        onFetch: (url) => {
          if (!url.includes('/files/content')) return undefined
          const p = new URL(url, 'http://localhost').searchParams.get('path') ?? ''
          return new Response(new Blob([p === 'docs/flat.txt' ? flatBody : mdBody], { type: 'text/markdown' }), { status: 200, headers: { 'content-type': 'text/markdown; charset=utf-8' } })
        },
      }, { waitForRightStage: false })
      await waitForCondition(() => q('[data-helmx-panel="primary"] [data-composer-draft-managed="true"]', host!) !== null && qa('.msg-ai-body .attachment-chip', primaryPane()).length >= 2)

      // Open the Markdown preview from a left-stage link: the right stage shows it, focus follows the pinned document.
      await openLink('right.md')
      assert.deepEqual([focusedPanel(), outlineTriggerIn(rightPane()) !== null], ['split', true])

      // Primary focused → only the primary conversation outline toggles; the right preview is untouched.
      await act(async () => primaryPane().focus())
      let res = await pressG(primaryPane())
      assert.deepEqual([res.consumed, res.dispatched, outlineTriggerIn(primaryPane())?.getAttribute('aria-expanded'), outlineTriggerIn(rightPane())?.getAttribute('aria-expanded')], [true, [{ action: 'toggle-outline', panel: 'primary' }], 'true', 'false'])
      assert.deepEqual([outlineOpenIn(primaryPane()), outlineOpenIn(rightPane())], [true, false])
      res = await pressG(primaryPane())
      assert.deepEqual([res.consumed, outlineOpenIn(primaryPane()), outlineOpenIn(rightPane())], [true, false, false])

      // Right focused → only the Markdown preview outline toggles; the primary outline never opens.
      await act(async () => rightPane().focus())
      assert.equal(focusedPanel(), 'split')
      res = await pressG(rightPane())
      assert.deepEqual([res.consumed, res.dispatched], [true, [{ action: 'toggle-outline', panel: 'split' }]])
      assert.deepEqual([outlineOpenIn(primaryPane()), outlineOpenIn(rightPane())], [false, true])
      res = await pressG(rightPane())
      assert.deepEqual([res.consumed, outlineOpenIn(primaryPane()), outlineOpenIn(rightPane()), focusedPanel()], [true, false, false, 'split'])

      // Maximized right stage is still `split`; a collapsed stage leaves the primary outline alone.
      await actClick(q<HTMLButtonElement>('.right-stage-maximize-btn', rightPane())!)
      await waitForCondition(() => q('.helmx-panes', host!)!.classList.contains('is-right-maximized'))
      res = await pressG(rightPane())
      assert.deepEqual([res.consumed, res.dispatched, outlineOpenIn(rightPane())], [true, [{ action: 'toggle-outline', panel: 'split' }], true])
      await pressG(rightPane())
      await actClick(q<HTMLButtonElement>('.right-stage-maximize-btn', rightPane())!)
      await waitForCondition(() => !q('.helmx-panes', host!)!.classList.contains('is-right-maximized'))
      await actClick(q<HTMLButtonElement>('.right-stage-collapse-btn', rightPane())!)
      await waitForCondition(() => q('.helmx-right-pane:not([hidden])', host!) === null)
      await act(async () => primaryPane().focus())
      res = await pressG(primaryPane())
      assert.deepEqual([res.consumed, res.dispatched, outlineOpenIn(primaryPane())], [true, [{ action: 'toggle-outline', panel: 'primary' }], true])
      await pressG(primaryPane())

      // A right-stage panel with no outline (heading-less file) neither falls back to the primary
      // conversation nor swallows the browser key.
      // The collapsed preview remains accessible independently from the conversation workbench.
      await actClick(q<HTMLButtonElement>('[data-testid="workspace-tab-split-expand-btn"]', host!)!)
      await waitForCondition(() => q('.helmx-right-pane:not([hidden])', host!) !== null)
      await waitForCondition(() => qa('.msg-ai-body .attachment-chip', primaryPane()).length >= 2)
      await openLink('flat.txt')
      assert.equal(outlineTriggerIn(q('.right-stage-frame[data-right-frame-visible="true"]', rightPane())!), null)
      await act(async () => rightPane().focus())
      res = await pressG(rightPane())
      assert.deepEqual([res.consumed, res.dispatched], [false, [{ action: 'toggle-outline', panel: 'split' }]])
      assert.deepEqual([outlineOpenIn(primaryPane()), outlineOpenIn(rightPane())], [false, false])
    } finally {
      window.removeEventListener('helmx:shortcut', listener)
      urls.restore()
    }
  })

  test('右舞台 TabStrip 菜单（Move to main 晋升）、跨会话锁定与子任务父上下文', async () => {
    const screenUi = { pluginId: 'sample', surface: 'screen', spec: { id: 'board', label: 'Sample Board', title: 'Sample Board' } }
    mockViewportWidth(true)
    await mount('#/c/1?right=wb/artifacts', { list: [...conversations, summary(2, undefined, '会话 2')], ui: [screenUi] })
    await act(async () => storeHandle!.openFilePreview({ mode: 'preview', conversationId: 1, path: 'src/app.ts' }))
    await act(async () => { storeHandle!.pinRightTab('file:1:src/app.ts'); storeHandle!.openArtifactPreview({ mode: 'preview', artifactId: 'art-ctx-1', conversationId: 1 }) })
    await doAndSettle(() => { storeHandle!.openTarget({ kind: 'screen', pluginId: 'sample', screenId: 'board' }, { split: true }); storeHandle!.openRightConversation(11) })

    const findTab = (k: string) => { const item = q(`.right-stage-tab-bar .helmx-tab-strip-item[data-tab-key="${k}"]`)!; return { tabItem: item, trigger: q<HTMLButtonElement>('[role="tab"]', item)! } }
    const menuItems = () => qa('[role="menu"] [role="menuitem"]', document.body)
    const openCtx = async (k: string) => {
      const { tabItem, trigger } = findTab(k)
      const ev = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 64, clientY: 16 })
      await act(async () => { tabItem.dispatchEvent(ev) })
      await waitForCondition(() => q('[role="menu"]', document.body) !== null)
      assert.ok(ev.defaultPrevented && tabItem.getAttribute('data-context-menu-open') === 'true')
      return { tabItem, trigger, items: menuItems() }
    }
    const openDots = async (k: string) => {
      const { tabItem, trigger } = findTab(k)
      const shiftEv = new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, shiftKey: true, clientX: 64, clientY: 16 })
      await act(async () => { tabItem.dispatchEvent(shiftEv) }); assert.equal(shiftEv.defaultPrevented, false)
      await actClick(trigger); await settle()
      await act(async () => { q<HTMLButtonElement>('.right-stage-tab-bar .helmx-tab-strip-menu-btn')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 })) })
      await waitForCondition(() => q('[role="menu"]', document.body) !== null)
      return menuItems()
    }
    const dismiss = async () => {
      const m = q('[role="menu"]', document.body)
      if (!m) return
      await actKey(m, 'Escape'); await waitForCondition(() => q('[role="menu"]', document.body) === null); await flushMacrotask(0)
    }

    for (const key of ['wb:primary:artifacts', 'file:1:src/app.ts', 'artifact:art-ctx-1']) {
      const ctx = await openCtx(key)
      assert.ok(!ctx.items.some((el) => el.textContent?.includes('Lock workbench')))
      assert.ok(ctx.items.length > 0 && !ctx.items.some((el) => el.textContent?.trim() === 'Move to main tabs'))
      await dismiss()
      assert.ok(ctx.tabItem.getAttribute('data-context-menu-open') === null && document.activeElement === ctx.trigger)
      const items = await openDots(key)
      assert.ok(items.length > 0 && !items.some((el) => el.textContent?.trim() === 'Move to main tabs'))
      await dismiss()
    }

    await actClick((await openDots('views:sample/board')).find((el) => el.textContent?.trim() === 'Move to main tabs')!)
    await waitForCondition(() => observed?.primary.kind === 'screen'); await flushMacrotask(0)
    assert.deepEqual([observed?.primary, observed?.rightStage.tabs], [{ kind: 'screen', pluginId: 'sample', screenId: 'board' }, []])

    await openConv(1); await waitForCondition(() => observed?.primary.kind === 'conversation' && observed.primary.conversationId === 1)
    assert.equal(storeHandle!.rightStage.tabs.some((f) => f.kind === 'screen'), false)

    await actClick((await openCtx('c:11')).items.find((el) => el.textContent?.trim() === 'Move to main tabs')!)
    await waitForCondition(() => observed?.primary.kind === 'conversation' && observed.primary.conversationId === 11)
    assert.equal(storeHandle!.rightStage.tabs.some((f) => f.kind === 'conversation' && f.conversationId === 11), false)

    // 跨会话锁定、子任务父上下文
    await openConv(1); await doAndSettle(() => storeHandle!.closeRightStage())
    await doAndSettle(() => storeHandle!.openRightWorkbench({ tab: 'artifacts' }))
    const openMore = async () => {
      await act(async () => { q('.right-stage-tab-bar .helmx-tab-strip-menu-btn', host!)!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 })) })
      await waitForCondition(() => q('[role="menu"]', document.body) !== null)
      return menuItems()
    }
    await actClick((await openMore()).find((item) => item.textContent?.includes('Lock workbench'))!); await waitForCondition(() => storeHandle!.rightLocked === true)
    await openConv(2); await waitForCondition(() => observed?.primary.kind === 'conversation' && observed.primary.conversationId === 2)
    assert.ok(q('.right-stage-tab-bar .helmx-tab-strip-item[data-tab-key="wb:1:artifacts"]', host!)!.textContent?.includes('#1'))
    assert.deepEqual((await openMore()).map((item) => item.textContent?.trim()), ['Unlock workbench'])
    await dismiss()
    await actClick(q('.right-stage-lock-btn', host!)!); await waitForCondition(() => storeHandle!.rightLocked === false)

    await doAndSettle(() => storeHandle!.openTarget({ kind: 'conversation', conversationId: 11 }, { split: true }))
    await waitForCondition(() => q('.right-stage-tab-bar .helmx-tab-strip-item[data-tab-key="c:11"]', host!) !== null)
    assert.match(findTab('c:11').trigger.getAttribute('title') ?? '', /#1/)
    const c11Items = await openDots('c:11')
    assert.ok(c11Items.some((el) => /Open parent \(#1\)/.test(el.textContent ?? '')))
    await dismiss()
  })
})
