import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'vitest'
import * as React from 'react'
import { StrictMode, act } from 'react'
import {
  PREVIEW_TOOLBAR_SLOT,
  type ArtifactMetadata,
  type ConversationSummary,
  type PreviewToolbarSlotProps,
} from '@helmx/protocol'
import {
  actClick,
  actKey,
  ensureHappyDom,
  flushMacrotask,
  resetHappyDom,
  waitForCondition,
  withMountedRoot,
} from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { deferred, makeConversation, makePlugin, makeTestStore } from './helpers/fixtures.js'
import type { NormalizedComposerInsertPayload } from '../src/conversation/composer-insert-bridge.js'

ensureHappyDom()

const { WorkspaceFileSurface } = await import('../src/conversation/WorkspaceFileSurface.js')
const { WorkspaceFilePreviewModal } = await import('../src/conversation/WorkspaceFilePreviewModal.js')
const { ArtifactPreviewSurface } = await import('../src/conversation/ArtifactPreviewSurface.js')
const { ArtifactPreviewModal } = await import('../src/conversation/ArtifactPreviewModal.js')
const {
  clearPendingComposerInserts,
  registerComposerInsertTarget,
} = await import('../src/conversation/composer-insert-bridge.js')
const { seedPluginClientModule } = await import('../src/lib/plugin-client.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')

const e = React.createElement

const conv = (
  id: number,
  cwd: string,
  extra: Partial<Pick<ConversationSummary,
  'status' | 'completionSeq' | 'nodeId'>> = {},
) =>
  makeConversation(id, { title: `Conv ${id}`, cwd, ...extra })

const artifactMeta = (
  id: string,
  conversationId: number,
  name: string,
  mimeType: string,
  size: number,
): ArtifactMetadata => ({
  id, conversationId, kind: 'upload', name, path: `artifacts/${conversationId}/${name}`, mimeType, size, createdAt: 1767225600000,
})

async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await flushMacrotask(0)
}

async function withObjectUrlShim<T>(fn: (shim: { active: () => string[] }) => Promise<T>): Promise<T> {
  const origCreate = URL.createObjectURL
  const origRevoke = URL.revokeObjectURL
  const live = new Set<string>()
  let seq = 0
  URL.createObjectURL = (() => {
    const url = `blob:surface-test-${++seq}`
    live.add(url)
    return url
  }) as typeof URL.createObjectURL
  URL.revokeObjectURL = ((url: string) => { live.delete(url) }) as typeof URL.revokeObjectURL
  try {
    return await fn({ active: () => [...live] })
  } finally {
    URL.createObjectURL = origCreate
    URL.revokeObjectURL = origRevoke
  }
}

const mdResponse = (text: string) =>
  new Response(
    new Blob([text], { type: 'text/markdown' }),
    { status: 200, headers: { 'Content-Type': 'text/markdown; charset=utf-8' } },
  )

const wrap = (store: ReturnType<typeof makeTestStore>, child: React.ReactElement) =>
  e(HostStoreProviders, { value: store }, child)

