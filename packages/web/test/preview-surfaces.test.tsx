import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'vitest'
import * as React from 'react'
import { StrictMode, act } from 'react'
import { PREVIEW_TOOLBAR_SLOT, type ArtifactMetadata, type ConversationSummary, type PreviewToolbarSlotProps } from '@helmx/protocol'
import { actClick, actKey, ensureHappyDom, flushMacrotask, resetHappyDom, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { clickMenuItem } from './helpers/dom-interactions.js'
import { jsonOk, withPreviewFetch } from './helpers/fetch-stub.js'
import { deferred, makeConversation, makePlugin, makeTestStore, stubStoreActions } from './helpers/fixtures.js'
import type { NormalizedComposerInsertPayload } from '../src/conversation/conversation-stores.js'

ensureHappyDom()

const { WorkspaceFileSurface } = await import('../src/conversation/WorkspaceFileSurface.js')
const { WorkspaceFilePreviewModal } = await import('../src/conversation/WorkspaceFilePreviewModal.js')
const { ArtifactPreviewSurface } = await import('../src/conversation/ArtifactPreviewSurface.js')
const { ArtifactPreviewModal } = await import('../src/conversation/ArtifactPreviewModal.js')
const { clearPendingComposerInserts, registerComposerInsertTarget } = await import('../src/conversation/conversation-stores.js')
const { seedPluginClientModule } = await import('../src/lib/plugin-client.js')
const { HostStoreProviders, withStoreRoot } = await import('./helpers/host-store.js')

const e = React.createElement
const conv = (id: number, cwd: string, extra: Partial<Pick<ConversationSummary, 'status' | 'completionSeq' | 'nodeId'>> = {}) => makeConversation(id, { title: `Conv ${id}`, cwd, ...extra })
const artifactMeta = (id: string, conversationId: number, name: string, mimeType: string, size: number): ArtifactMetadata => ({ id, conversationId, kind: 'upload', name, path: `artifacts/${conversationId}/${name}`, mimeType, size, createdAt: 1767225600000 })
const mdResp = (text: string) => new Response(new Blob([text], { type: 'text/markdown' }), { status: 200, headers: { 'Content-Type': 'text/markdown; charset=utf-8' } })
const pngBytes = new Uint8Array([137, 80, 78, 71])
const flush = async (rounds = 8) => { for (let i = 0; i < rounds; i++) await flushMacrotask(0) }
const clickTab = async (scope: ParentNode, label: string) => {
  const tab = [...scope.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((el) => el.textContent?.includes(label))!
  await act(async () => { tab.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true })); tab.click() }); await flush()
}
const menuItemLabels = () => [...document.body.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitem"]')].map((el) => (el.querySelector('.helmx-dropdown-item-label')?.textContent ?? el.textContent ?? '').trim())
/** 「刷新文件」是次级操作，收在「更多」菜单里；复制、引用、下载保持内联（PaneToolbar P0–P3）。 */
const openPreviewMore = async () => {
  await act(async () => { document.querySelector<HTMLButtonElement>('button.preview-more-trigger')!.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
  await flush()
}
const refreshViaMenu = async () => {
  await openPreviewMore()
  assert.deepEqual(menuItemLabels(), ['Refresh file'])
  await clickMenuItem([...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')][0]!); await flush()
}

async function withObjectUrlShim<T>(fn: (shim: { active: () => string[] }) => Promise<T>): Promise<T> {
  const origCreate = URL.createObjectURL, origRevoke = URL.revokeObjectURL, live = new Set<string>()
  let seq = 0
  URL.createObjectURL = (() => { const u = `blob:surface-test-${++seq}`; live.add(u); return u }) as typeof URL.createObjectURL
  URL.revokeObjectURL = ((u: string) => { live.delete(u) }) as typeof URL.revokeObjectURL
  try { return await fn({ active: () => [...live] }) } finally { URL.createObjectURL = origCreate; URL.revokeObjectURL = origRevoke }
}

describe('PreviewSurfaces & PreviewShell contracts', () => {
  beforeEach(ensureHappyDom)
  afterEach(resetHappyDom)

  test('WorkspaceFileSurface: loading/Markdown/error, #L source default + Rich toggle, active pause/revalidate, focus/refresh error & StrictMode cleanup', async () => {
    const pending = deferred<void>()
    let failNext = false
    await withObjectUrlShim(async (shim) => {
      await withPreviewFetch(async () => (failNext ? jsonOk({ error: { code: 'not_found', message: 'File missing' } }, 404) : pending.promise.then(() => mdResp('# Guide\n\nBody text\n'))), async () => {
        const store = makeTestStore({ conversations: [conv(11, '/repo')] })
        await withStoreRoot(store, e(WorkspaceFileSurface, { conversationId: 11, path: 'docs/guide.md' }), async ({ host, rerender }) => {
          const pane = host.querySelector<HTMLElement>('.helmx-pane.preview-surface-pane[data-preview-surface="file"]')!
          const topbar = pane.querySelector<HTMLElement>('.preview-surface-toolbar.helmx-pane-toolbar[role="toolbar"]')!
          assert.ok(!host.querySelector('[role="dialog"]') && !pane.querySelector('header.pane-topbar.preview-surface-topbar') && pane.querySelector('.preview-modal-loading'))
          assert.equal(topbar.querySelector('.helmx-pane-toolbar-meta .preview-surface-path')?.getAttribute('title'), 'docs/guide.md')

          pending.resolve(); await flush()
          assert.ok(!pane.querySelector('.preview-modal-loading') && pane.querySelector('.artifact-markdown-preview'))
          // P0 start：模式 + 大纲；P1 actions：更多（刷新）+ 复制 + 下载；P2 meta：路径（体积折进 title 提示，不再常驻徽标）。
          assert.ok(topbar.querySelector('.helmx-pane-toolbar-start .helmx-tabs-segmented.helmx-tabs-sm') && topbar.querySelector('.helmx-pane-toolbar-start .conversation-outline-trigger'))
          const actions = topbar.querySelector('.helmx-pane-toolbar-actions')!
          assert.ok(actions.querySelector('button.preview-more-trigger') && actions.querySelector('button[aria-label="Copy"] .pane-action-label') && actions.querySelector('button[aria-label="Download"] .pane-action-label') && !actions.querySelector('button[aria-label="Refresh file"]'))
          assert.equal(topbar.querySelector('.helmx-pane-toolbar-meta .preview-surface-path')?.getAttribute('title'), 'docs/guide.md · 19 B')
          assert.ok(topbar.querySelector('.helmx-pane-toolbar-meta .badge') === null && actions.querySelector('.badge') === null && actions.querySelector('button[aria-label="Download"]')?.getAttribute('title') === 'Download (19 B)')
          assert.equal(pane.querySelector('[data-preview-reference="true"]')?.getAttribute('draggable'), 'true')
          await refreshViaMenu()
          assert.equal(pane.querySelector('[role="status"]')?.textContent, 'File refreshed')

          failNext = true
          await rerender(e(WorkspaceFileSurface, { conversationId: 11, path: 'docs/missing.md' })); await flush()
          assert.match(pane.querySelector('.preview-surface-body .callout.callout-error')?.textContent ?? '', /File missing/)
        })
      })

      await withPreviewFetch(async () => mdResp('# Title\n\n## Section\n\nBody\n'), async () => {
        await withStoreRoot(makeTestStore({ conversations: [conv(12, '/repo')] }), e(WorkspaceFileSurface, { conversationId: 12, path: 'CHANGELOG.md', startLine: 2, endLine: 3 }), async ({ host }) => {
          await flush()
          const tb = host.querySelector<HTMLElement>('.preview-surface-toolbar.helmx-pane-toolbar[role="toolbar"]')!
          assert.ok(host.querySelector('.preview-modal-code') && !host.querySelector('.artifact-markdown-preview') && /L2-3/.test(tb.querySelector('.helmx-pane-toolbar-meta')?.textContent ?? '') && !/L2-3/.test(tb.querySelector('.helmx-pane-toolbar-actions')?.textContent ?? ''))
          assert.ok(host.querySelector('.preview-modal-code .code-block-header') === null && host.querySelector('.preview-modal-code .code-block-wrap')?.getAttribute('data-headless') === 'true')
          const wrapBtn = tb.querySelector<HTMLButtonElement>('.preview-wrap-toggle')!
          assert.equal(wrapBtn.getAttribute('aria-pressed'), 'false')
          await actClick(wrapBtn)
          assert.ok(wrapBtn.getAttribute('aria-pressed') === 'true' && host.querySelector('.preview-modal-code .code-lines-pre-wrap') !== null)
          assert.deepEqual([1, 2, 3].map((n) => host.querySelector(`.code-line[data-line="${n}"]`)?.getAttribute('data-highlighted')), [null, 'true', 'true'])
          await clickTab(host, 'Rich text')
          assert.ok(host.querySelector('.artifact-markdown-preview') && !host.querySelector('.preview-modal-code') && tb.querySelector('.preview-wrap-toggle') === null)
        })
      })

      // active=false pause -> flip true revalidate; fresh active=true focus + manual refresh error; StrictMode cleanup
      let fetchCount = 0, failIo = false, bodyText = '# Version 1\n\nInitial'
      await withPreviewFetch(async () => (++fetchCount, failIo ? jsonOk({ error: { code: 'io_error', message: 'Disk timeout' } }, 500) : mdResp(bodyText)), async () => {
        const s14 = makeTestStore({ conversations: [conv(14, '/repo', { status: 'working', completionSeq: 1 })] })
        await withStoreRoot(s14, e(WorkspaceFileSurface, { conversationId: 14, path: 'notes.md', active: false }), async ({ host, rerender }) => {
          await flush(); assert.equal(fetchCount, 1)
          const preview = host.querySelector<HTMLElement>('.artifact-markdown-preview')!
          bodyText = '# Version 2\n\nUpdated'
          await act(async () => { window.dispatchEvent(new Event('focus')); document.dispatchEvent(new Event('visibilitychange')); s14.updateLive((p) => ({ ...p, conversations: [conv(14, '/repo', { status: 'idle', completionSeq: 2 })] })) })
          await flush(); assert.equal(fetchCount, 1)
          await rerender(e(WorkspaceFileSurface, { conversationId: 14, path: 'notes.md', active: true })); await flush()
          assert.equal(fetchCount, 2); assert.ok(host.querySelector('.artifact-markdown-preview') === preview && /Version 2/.test(preview.textContent ?? ''))
        })

        fetchCount = 0; bodyText = '# Active Initial\n\nBody'
        const s16 = makeTestStore({ conversations: [conv(16, '/repo')] })
        await withStoreRoot(s16, e(WorkspaceFileSurface, { conversationId: 16, path: 'active.md', active: true }), async ({ host }) => {
          await flush(); assert.equal(fetchCount, 1)
          bodyText = '# Active Refocused\n\nFresh'; await act(async () => { window.dispatchEvent(new Event('focus')) }); await flush()
          assert.equal(fetchCount, 2); assert.match(host.textContent ?? '', /Active Refocused/)
          failIo = true; await refreshViaMenu()
          assert.match(host.textContent ?? '', /Sync failed/)
          assert.equal(s16.getNotices().at(-1)?.body, 'Disk timeout')
        })
      })

      await withPreviewFetch(async () => new Response(new Blob([pngBytes], { type: 'image/png' }), { status: 200, headers: { 'Content-Type': 'image/png' } }), async () => {
        await withMountedRoot(e(StrictMode, null, e(HostStoreProviders, { value: makeTestStore({ conversations: [conv(15, '/repo')] }) }, e(WorkspaceFileSurface, { conversationId: 15, path: 'assets/chart.png' }))), async ({ host }) => {
          await waitForCondition(() => host.querySelector('img.preview-modal-image') !== null)
          assert.deepEqual(shim.active(), [host.querySelector<HTMLImageElement>('img.preview-modal-image')!.getAttribute('src')!])
        })
        assert.equal(shim.active().length, 0)
      })
    })
  })

  test('latest workspace refresh wins and identical bytes retain the displayed URL', async () => {
    const obsolete = deferred<Response>()
    const current = deferred<Response>()
    const signals: AbortSignal[] = []
    const picture = (path: string, bytes = pngBytes) => new Response(new Blob([bytes], { type: 'image/png' }), {
      headers: { 'x-helmx-inside-cwd': '0', 'x-helmx-resolved-path': encodeURIComponent(path) },
    })
    const store = makeTestStore({ conversations: [conv(18, '/repo')] })
    const settleTurn = (completionSeq: number) => act(async () => {
      store.updateLive((state) => ({ ...state, conversations: [conv(18, '/repo', { completionSeq })] }))
    })
    await withObjectUrlShim(async (shim) => {
      await withPreviewFetch(async (_input, init) => {
        signals.push(init!.signal!)
        switch (signals.length) {
          case 1: return picture('/external/original.png')
          case 2: return obsolete.promise
          case 3: return current.promise
          default: return picture('/external/changed.png', new Uint8Array([137, 80, 78, 72]))
        }
      }, async () => {
        await withStoreRoot(store, <WorkspaceFileSurface conversationId={18} path="chart.png" />, async ({ host }) => {
          const image = () => host.querySelector('img.preview-modal-image')
          await waitForCondition(() => image()?.getAttribute('alt') === 'original.png')
          const firstUrl = image()?.getAttribute('src')

          await settleTurn(1)
          assert.equal(image()?.getAttribute('src'), firstUrl)
          await settleTurn(2)
          assert.equal(signals[1]?.aborted, true)
          assert.equal(image()?.getAttribute('src'), firstUrl)
          current.resolve(picture('/external/current.png'))
          await waitForCondition(() => image()?.getAttribute('alt') === 'current.png')
          assert.deepEqual(shim.active(), [firstUrl])

          await act(async () => { obsolete.resolve(picture('/external/obsolete.png')) })
          assert.equal(image()?.getAttribute('alt'), 'current.png')
          assert.deepEqual(shim.active(), [firstUrl])

          await settleTurn(3)
          await waitForCondition(() => image()?.getAttribute('alt') === 'changed.png')
          const secondUrl = image()?.getAttribute('src')
          assert.notEqual(secondUrl, firstUrl)
          assert.deepEqual(shim.active(), [secondUrl])
        })
        assert.deepEqual(shim.active(), [])
      })
    })
  })

  test('ArtifactPreviewSurface, PREVIEW_TOOLBAR_SLOT, modal vs surface diffs, Retry recovery & Escape focus restore', async () => {
    const mdBytes = new TextEncoder().encode('# Report\n\n## Summary\n\nDetails')
    let loadMetaCalls = 0
    const received: PreviewToolbarSlotProps[] = []
    seedPluginClientModule('demo-preview-slot', 'slot.tsx', {
      ProbeAction: (p: PreviewToolbarSlotProps) => { received.push(p); return e('button', { type: 'button', 'data-slot-probe': `${p.source.kind}:${p.surface}` }, `${p.surface}:${p.name}`) },
    })

    await withObjectUrlShim(async (shim) => {
      await withPreviewFetch(async (input) => {
        const u = String(input)
        if (u.startsWith('/api/plugins/')) return new Response('', { status: 200, headers: { 'x-helmx-client-hash': 'seeded' } })
        if (u.includes('art-md/content')) return new Response(new Blob([mdBytes], { type: 'text/markdown' }), { status: 200 })
        if (u.includes('art-img/content')) return new Response(new Blob([pngBytes], { type: 'image/png' }), { status: 200 })
        if (u.includes('art-slot-s/content')) return mdResp('# Surface Artifact\n')
        if (u.includes('art-csv/content')) return new Response(new Blob(['k,v\na,1\n'], { type: 'text/csv' }), { status: 200 })
        if (u.includes('guide.md')) return new Response(new Blob(['# Remote Guide\n\nBody'], { type: 'text/markdown' }), { status: 200, headers: { 'Content-Type': 'text/markdown', 'x-helmx-resolved-path': encodeURIComponent('/srv/docs/guide.md'), 'x-helmx-inside-cwd': '0' } })
        if (u.includes('chart.png')) return new Response(new Blob([pngBytes], { type: 'image/png' }), { status: 200, headers: { 'Content-Type': 'image/png', 'x-helmx-resolved-path': encodeURIComponent('/var/img/chart.png'), 'x-helmx-inside-cwd': '0' } })
        return new Response('not found', { status: 404 })
      }, async () => {
        // 1. ArtifactPreviewSurface load + Rich/Source + StrictMode
        const s21 = makeTestStore({ conversations: [conv(21, '/repo')], conversationArtifacts: {} })
        const origLoad = s21.actions.loadConversationArtifacts
        stubStoreActions(s21, {
          loadConversationArtifacts: async (cid) => {
            loadMetaCalls += 1
            s21.setConversationArtifacts({ [cid]: [artifactMeta('art-md', cid, 'report.md', 'text/markdown', mdBytes.byteLength), artifactMeta('art-img', cid, 'plot.png', 'image/png', pngBytes.byteLength)] })
            return origLoad(cid)
          },
        })
        await withStoreRoot(s21, e(ArtifactPreviewSurface, { artifactId: 'art-md', conversationId: 21 }), async ({ host }) => {
          await flush(); assert.equal(loadMetaCalls, 1)
          const pane = host.querySelector<HTMLElement>('.helmx-pane.preview-surface-pane[data-preview-surface="artifact"]')!
          assert.ok(pane.querySelector('.preview-surface-toolbar')?.getAttribute('aria-label') === 'report.md' && !pane.querySelector('.preview-surface-path') && pane.querySelector('.artifact-markdown-preview'))
          // 产物拖拽手柄从体积徽标改为「引用」按钮；工具条不再常驻体积统计（折进下载提示）。
          assert.ok(pane.querySelector('.preview-surface-toolbar :is(.helmx-pane-toolbar-meta, .helmx-pane-toolbar-actions) .badge') === null && pane.querySelector('button[data-preview-reference="true"]')?.getAttribute('draggable') === 'true')
          await clickTab(pane, 'Source')
          assert.ok(pane.querySelector('.preview-modal-code') && !pane.querySelector('.artifact-markdown-preview'))
        })
        assert.equal(shim.active().length, 0)
        await withMountedRoot(e(StrictMode, null, e(HostStoreProviders, { value: s21 }, e(ArtifactPreviewSurface, { artifactId: 'art-img', conversationId: 21 }))), async ({ host }) => {
          await waitForCondition(() => host.querySelector('img.preview-modal-image') !== null)
          assert.deepEqual(shim.active(), [host.querySelector<HTMLImageElement>('img.preview-modal-image')!.getAttribute('src')!])
        })
        assert.equal(shim.active().length, 0)

        // 2. PREVIEW_TOOLBAR_SLOT & modal vs surface diffs
        const s31 = makeTestStore({
          conversations: [conv(31, '/repo', { nodeId: 'gpu-box' }), conv(32, '/repo', { nodeId: 'mac-mini' })],
          conversationArtifacts: { 31: [artifactMeta('art-slot-s', 31, 'summary.md', 'text/markdown', 19)], 32: [artifactMeta('art-csv', 32, 'metrics.csv', 'text/csv', 8)] },
          plugins: [makePlugin({ id: 'demo-preview-slot', name: 'Demo', version: '0.0.0', clientHashes: { 'slot.tsx': 'seeded' } })],
          uiContributions: [{ pluginId: 'demo-preview-slot', surface: 'plugin.slot', spec: { id: 'probe-action', target: PREVIEW_TOOLBAR_SLOT, client: { module: 'slot.tsx', export: 'ProbeAction' } } }],
        })
        const expectedFileSrc = { kind: 'workspace-file', conversationId: 31, path: '/srv/docs/guide.md', resolvedPath: '/srv/docs/guide.md', nodeId: 'gpu-box' }
        await withStoreRoot(s31, e(WorkspaceFilePreviewModal, { conversationId: 31, path: '/srv/docs/guide.md', onClose: () => {}, inline: true }), async ({ host }) => {
          await flush(); assert.ok(host.querySelector('[data-slot-probe="workspace-file:modal"]'))
          const p = received.findLast((x) => x.source.kind === 'workspace-file' && x.surface === 'modal' && x.loaded)!
          assert.deepEqual([p.source, p.name, p.markdown, p.textExceeded], [expectedFileSrc, 'guide.md', true, false])
        })
        await withStoreRoot(s31, e(WorkspaceFileSurface, { conversationId: 31, path: '/srv/docs/guide.md' }), async ({ host }) => {
          await flush(); assert.ok(host.querySelector('[data-slot-probe="workspace-file:surface"]'))
          assert.deepEqual(received.findLast((x) => x.source.kind === 'workspace-file' && x.surface === 'surface' && x.loaded)!.source, expectedFileSrc)
        })
        await withStoreRoot(s31, e(ArtifactPreviewModal, { artifactId: 'art-csv', conversationId: 32, onClose: () => {}, inline: true }), async ({ host }) => {
          await flush(); const t = host.querySelector('.helmx-modal-toolbar')!
          assert.ok(t.querySelector('button[aria-label="Copy"]') && t.querySelector('[data-slot-probe="artifact:modal"]') && t.querySelector('button[aria-label="Download"]'))
        })
        await withStoreRoot(s31, e(ArtifactPreviewSurface, { artifactId: 'art-csv', conversationId: 32 }), async ({ host }) => {
          await flush(); const tb = host.querySelector('.preview-surface-toolbar')!
          assert.ok(tb.querySelector('button[aria-label="Copy"]') && tb.querySelector('[data-slot-probe="artifact:surface"]') && tb.querySelector('button[aria-label="Download"]'))
        })
        await withStoreRoot(s31, e(WorkspaceFilePreviewModal, { conversationId: 32, path: '/var/img/chart.png', onClose: () => {}, inline: true }), async ({ host }) => {
          await waitForCondition(() => host.querySelector('img.preview-modal-image') !== null)
          const t = host.querySelector('.helmx-modal-header-tools')!
          const titleRow = host.querySelector('.helmx-modal-title-row')!
          assert.ok(!host.querySelector('.helmx-modal-toolbar') && /Outside cwd/.test(titleRow.textContent ?? '') && /mac-mini/.test(titleRow.textContent ?? ''))
          // 无工具条弹窗：头部只留状态徽标（体积折进标题提示），次级「刷新」进「更多」。
          assert.ok(titleRow.querySelectorAll('.badge').length === 2 && /chart\.png · 4 B/.test(host.querySelector('.preview-modal-title')?.getAttribute('title') ?? ''))
          assert.ok(t.querySelector('button.preview-more-trigger') && t.querySelector('[data-slot-probe="workspace-file:modal"]') && t.querySelector('button[aria-label="Download"]') && !t.querySelector('button[aria-label="Copy"]') && !t.querySelector('button[aria-label="Refresh file"]'))
          await openPreviewMore(); assert.deepEqual(menuItemLabels(), ['Refresh file'])
          await actKey(document.body.querySelector<HTMLElement>('[role="menu"]')!, 'Escape'); await flush()
        })
        await withStoreRoot(s31, e(WorkspaceFileSurface, { conversationId: 32, path: '/var/img/chart.png' }), async ({ host }) => {
          await waitForCondition(() => host.querySelector('img.preview-modal-image') !== null)
          const tb = host.querySelector('.preview-surface-toolbar')!, a = tb.querySelector('.helmx-pane-toolbar-actions')!, m = tb.querySelector('.helmx-pane-toolbar-meta')?.textContent ?? ''
          assert.ok(/Outside cwd/.test(m) && /mac-mini/.test(m) && a.querySelector('button.preview-more-trigger') && a.querySelector('[data-slot-probe="workspace-file:surface"]') && a.querySelector('button[aria-label="Download"]') && !a.querySelector('button[aria-label="Copy"]') && !a.querySelector('button[aria-label="Refresh file"]'))
          // 非文本预览无 start：P3 徽标留在首行 meta，体积不再占位（折进路径提示）。
          assert.ok(tb.querySelector('.helmx-pane-toolbar-start') === null && tb.querySelectorAll('.badge').length === 2 && tb.querySelector('.preview-surface-path')?.getAttribute('title') === '/var/img/chart.png · 4 B')
        })
        await withStoreRoot(s31, e(ArtifactPreviewSurface, { artifactId: 'art-slot-s', conversationId: 31 }), async ({ host }) => {
          await flush(); assert.ok(host.querySelector('[data-slot-probe="artifact:surface"]'))
          assert.deepEqual(received.findLast((x) => x.source.kind === 'artifact' && x.surface === 'surface' && x.loaded)!.source, { kind: 'artifact', artifactId: 'art-slot-s', conversationId: 31 })
          await act(async () => { s31.updateLive((prev) => ({ ...prev, uiContributions: [] })) }); await flush()
          assert.ok(!host.querySelector('[data-slot-probe]'))
        })
      })

      // 3. Retry recovery (artifact + file modal/surface) + Escape focus restore
      let failFirst = true
      await withPreviewFetch(async () => (failFirst ? ((failFirst = false), jsonOk({ error: { message: 'Node offline' } }, 503)) : mdResp('# Recovered\n\nReady')), async () => {
        const s = makeTestStore({ conversations: [conv(33, '/repo')], conversationArtifacts: { 33: [artifactMeta('art-retry', 33, 'retry.md', 'text/markdown', 38)] } })
        for (const el of [
          e(ArtifactPreviewSurface, { artifactId: 'art-retry', conversationId: 33 }),
          e(WorkspaceFilePreviewModal, { conversationId: 33, path: 'README.md', onClose: () => {}, inline: true }),
          e(WorkspaceFileSurface, { conversationId: 33, path: 'README.md' }),
        ]) {
          failFirst = true
          await withStoreRoot(s, el, async ({ host }) => {
            await flush(); await actClick(host.querySelector<HTMLButtonElement>('.preview-modal-error-row button')); await flush()
            assert.ok(!host.querySelector('.preview-modal-error-row') && /Recovered/.test(host.querySelector('.artifact-markdown-preview')?.textContent ?? ''))
          })
        }
      })

      await withPreviewFetch(async () => mdResp('# Focus Check\n\nBody'), async () => {
        const s = makeTestStore({ conversations: [conv(34, '/repo')] })
        function FocusHarness() {
          const [open, setOpen] = React.useState(false)
          return e(HostStoreProviders, { value: s }, e('button', { type: 'button', 'data-open-preview': 'true', onClick: () => setOpen(true) }, 'Open'), open ? e(WorkspaceFilePreviewModal, { conversationId: 34, path: 'docs/focus.md', onClose: () => setOpen(false), inline: true }) : null)
        }
        await withMountedRoot(e(FocusHarness), async ({ host }) => {
          const opener = host.querySelector<HTMLButtonElement>('[data-open-preview="true"]')!
          opener.focus(); await actClick(opener); await flush()
          assert.ok(host.querySelector('.preview-modal-body[role="region"]')?.getAttribute('tabindex') === '0' && host.querySelector('[role="dialog"]')!.contains(document.activeElement))
          await actKey(document, 'Escape'); await flush()
          assert.ok(!host.querySelector('[role="dialog"]') && document.activeElement === opener)
        })
        await withStoreRoot(s, e(WorkspaceFileSurface, { conversationId: 34, path: 'docs/focus.md' }), async ({ host }) => {
          await flush(); const region = host.querySelector<HTMLElement>('.preview-modal-body.preview-surface-body[role="region"]')!
          assert.equal(region.getAttribute('tabindex'), '0'); region.focus(); assert.ok(document.activeElement === region)
        })
      })
    })
  })

  test('行范围点击、划词提问/引用回填与越权路径/跨无关会话产物安全降级', async () => {
    clearPendingComposerInserts()
    const delivered: NormalizedComposerInsertPayload[] = []
    const unreg = registerComposerInsertTarget({ conversationId: 35, panel: 'primary', isActive: () => true, apply: (p) => { delivered.push(p) } })
    try {
      await withObjectUrlShim(async () => {
        await withPreviewFetch(async (input) => {
          const u = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          if (u.includes('/files/content')) return new Response('const one = 1\nconst two = 2\nconst three = 3\n', { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Helmx-Workspace-Inside-Cwd': u.includes('%2Fetc%2F') ? 'false' : 'true', 'X-Helmx-Workspace-Node-Id': 'local' } })
          return u.endsWith('/meta') ? jsonOk(artifactMeta('art-foreign', 99, 'foreign.md', 'text/markdown', 64)) : mdResp('# Foreign Artifact')
        }, async () => {
          const s = makeTestStore({ conversations: [conv(35, '/repo'), conv(99, '/other')], primaryTarget: { kind: 'conversation', conversationId: 35 } })
          let closes = 0
          await withStoreRoot(s, e(WorkspaceFilePreviewModal, { conversationId: 35, path: 'src/demo.ts', onClose: () => { closes += 1 }, inline: true }), async ({ host }) => {
            await waitForCondition(() => host.querySelector('.code-line-num') !== null)
            const nums = host.querySelectorAll<HTMLElement>('.code-line-num')
            await actClick(nums[0]!)
            await act(async () => { nums[2]!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true })) })
            await waitForCondition(() => host.textContent?.includes('L1-3') === true)

            const range = document.createRange(); range.selectNodeContents(host.querySelector<HTMLElement>('[data-line="2"]')!)
            await act(async () => {
              const sel = document.getSelection()!
              sel.removeAllRanges()
              sel.addRange(range)
              document.dispatchEvent(new Event('selectionchange'))
            })
            await waitForCondition(() => host.querySelector('[data-helmx-selection-bar="true"]') !== null)
            await actClick(host.querySelector<HTMLButtonElement>('[data-helmx-selection-bar="true"] button')!)
            assert.deepEqual([delivered.length, delivered[0]!.references[0]?.provider, delivered[0]!.references[0]?.id, closes], [1, 'core:workspace', 'src/demo.ts#L2', 1])
            assert.match(delivered[0]!.insertText ?? '', /const two = 2/)
          })
          await withStoreRoot(s, e(WorkspaceFileSurface, { conversationId: 35, path: '/etc/hosts' }), async ({ host }) => {
            await waitForCondition(() => host.querySelector('.code-line-num') !== null)
            await actClick(host.querySelector<HTMLButtonElement>('button[data-preview-reference="true"]')!)
            assert.ok(delivered[1]!.references.length === 0 && /\/etc\/hosts/.test(delivered[1]!.insertText ?? ''))
          })
          await withStoreRoot(s, e(ArtifactPreviewSurface, { artifactId: 'art-foreign', conversationId: 99 }), async ({ host }) => {
            await waitForCondition(() => host.querySelector('button[data-preview-reference="true"]') !== null)
            await actClick(host.querySelector<HTMLButtonElement>('button[data-preview-reference="true"]')!)
            assert.ok(delivered[2]!.attachments.length === 0 && /artifact:art-foreign/.test(delivered[2]!.insertText ?? ''))
          })
        })
      })
    } finally { unreg(); clearPendingComposerInserts() }
  })
})