describe('WorkspaceFileSurface & ArtifactPreviewSurface', () => {
  beforeEach(ensureHappyDom)
  afterEach(resetHappyDom)

  test('WorkspaceFileSurface renders modal-free loading, loaded Markdown, and explicit error states', async () => {
    const pending = deferred<Response>()
    let failNext = false
    await withObjectUrlShim(async () => {
      await withFetchStub(
        async () =>
          (failNext ? jsonOk({ error: { code: 'not_found', message: 'File missing' } }, 404) : pending.promise),
        async () => {
          const store = makeTestStore({ conversations: [conv(11, '/repo')] })
          await withMountedRoot(wrap(
            store,
            e(WorkspaceFileSurface, { conversationId: 11, path: 'docs/guide.md' }),
          ), async ({ host, rerender }) => {
            assert.ok(host.querySelector('[role="dialog"]') === null)
            const pane =
              host.querySelector<HTMLElement>('.helmx-pane.preview-surface-pane[data-preview-surface="file"]')!
            assert.ok(pane.querySelector('header.pane-topbar.preview-surface-topbar') === null)
            const topbar =
              pane.querySelector<HTMLElement>('.preview-surface-toolbar.helmx-pane-toolbar[role="toolbar"]')!
            assert.equal(
              topbar.querySelector('.helmx-pane-toolbar-meta .preview-surface-path')?.getAttribute('title'),
              'docs/guide.md',
            )
            assert.ok(pane.querySelector('.preview-modal-body.preview-surface-body .preview-modal-loading') !== null)

            pending.resolve(mdResponse('# Guide\n\nBody text\n'))
            await flush()
            assert.ok(pane.querySelector('.preview-modal-loading') === null &&
              pane.querySelector('.artifact-markdown-preview') !== null)
            const startSlot = topbar.querySelector<HTMLElement>('.helmx-pane-toolbar-start')!
            const actionsSlot = topbar.querySelector<HTMLElement>('.helmx-pane-toolbar-actions')!
            assert.ok(startSlot.querySelector('.helmx-tabs-segmented.helmx-tabs-sm') !== null)
            assert.ok(startSlot.querySelector('.conversation-outline-trigger') !== null)
            assert.ok(actionsSlot.querySelector('button[aria-label="Refresh file"]') !== null)
            assert.ok(actionsSlot.querySelector('button[aria-label="Copy"] .pane-action-label') !== null)
            assert.ok(actionsSlot.querySelector('button[aria-label="Download"] .pane-action-label') !== null)

            failNext = true
            await rerender(wrap(store, e(WorkspaceFileSurface, { conversationId: 11, path: 'docs/missing.md' })))
            await flush()
            assert.match(
              pane.querySelector('.preview-surface-body .callout.callout-error')?.textContent ?? '',
              /File missing/,
            )
          })
        },
      )
    })
  })

  test('WorkspaceFileSurface defaults #L startLine to source view with line badge and toggles cleanly to rich view', async () => {
    await withObjectUrlShim(async () => {
      await withFetchStub(async () => mdResponse('# Title\n\n## Section\n\nBody\n'), async () => {
        const store = makeTestStore({ conversations: [conv(12, '/repo')] })
        await withMountedRoot(
          wrap(store, e(WorkspaceFileSurface, { conversationId: 12, path: 'CHANGELOG.md', startLine: 2, endLine: 3 })),
          async ({ host }) => {
            await flush()
            assert.ok(host.querySelector('.preview-modal-code') !== null &&
              host.querySelector('.artifact-markdown-preview') === null)
            const toolbar =
              host.querySelector<HTMLElement>('.preview-surface-toolbar.helmx-pane-toolbar[role="toolbar"]')!
            assert.ok(toolbar.querySelector('.helmx-pane-toolbar-start .helmx-tabs-segmented') !== null)
            assert.match(toolbar.querySelector('.helmx-pane-toolbar-meta')?.textContent ?? '', /L2-3/)
            assert.doesNotMatch(toolbar.querySelector('.helmx-pane-toolbar-actions')?.textContent ?? '', /L2-3/)
            assert.ok(
              toolbar.querySelector('.helmx-pane-toolbar-actions button[aria-label="Copy"] .pane-action-label') !== null
            )
            assert.equal(host.querySelector('.code-line[data-line="2"]')?.getAttribute('data-highlighted'), 'true')
            assert.equal(host.querySelector('.code-line[data-line="3"]')?.getAttribute('data-highlighted'), 'true')
            assert.equal(host.querySelector('.code-line[data-line="1"]')?.getAttribute('data-highlighted'), null)

            const richTab =
              [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((el) => el.textContent?.includes('Rich text'))!
            await act(async () => {
              richTab.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true }))
              richTab.click()
            })
            await flush()
            assert.ok(host.querySelector('.artifact-markdown-preview') !== null &&
              host.querySelector('.preview-modal-code') === null)
          },
        )
      })
    })
  })

  test('WorkspaceFileSurface pauses focus/settlement revalidation while active=false and revalidates when active flips false -> true', async () => {
    let fetchCount = 0
    let bodyText = '# Version 1\n\nInitial'
    await withObjectUrlShim(async () => {
      await withFetchStub(async () => { fetchCount += 1; return mdResponse(bodyText) }, async () => {
        const store = makeTestStore({ conversations: [conv(14, '/repo', { status: 'working', completionSeq: 1 })] })
        await withMountedRoot(wrap(
          store,
          e(WorkspaceFileSurface, { conversationId: 14, path: 'notes.md', active: false }),
        ), async ({ host, rerender }) => {
          await flush()
          assert.equal(fetchCount, 1)
          const previewBefore = host.querySelector<HTMLElement>('.artifact-markdown-preview')!
          assert.match(previewBefore.textContent ?? '', /Version 1/)

          bodyText = '# Version 2\n\nUpdated while hidden'
          await act(async () => {
            window.dispatchEvent(new Event('focus'))
            document.dispatchEvent(new Event('visibilitychange'))
            store.updateLive((prev) => ({
              ...prev,
              conversations: [conv(14, '/repo', { status: 'idle', completionSeq: 2 })],
            }))
          })
          await flush()
          assert.equal(fetchCount, 1)

          await rerender(wrap(store, e(WorkspaceFileSurface, { conversationId: 14, path: 'notes.md', active: true })))
          await flush()
          assert.equal(fetchCount, 2)
          assert.ok(host.querySelector('.artifact-markdown-preview') === previewBefore)
          assert.match(previewBefore.textContent ?? '', /Version 2/)
        })
      })
    })
  })

  test('WorkspaceFileSurface revalidates on focus when active=true and notifies on manual refresh error', async () => {
    let fetchCount = 0
    let failNext = false
    let bodyText = '# Active Initial\n\nBody'
    await withObjectUrlShim(async () => {
      await withFetchStub(async () => {
        fetchCount += 1
        return failNext ? jsonOk({ error: { code: 'io_error', message: 'Disk timeout' } }, 500) : mdResponse(bodyText)
      }, async () => {
        const store = makeTestStore({ conversations: [conv(16, '/repo')] })
        await withMountedRoot(wrap(
          store,
          e(WorkspaceFileSurface, { conversationId: 16, path: 'active.md', active: true }),
        ), async ({ host }) => {
          await flush()
          assert.equal(fetchCount, 1)
          assert.match(host.textContent ?? '', /Active Initial/)

          bodyText = '# Active Refocused\n\nFresh body'
          await act(async () => { window.dispatchEvent(new Event('focus')) })
          await flush()
          assert.equal(fetchCount, 2)
          assert.match(host.textContent ?? '', /Active Refocused/)

          failNext = true
          await actClick(host.querySelector<HTMLButtonElement>('button[aria-label="Refresh file"]'))
          await flush()
          assert.equal(store.getNotices().length, 1)
          assert.match(store.getNotices()[0]!.body ?? '', /Disk timeout/)
          assert.match(host.textContent ?? '', /Sync failed/)
        })
      })
    })
  })

  test('WorkspaceFileSurface survives React 19 StrictMode double-mount with live blob URLs and revokes all on unmount', async () => {
    await withObjectUrlShim(async (shim) => {
      await withFetchStub(
        async () =>
          new Response(
            new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }),
            { status: 200, headers: { 'Content-Type': 'image/png' } },
          ),
        async () => {
          const store = makeTestStore({ conversations: [conv(15, '/repo')] })
          await withMountedRoot(e(
            StrictMode,
            null,
            wrap(store, e(WorkspaceFileSurface, { conversationId: 15, path: 'assets/chart.png' })),
          ), async ({ host }) => {
            await waitForCondition(() => host.querySelector('img.preview-modal-image') !== null)
            const src = host.querySelector<HTMLImageElement>('img.preview-modal-image')!.getAttribute('src') ?? ''
            assert.match(src, /^blob:surface-test-/)
            assert.deepEqual(shim.active(), [src])
          })
          assert.equal(shim.active().length, 0)
        },
      )
    })
  })

  test('ArtifactPreviewSurface loads blob + metadata, toggles Markdown Rich/Source, and cleans up StrictMode double-mount', async () => {
    const mdBytes = new TextEncoder().encode('# Report\n\n## Summary\n\nDetails')
    const pngBytes = new Uint8Array([137, 80, 78, 71])
    let loadMetaCalls = 0

    await withObjectUrlShim(async (shim) => {
      await withFetchStub(async (input) => {
        const url = String(input)
        if (url.includes('/api/artifacts/art-md/content')) return new Response(
          new Blob([mdBytes], { type: 'text/markdown' }),
          { status: 200 },
        )
        if (url.includes('/api/artifacts/art-img/content')) return new Response(
          new Blob([pngBytes], { type: 'image/png' }),
          { status: 200 },
        )
        return new Response('not found', { status: 404 })
      }, async () => {
        const store = makeTestStore({ conversations: [conv(21, '/repo')], conversationArtifacts: {} })
        const origLoad = store.actions.loadConversationArtifacts
        ;(store.actions as unknown as { loadConversationArtifacts: typeof origLoad }).loadConversationArtifacts =
          async (convId) => {
          loadMetaCalls += 1
          store.setConversationArtifacts({
            [convId]: [
              artifactMeta('art-md', convId, 'report.md', 'text/markdown', mdBytes.byteLength),
              artifactMeta('art-img', convId, 'plot.png', 'image/png', pngBytes.byteLength),
            ],
          })
          return origLoad(convId)
        }

        await withMountedRoot(wrap(
          store,
          e(ArtifactPreviewSurface, { artifactId: 'art-md', conversationId: 21 }),
        ), async ({ host }) => {
          await flush()
          assert.equal(loadMetaCalls, 1)
          const pane =
            host.querySelector<HTMLElement>('.helmx-pane.preview-surface-pane[data-preview-surface="artifact"]')!
          assert.equal(pane.querySelector('.preview-surface-toolbar')?.getAttribute('aria-label'), 'report.md')
          assert.ok(pane.querySelector('.preview-surface-path') === null)
          assert.ok(pane.querySelector('.artifact-markdown-preview') !== null)
          assert.ok(pane.querySelector('button[aria-label="Copy"] .pane-action-label') !== null)
          assert.ok(pane.querySelector('button[aria-label="Download"] .pane-action-label') !== null)

          const sourceTab =
            [...pane.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((el) => el.textContent?.includes('Source'))!
          await act(async () => {
            sourceTab.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true }))
            sourceTab.click()
          })
          await flush()
          assert.ok(pane.querySelector('.preview-modal-code') !== null &&
            pane.querySelector('.artifact-markdown-preview') === null)
        })
        assert.equal(shim.active().length, 0)

        await withMountedRoot(e(
          StrictMode,
          null,
          wrap(store, e(ArtifactPreviewSurface, { artifactId: 'art-img', conversationId: 21 })),
        ), async ({ host }) => {
          await waitForCondition(() => host.querySelector('img.preview-modal-image') !== null)
          const src = host.querySelector<HTMLImageElement>('img.preview-modal-image')!.getAttribute('src') ?? ''
          assert.match(src, /^blob:surface-test-/)
          assert.deepEqual(shim.active(), [src])
        })
        assert.equal(shim.active().length, 0)
      })
    })
  })

  test('ArtifactPreviewSurface supports explicit retry when initial blob fetch fails', async () => {
    let attempt = 0
    await withObjectUrlShim(async () => {
      await withFetchStub(async () => {
        attempt += 1
        return attempt === 1 ? jsonOk(
          { error: { message: 'Temporary fetch failure' } },
          500,
        ) : mdResponse('# Recovered Artifact\n\nLoaded on retry')
      }, async () => {
        const store = makeTestStore({
          conversations: [conv(22, '/repo')],
          conversationArtifacts: { 22: [artifactMeta('art-retry', 22, 'retry.md', 'text/markdown', 38)] },
        })
        await withMountedRoot(wrap(
          store,
          e(ArtifactPreviewSurface, { artifactId: 'art-retry', conversationId: 22 }),
        ), async ({ host }) => {
          await flush()
          await actClick(host.querySelector<HTMLButtonElement>('.preview-modal-error-row button'))
          await flush()
          assert.equal(attempt, 2)
          assert.ok(host.querySelector('.preview-modal-error-row') === null)
          assert.match(host.querySelector('.artifact-markdown-preview')?.textContent ?? '', /Recovered Artifact/)
        })
      })
    })
  })
})

describe('PreviewShell modal vs surface contracts', () => {
  beforeEach(ensureHappyDom)
  afterEach(resetHappyDom)

  test('PREVIEW_TOOLBAR_SLOT delivers surface modal|surface and source metadata across workspace file and artifact containers', async () => {
    const received: PreviewToolbarSlotProps[] = []
    seedPluginClientModule('demo-preview-slot', 'slot.tsx', {
      ProbeAction: (props: PreviewToolbarSlotProps) => {
        received.push(props)
        return e('button', { type: 'button', 'data-slot-probe': `${props.source.kind}:${props.surface}` }, `${props.surface}:${props.name}`)
      },
    })

    await withObjectUrlShim(async () => {
      await withFetchStub(async (input) => {
        const url = String(input)
        if (url.startsWith('/api/plugins/')) return new Response(
          '',
          { status: 200, headers: { 'x-helmx-client-hash': 'seeded' } },
        )
        if (url.includes('/api/conversations/31/files/content')) {
          return new Response(new Blob(['# Remote Guide\n\nBody'], { type: 'text/markdown' }), {
            status: 200,
            headers: {
              'Content-Type': 'text/markdown',
              'x-helmx-resolved-path': encodeURIComponent('/srv/docs/guide.md'),
              'x-helmx-inside-cwd': '0',
            },
          })
        }
        if (url.includes('/api/artifacts/art-slot-s/content')) return mdResponse('# Surface Artifact\n')
        return new Response('not found', { status: 404 })
      }, async () => {
        const store = makeTestStore({
          conversations: [conv(31, '/repo', { nodeId: 'gpu-box' })],
          conversationArtifacts: { 31: [artifactMeta('art-slot-s', 31, 'summary.md', 'text/markdown', 19)] },
          plugins: [makePlugin({
            id: 'demo-preview-slot',
            name: 'Demo Preview Slot',
            version: '0.0.0',
            clientHashes: { 'slot.tsx': 'seeded' },
          })],
          uiContributions: [{
            pluginId: 'demo-preview-slot',
            surface: 'plugin.slot',
            spec: {
              id: 'probe-action',
              target: PREVIEW_TOOLBAR_SLOT,
              client: { module: 'slot.tsx', export: 'ProbeAction' },
            },
          }],
        })

        await withMountedRoot(wrap(
          store,
          e(
            WorkspaceFilePreviewModal,
            { conversationId: 31, path: '/srv/docs/guide.md', onClose: () => {}, inline: true },
          ),
        ), async ({ host }) => {
          await flush()
          assert.ok(host.querySelector('[data-slot-probe="workspace-file:modal"]') !== null)
          const p = received.findLast((x) => x.source.kind === 'workspace-file' && x.surface === 'modal' && x.loaded)!
          assert.deepEqual(
            p.source,
            {
              kind: 'workspace-file',
              conversationId: 31,
              path: '/srv/docs/guide.md',
              resolvedPath: '/srv/docs/guide.md',
              nodeId: 'gpu-box',
            },
          )
          assert.deepEqual([p.name, p.markdown, p.textExceeded], ['guide.md', true, false])
        })

        await withMountedRoot(wrap(
          store,
          e(WorkspaceFileSurface, { conversationId: 31, path: '/srv/docs/guide.md' }),
        ), async ({ host }) => {
          await flush()
          assert.ok(host.querySelector('[data-slot-probe="workspace-file:surface"]') !== null)
          const p = received.findLast((x) => x.source.kind === 'workspace-file' && x.surface === 'surface' && x.loaded)!
          assert.deepEqual(
            p.source,
            {
              kind: 'workspace-file',
              conversationId: 31,
              path: '/srv/docs/guide.md',
              resolvedPath: '/srv/docs/guide.md',
              nodeId: 'gpu-box',
            },
          )
        })

        await withMountedRoot(wrap(
          store,
          e(ArtifactPreviewSurface, { artifactId: 'art-slot-s', conversationId: 31 }),
        ), async ({ host }) => {
          await flush()
          assert.ok(host.querySelector('[data-slot-probe="artifact:surface"]') !== null)
          const p = received.findLast((x) => x.source.kind === 'artifact' && x.surface === 'surface' && x.loaded)!
          assert.deepEqual(p.source, { kind: 'artifact', artifactId: 'art-slot-s', conversationId: 31 })
          assert.equal(p.name, 'summary.md')

          await act(async () => { store.updateLive((prev) => ({ ...prev, uiContributions: [] })) })
          await flush()
          assert.ok(host.querySelector('[data-slot-probe]') === null)
        })
      })
    })
  })

  test('preserves modal vs surface differences for non-Markdown artifacts and binary remote outside-cwd workspace files', async () => {
    const csvText = 'k,v\na,1\n'
    const pngBytes = new Uint8Array([137, 80, 78, 71])
    seedPluginClientModule('demo-diff-slot', 'slot.tsx', {
      SlotBtn: (props: PreviewToolbarSlotProps) =>
        e('button', { type: 'button', 'data-diff-slot': props.surface }, 'Slot'),
    })

    await withObjectUrlShim(async () => {
      await withFetchStub(async (input) => {
        const url = String(input)
        if (url.startsWith('/api/plugins/')) return new Response(
          '',
          { status: 200, headers: { 'x-helmx-client-hash': 'seeded' } },
        )
        if (url.includes('/api/artifacts/art-csv/content')) return new Response(
          new Blob([csvText], { type: 'text/csv' }),
          { status: 200 },
        )
        if (url.includes('/api/conversations/32/files/content')) {
          return new Response(new Blob([pngBytes], { type: 'image/png' }), {
            status: 200,
            headers: {
              'Content-Type': 'image/png',
              'x-helmx-resolved-path': encodeURIComponent('/var/img/chart.png'),
              'x-helmx-inside-cwd': '0',
            },
          })
        }
        return new Response('not found', { status: 404 })
      }, async () => {
        const store = makeTestStore({
          conversations: [conv(32, '/repo', { nodeId: 'mac-mini' })],
          conversationArtifacts: { 32: [artifactMeta('art-csv', 32, 'metrics.csv', 'text/csv', csvText.length)] },
          plugins: [makePlugin({
            id: 'demo-diff-slot',
            name: 'Demo Diff Slot',
            version: '0.0.0',
            clientHashes: { 'slot.tsx': 'seeded' },
          })],
          uiContributions: [{
            pluginId: 'demo-diff-slot',
            surface: 'plugin.slot',
            spec: { id: 'diff-slot', target: PREVIEW_TOOLBAR_SLOT, client: { module: 'slot.tsx', export: 'SlotBtn' } },
          }],
        })

        await withMountedRoot(wrap(
          store,
          e(ArtifactPreviewModal, { artifactId: 'art-csv', conversationId: 32, onClose: () => {}, inline: true }),
        ), async ({ host }) => {
          await flush()
          assert.ok(host.querySelector('.helmx-modal-toolbar') === null)
          const tools = host.querySelector<HTMLElement>('.helmx-modal-header-tools')!
          assert.ok(tools.querySelector('button[aria-label="Copy"]') === null)
          assert.ok(tools.querySelector('[data-diff-slot="modal"]') !== null &&
            tools.querySelector('button[aria-label="Download"]') !== null)
        })

        await withMountedRoot(wrap(
          store,
          e(ArtifactPreviewSurface, { artifactId: 'art-csv', conversationId: 32 }),
        ), async ({ host }) => {
          await flush()
          const tb = host.querySelector<HTMLElement>('.preview-surface-toolbar')!
          assert.ok(tb.querySelector('button[aria-label="Copy"]') !== null &&
            tb.querySelector('[data-diff-slot="surface"]') !== null &&
              tb.querySelector('button[aria-label="Download"]') !== null)
        })

        await withMountedRoot(wrap(
          store,
          e(
            WorkspaceFilePreviewModal,
            { conversationId: 32, path: '/var/img/chart.png', onClose: () => {}, inline: true },
          ),
        ), async ({ host }) => {
          await waitForCondition(() => host.querySelector('img.preview-modal-image') !== null)
          assert.ok(host.querySelector('.helmx-modal-toolbar') === null)
          const titleRow = host.querySelector<HTMLElement>('.helmx-modal-title-row')!
          assert.match(titleRow.textContent ?? '', /Outside cwd/)
          assert.match(titleRow.textContent ?? '', /mac-mini/)
          const tools = host.querySelector<HTMLElement>('.helmx-modal-header-tools')!
          assert.ok(tools.querySelector('button[aria-label="Refresh file"]') !== null &&
            tools.querySelector('[data-diff-slot="modal"]') !== null &&
              tools.querySelector('button[aria-label="Download"]') !== null &&
                tools.querySelector('button[aria-label="Copy"]') === null)
        })

        await withMountedRoot(wrap(
          store,
          e(WorkspaceFileSurface, { conversationId: 32, path: '/var/img/chart.png' }),
        ), async ({ host }) => {
          await waitForCondition(() => host.querySelector('img.preview-modal-image') !== null)
          const metaSlot = host.querySelector<HTMLElement>('.preview-surface-toolbar .helmx-pane-toolbar-meta')!
          const actionsSlot = host.querySelector<HTMLElement>('.preview-surface-toolbar .helmx-pane-toolbar-actions')!
          assert.match(metaSlot.textContent ?? '', /Outside cwd/)
          assert.match(metaSlot.textContent ?? '', /mac-mini/)
          assert.ok(actionsSlot.querySelector('button[aria-label="Refresh file"]') !== null &&
            actionsSlot.querySelector('[data-diff-slot="surface"]') !== null &&
              actionsSlot.querySelector('button[aria-label="Download"]') !== null &&
                actionsSlot.querySelector('button[aria-label="Copy"]') === null)
        })
      })
    })
  })

  test('WorkspaceFilePreviewModal and WorkspaceFileSurface both recover from initial load error via Retry button', async () => {
    let failFirst = true
    await withObjectUrlShim(async () => {
      await withFetchStub(async () => {
        if (failFirst) {
          failFirst = false
          return jsonOk({ error: { message: 'Node offline' } }, 503)
        }
        return mdResponse('# Recovered File\n\nReady')
      }, async () => {
        const store = makeTestStore({ conversations: [conv(33, '/repo')] })
        for (const el of [
          wrap(
            store,
            e(WorkspaceFilePreviewModal, { conversationId: 33, path: 'README.md', onClose: () => {}, inline: true }),
          ),
          wrap(store, e(WorkspaceFileSurface, { conversationId: 33, path: 'README.md' })),
        ]) {
          failFirst = true
          await withMountedRoot(el, async ({ host }) => {
            await flush()
            await actClick(host.querySelector<HTMLButtonElement>('.preview-modal-error-row button'))
            await flush()
            assert.ok(host.querySelector('.preview-modal-error-row') === null)
            assert.match(host.querySelector('.artifact-markdown-preview')?.textContent ?? '', /Recovered File/)
          })
        }
      })
    })
  })

  test('modal preview restores focus to opener on Escape close and both containers expose focusable scroll regions', async () => {
    await withObjectUrlShim(async () => {
      await withFetchStub(async () => mdResponse('# Focus Check\n\nBody'), async () => {
        const store = makeTestStore({ conversations: [conv(34, '/repo')] })
        function ModalFocusHarness(): React.ReactNode {
          const [open, setOpen] = React.useState(false)
          return e(
            HostStoreProviders,
            { value: store },
            e('button', { type: 'button', 'data-open-preview': 'true', onClick: () => setOpen(true) }, 'Open preview'),
            open ? e(
              WorkspaceFilePreviewModal,
              { conversationId: 34, path: 'docs/focus.md', onClose: () => setOpen(false), inline: true },
            ) : null,
          )
        }
        await withMountedRoot(e(ModalFocusHarness), async ({ host }) => {
          const opener = host.querySelector<HTMLButtonElement>('[data-open-preview="true"]')!
          opener.focus()
          assert.ok(document.activeElement === opener)
          await actClick(opener)
          await flush()
          const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!
          const bodyRegion = host.querySelector<HTMLElement>('.preview-modal-body[role="region"]')!
          assert.equal(bodyRegion.getAttribute('tabindex'), '0')
          assert.ok(dialog.contains(document.activeElement))
          await actKey(document, 'Escape')
          await flush()
          assert.ok(host.querySelector('[role="dialog"]') === null)
          assert.ok(document.activeElement === opener)
        })

        await withMountedRoot(wrap(
          store,
          e(WorkspaceFileSurface, { conversationId: 34, path: 'docs/focus.md' }),
        ), async ({ host }) => {
          await flush()
          const surfaceRegion =
            host.querySelector<HTMLElement>('.preview-modal-body.preview-surface-body[role="region"]')!
          assert.equal(surfaceRegion.getAttribute('tabindex'), '0')
          surfaceRegion.focus()
          assert.ok(document.activeElement === surfaceRegion)
        })
      })
    })
  })

  test('WorkspaceFileSurface & ArtifactPreviewSurface 支持点击行范围、划词提问/引用回填且对越权路径/跨无关会话产物安全降级', async () => {
    clearPendingComposerInserts()
    const delivered: NormalizedComposerInsertPayload[] = []
    const unregister = registerComposerInsertTarget({
      conversationId: 35,
      panel: 'primary',
      isActive: () => true,
      apply: (payload) => {
        delivered.push(payload)
      },
    })

    try {
      await withObjectUrlShim(async () => {
        await withFetchStub(async (input) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          if (url.includes('/files/content')) {
            return new Response('const one = 1\nconst two = 2\nconst three = 3\n', {
              status: 200,
              headers: {
                'Content-Type': 'text/plain; charset=utf-8',
                'X-Helmx-Workspace-Inside-Cwd': url.includes('%2Fetc%2F') ? 'false' : 'true',
                'X-Helmx-Workspace-Node-Id': 'local',
              },
            })
          }
          if (url.endsWith('/meta')) {
            return jsonOk(artifactMeta('art-foreign', 99, 'foreign.md', 'text/markdown', 64))
          }
          return mdResponse('# Foreign Artifact\n\nCross-session note')
        }, async () => {
          const store = makeTestStore({
            conversations: [conv(35, '/repo'), conv(99, '/other')],
            primaryTarget: { kind: 'conversation', conversationId: 35 },
          })
          // 1) insideCwd 文件点击行号 + Shift 范围 + 划词提问 + 一键引用
          let closeCount = 0
          await withMountedRoot(
            wrap(store, e(WorkspaceFilePreviewModal, { conversationId: 35, path: 'src/demo.ts', onClose: () => { closeCount += 1 }, inline: true })),
            async ({ host }) => {
              await waitForCondition(() => host.querySelector('.code-line-num') !== null)
              const lineNums = host.querySelectorAll<HTMLElement>('.code-line-num')
              await actClick(lineNums[0]!)
              await act(async () => {
                lineNums[2]!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, shiftKey: true }))
              })
              await waitForCondition(() => host.textContent?.includes('L1-3') === true)

              const lineRow = host.querySelector<HTMLElement>('[data-line="2"]')!
              const sel = document.getSelection()!
              const range = document.createRange()
              range.selectNodeContents(lineRow)
              sel.removeAllRanges()
              sel.addRange(range)
              await act(async () => {
                document.dispatchEvent(new Event('selectionchange'))
              })
              await waitForCondition(() => host.querySelector('[data-helmx-selection-bar="true"]') !== null)
              const askBtn = host.querySelector<HTMLButtonElement>('[data-helmx-selection-bar="true"] button')!
              await actClick(askBtn)

              assert.equal(delivered.length, 1)
              assert.equal(delivered[0]!.references[0]?.provider, 'core:workspace')
              assert.equal(delivered[0]!.references[0]?.id, 'src/demo.ts#L2')
              assert.match(delivered[0]!.insertText ?? '', /const two = 2/)
              assert.equal(closeCount, 1)
            },
          )

          // 2) outsideCwd 文件绝不提交 core:workspace 引用
          await withMountedRoot(
            wrap(store, e(WorkspaceFileSurface, { conversationId: 35, path: '/etc/hosts' })),
            async ({ host }) => {
              await waitForCondition(() => host.querySelector('.code-line-num') !== null)
              const refBtn = host.querySelector<HTMLButtonElement>('button[data-preview-reference="true"]')!
              await actClick(refBtn)
              assert.equal(delivered.length, 2)
              assert.equal(delivered[1]!.references.length, 0)
              assert.match(delivered[1]!.insertText ?? '', /\/etc\/hosts/)
            },
          )

          // 3) 非当前/无谱系会话产物点击引用不传递未授权附件 ID，退回安全文本标记
          await withMountedRoot(
            wrap(store, e(ArtifactPreviewSurface, { artifactId: 'art-foreign', conversationId: 99 })),
            async ({ host }) => {
              await waitForCondition(() => host.querySelector('button[data-preview-reference="true"]') !== null)
              const refBtn = host.querySelector<HTMLButtonElement>('button[data-preview-reference="true"]')!
              await actClick(refBtn)
              assert.equal(delivered.length, 3)
              assert.equal(delivered[2]!.attachments.length, 0)
              assert.match(delivered[2]!.insertText ?? '', /artifact:art-foreign/)
            },
          )
        })
      })
    } finally {
      unregister()
      clearPendingComposerInserts()
    }
  })
})
