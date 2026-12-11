import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test, afterEach, beforeEach, describe } from 'vitest'
import * as React from 'react'
import { StrictMode, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  PREVIEW_TOOLBAR_SLOT,
  type ArtifactMetadata,
  type ConversationSummary,
  type PreviewToolbarSlotProps,
} from '@helmx/protocol'
import { ensureHappyDom, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'

ensureHappyDom()

const { WorkspaceFileSurface } = await import('../src/conversation/WorkspaceFileSurface.js')
const { WorkspaceFilePreviewModal } = await import('../src/conversation/WorkspaceFilePreviewModal.js')
const { ArtifactPreviewSurface } = await import('../src/conversation/ArtifactPreviewSurface.js')
const { ArtifactPreviewModal } = await import('../src/conversation/ArtifactPreviewModal.js')
const { seedPluginClientModule } = await import('../src/lib/plugin-client.js')
const { makeTestStore } = await import('./helpers/store.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')

const e = React.createElement

function conv(
  id: number,
  cwd: string,
  extra: Partial<Pick<ConversationSummary, 'status' | 'completionSeq' | 'nodeId'>> = {},
): ConversationSummary {
  return {
    id,
    title: `Conv ${id}`,
    profileId: 'assistant',
    nodeId: extra.nodeId ?? 'local',
    cwd,
    tags: [],
    status: extra.status ?? 'idle',
    completionSeq: extra.completionSeq ?? 0,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
  } as unknown as ConversationSummary
}

function artifactMeta(
  id: string,
  conversationId: number,
  name: string,
  mimeType: string,
  size: number,
): ArtifactMetadata {
  return {
    id,
    conversationId,
    kind: 'upload',
    name,
    path: `artifacts/${conversationId}/${name}`,
    mimeType,
    size,
    createdAt: 1767225600000,
  }
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (err: unknown) => void
} {
  let resolve!: (value: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function installObjectUrlShim(): {
  active: () => string[]
  created: () => string[]
  restore: () => void
} {
  const origCreate = URL.createObjectURL
  const origRevoke = URL.revokeObjectURL
  const created: string[] = []
  const live = new Set<string>()
  let seq = 0
  URL.createObjectURL = (() => {
    seq += 1
    const url = `blob:surface-test-${seq}`
    created.push(url)
    live.add(url)
    return url
  }) as typeof URL.createObjectURL
  URL.revokeObjectURL = ((url: string) => {
    live.delete(url)
  }) as typeof URL.revokeObjectURL
  return {
    active: () => [...live],
    created: () => [...created],
    restore: () => {
      URL.createObjectURL = origCreate
      URL.revokeObjectURL = origRevoke
    },
  }
}

async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    })
  }
}

function mount(element: React.ReactElement): {
  host: HTMLElement
  root: Root
  rerender: (next: React.ReactElement) => Promise<void>
  unmount: () => void
} {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => {
    root.render(element)
  })
  return {
    host,
    root,
    rerender: async (next: React.ReactElement) => {
      await act(async () => {
        root.render(next)
      })
    },
    unmount: () => {
      act(() => {
        root.unmount()
      })
      host.remove()
    },
  }
}

describe('WorkspaceFileSurface & ArtifactPreviewSurface', () => {
  beforeEach(() => {
    ensureHappyDom()
  })

  afterEach(() => {
    resetHappyDom()
  })

  test('WorkspaceFileSurface renders modal-free loading, loaded Markdown, and explicit error states', async () => {
    const origFetch = globalThis.fetch
    const shim = installObjectUrlShim()
    const pending = deferred<Response>()
    let failNext = false

    globalThis.fetch = (async () => {
      if (failNext) {
        return new Response(
          JSON.stringify({ error: { code: 'not_found', message: 'File missing' } }),
          { status: 404, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return pending.promise
    }) as typeof fetch

    const store = makeTestStore({ conversations: [conv(11, '/repo')] })
    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(WorkspaceFileSurface, { conversationId: 11, path: 'docs/guide.md' }),
      ),
    )

    try {
      assert.ok(
        mounted.host.querySelector('[role="dialog"]') === null,
        'embedded surface must be modal-free',
      )
      const pane = mounted.host.querySelector<HTMLElement>(
        '.helmx-pane.preview-surface-pane[data-preview-surface="file"]',
      )
      assert.ok(pane !== null, 'root preview-surface-pane rendered')
      assert.ok(pane.querySelector('header.pane-topbar.preview-surface-topbar') === null, 'no duplicate 46px .pane-topbar rendered')
      const topbar = pane.querySelector<HTMLElement>('.preview-surface-toolbar.helmx-pane-toolbar[role="toolbar"]')
      assert.ok(topbar !== null, 'compact .preview-surface-toolbar rendered via <PaneToolbar>')
      const metaSlot = topbar.querySelector<HTMLElement>('.helmx-pane-toolbar-meta')
      assert.ok(metaSlot !== null, 'meta slot rendered')
      const titleEl = metaSlot.querySelector<HTMLElement>('.preview-surface-path')
      assert.ok(titleEl !== null && titleEl.getAttribute('title') === 'docs/guide.md')
      assert.ok(
        pane.querySelector('.preview-modal-body.preview-surface-body .preview-modal-loading') !== null,
        'loading state renders while fetch is pending',
      )

      pending.resolve(
        new Response(new Blob(['# Guide\n\nBody text\n'], { type: 'text/markdown' }), {
          status: 200,
          headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
        }),
      )
      await flush()

      assert.ok(pane.querySelector('.preview-modal-loading') === null)
      assert.ok(
        pane.querySelector('.artifact-markdown-preview') !== null,
        'Markdown rich view renders once loaded',
      )
      const startSlot = topbar.querySelector<HTMLElement>('.helmx-pane-toolbar-start')
      const actionsSlot = topbar.querySelector<HTMLElement>('.helmx-pane-toolbar-actions')
      assert.ok(startSlot !== null && actionsSlot !== null, 'start and actions slots rendered')
      assert.ok(
        startSlot.querySelector('.helmx-tabs-segmented.helmx-tabs-sm') !== null,
        'Markdown Rich/Source SegmentedControl renders in start slot at sm tier',
      )
      assert.ok(
        startSlot.querySelector('.conversation-outline-trigger') !== null,
        'MarkdownOutlinePopover renders in start slot for headed markdown',
      )
      assert.ok(
        actionsSlot.querySelector('button[aria-label="Refresh file"]') !== null,
        'manual refresh IconButton rendered in actions slot',
      )
      const copyBtn = actionsSlot.querySelector<HTMLButtonElement>('button[aria-label="Copy"]')
      assert.ok(
        copyBtn !== null && copyBtn.querySelector('.pane-action-label') !== null,
        'CopyButton rendered with responsiveLabel in actions slot',
      )
      const downloadBtn = actionsSlot.querySelector<HTMLButtonElement>('button[aria-label="Download"]')
      assert.ok(
        downloadBtn !== null && downloadBtn.querySelector('.pane-action-label') !== null,
        'Download Button rendered with .pane-action-label in actions slot',
      )

      failNext = true
      await mounted.rerender(
        e(
          HostStoreProviders,
          { value: store },
          e(WorkspaceFileSurface, { conversationId: 11, path: 'docs/missing.md' }),
        ),
      )
      await flush()

      const errCallout = pane.querySelector('.preview-surface-body .callout.callout-error')
      assert.ok(errCallout !== null, 'error callout renders when fetch fails')
      assert.match(errCallout.textContent ?? '', /File missing/)
    } finally {
      mounted.unmount()
      shim.restore()
      globalThis.fetch = origFetch
    }
  })

  test('WorkspaceFileSurface defaults #L startLine to source view with line badge and toggles cleanly to rich view', async () => {
    const origFetch = globalThis.fetch
    const shim = installObjectUrlShim()
    globalThis.fetch = (async () =>
      new Response(new Blob(['# Title\n\n## Section\n\nBody\n'], { type: 'text/markdown' }), {
        status: 200,
        headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
      })) as typeof fetch

    const store = makeTestStore({ conversations: [conv(12, '/repo')] })
    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(WorkspaceFileSurface, {
          conversationId: 12,
          path: 'CHANGELOG.md',
          startLine: 2,
          endLine: 3,
        }),
      ),
    )

    try {
      await flush()
      assert.ok(mounted.host.querySelector('.preview-modal-code') !== null, 'defaults to source view')
      assert.ok(mounted.host.querySelector('.artifact-markdown-preview') === null)
      const surfaceToolbar = mounted.host.querySelector<HTMLElement>('.preview-surface-toolbar.helmx-pane-toolbar[role="toolbar"]')
      assert.ok(surfaceToolbar !== null, 'PreviewSurfaceShell renders <PaneToolbar>')
      const surfaceStart = surfaceToolbar.querySelector<HTMLElement>('.helmx-pane-toolbar-start')
      const surfaceMeta = surfaceToolbar.querySelector<HTMLElement>('.helmx-pane-toolbar-meta')
      const surfaceActions = surfaceToolbar.querySelector<HTMLElement>('.helmx-pane-toolbar-actions')
      assert.ok(surfaceStart !== null && surfaceMeta !== null && surfaceActions !== null)
      assert.ok(surfaceStart.querySelector('.helmx-tabs-segmented') !== null, 'mode switch lives in start slot')
      assert.match(surfaceMeta.textContent ?? '', /L2-3/, 'headerBadges (L2-3) live in meta slot')
      assert.doesNotMatch(surfaceActions.textContent ?? '', /L2-3/, 'headerBadges must not live in actions slot')
      assert.ok(
        surfaceActions.querySelector('button[aria-label="Copy"] .pane-action-label') !== null,
        'CopyButton uses responsiveLabel in actions slot',
      )

      const line2 = mounted.host.querySelector<HTMLElement>('.code-line[data-line="2"]')
      const line3 = mounted.host.querySelector<HTMLElement>('.code-line[data-line="3"]')
      const line1 = mounted.host.querySelector<HTMLElement>('.code-line[data-line="1"]')
      assert.ok(line2 !== null && line2.getAttribute('data-highlighted') === 'true')
      assert.ok(line3 !== null && line3.getAttribute('data-highlighted') === 'true')
      assert.ok(line1 !== null && line1.getAttribute('data-highlighted') === null)

      const richTab = [...mounted.host.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((el) =>
        el.textContent?.includes('Rich text'),
      )
      assert.ok(richTab !== undefined, 'Rich text tab available')
      await act(async () => {
        richTab.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true }))
        richTab.click()
      })
      await flush()

      assert.ok(mounted.host.querySelector('.artifact-markdown-preview') !== null, 'switches to rich view')
      assert.ok(mounted.host.querySelector('.preview-modal-code') === null)
    } finally {
      mounted.unmount()
      shim.restore()
      globalThis.fetch = origFetch
    }
  })

  test('WorkspaceFileSurface pauses focus/settlement revalidation while active=false and revalidates when active flips false -> true', async () => {
    const origFetch = globalThis.fetch
    const shim = installObjectUrlShim()
    let fetchCount = 0
    let bodyText = '# Version 1\n\nInitial'
    globalThis.fetch = (async () => {
      fetchCount += 1
      return new Response(new Blob([bodyText], { type: 'text/markdown' }), {
        status: 200,
        headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
      })
    }) as typeof fetch

    const store = makeTestStore({
      conversations: [conv(14, '/repo', { status: 'working', completionSeq: 1 })],
    })
    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(WorkspaceFileSurface, {
          conversationId: 14,
          path: 'notes.md',
          active: false,
        }),
      ),
    )

    try {
      await flush()
      assert.equal(fetchCount, 1)
      const previewBefore = mounted.host.querySelector<HTMLElement>('.artifact-markdown-preview')
      assert.ok(previewBefore !== null)
      assert.match(previewBefore.textContent ?? '', /Version 1/)

      // While inactive, focus, visibilitychange, and turn settlement must not trigger revalidation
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
      assert.equal(fetchCount, 1, 'active=false suppresses background revalidation')

      // Flipping active false -> true triggers immediate revalidation in-place
      await mounted.rerender(
        e(
          HostStoreProviders,
          { value: store },
          e(WorkspaceFileSurface, {
            conversationId: 14,
            path: 'notes.md',
            active: true,
          }),
        ),
      )
      await flush()
      assert.equal(fetchCount, 2, 'active false -> true triggers revalidation')
      const previewAfter = mounted.host.querySelector<HTMLElement>('.artifact-markdown-preview')
      assert.ok(previewAfter === previewBefore, 'DOM node stays mounted across revalidation')
      assert.match(previewBefore.textContent ?? '', /Version 2/)
    } finally {
      mounted.unmount()
      shim.restore()
      globalThis.fetch = origFetch
    }
  })

  test('WorkspaceFileSurface revalidates on focus when active=true and notifies on manual refresh error', async () => {
    const origFetch = globalThis.fetch
    const shim = installObjectUrlShim()
    let fetchCount = 0
    let failNext = false
    let bodyText = '# Active Initial\n\nBody'
    globalThis.fetch = (async () => {
      fetchCount += 1
      if (failNext) {
        return new Response(
          JSON.stringify({ error: { code: 'io_error', message: 'Disk timeout' } }),
          { status: 500, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(new Blob([bodyText], { type: 'text/markdown' }), {
        status: 200,
        headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
      })
    }) as typeof fetch

    const store = makeTestStore({ conversations: [conv(16, '/repo')] })
    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(WorkspaceFileSurface, {
          conversationId: 16,
          path: 'active.md',
          active: true,
        }),
      ),
    )

    try {
      await flush()
      assert.equal(fetchCount, 1)
      assert.match(mounted.host.textContent ?? '', /Active Initial/)

      bodyText = '# Active Refocused\n\nFresh body'
      await act(async () => {
        window.dispatchEvent(new Event('focus'))
      })
      await flush()
      assert.equal(fetchCount, 2, 'active=true focus triggers revalidation')
      assert.match(mounted.host.textContent ?? '', /Active Refocused/)

      failNext = true
      const refreshBtn = mounted.host.querySelector<HTMLButtonElement>('button[aria-label="Refresh file"]')
      assert.ok(refreshBtn !== null)
      await act(async () => {
        refreshBtn.click()
      })
      await flush()
      assert.equal(store.getNotices().length, 1, 'manual refresh failure surfaces notification')
      assert.match(store.getNotices()[0]!.body ?? '', /Disk timeout/)
      assert.match(mounted.host.textContent ?? '', /Sync failed/, 'stale badge appears while keeping body visible')
    } finally {
      mounted.unmount()
      shim.restore()
      globalThis.fetch = origFetch
    }
  })

  test('WorkspaceFileSurface survives React 19 StrictMode double-mount with live blob URLs and revokes all on unmount', async () => {
    const origFetch = globalThis.fetch
    const shim = installObjectUrlShim()
    globalThis.fetch = (async () =>
      new Response(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      })) as typeof fetch

    const store = makeTestStore({ conversations: [conv(15, '/repo')] })
    const mounted = mount(
      e(
        StrictMode,
        null,
        e(
          HostStoreProviders,
          { value: store },
          e(WorkspaceFileSurface, { conversationId: 15, path: 'assets/chart.png' }),
        ),
      ),
    )

    try {
      await waitForCondition(() => mounted.host.querySelector('img.preview-modal-image') !== null)
      const img = mounted.host.querySelector<HTMLImageElement>('img.preview-modal-image')
      assert.ok(img !== null)
      const src = img.getAttribute('src') ?? ''
      assert.match(src, /^blob:surface-test-/)
      assert.ok(shim.active().includes(src), 'rendered image src must reference a live non-revoked blob URL')
      assert.equal(shim.active().length, 1, 'exactly one live blob URL under StrictMode')
    } finally {
      mounted.unmount()
      assert.equal(shim.active().length, 0, 'all blob URLs revoked on unmount')
      shim.restore()
      globalThis.fetch = origFetch
    }
  })

  test('ArtifactPreviewSurface loads blob + metadata, toggles Markdown Rich/Source, and cleans up StrictMode double-mount', async () => {
    const origFetch = globalThis.fetch
    const shim = installObjectUrlShim()
    const mdBytes = new TextEncoder().encode('# Report\n\n## Summary\n\nDetails')
    const pngBytes = new Uint8Array([137, 80, 78, 71])
    let loadMetaCalls = 0

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/artifacts/art-md/content')) {
        return new Response(new Blob([mdBytes], { type: 'text/markdown' }), { status: 200 })
      }
      if (url.includes('/api/artifacts/art-img/content')) {
        return new Response(new Blob([pngBytes], { type: 'image/png' }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    const store = makeTestStore({
      conversations: [conv(21, '/repo')],
      conversationArtifacts: {},
    })
    const origLoadArtifacts = store.actions.loadConversationArtifacts
    ;(store.actions as unknown as {
      loadConversationArtifacts: typeof origLoadArtifacts
    }).loadConversationArtifacts = async (convId) => {
      loadMetaCalls += 1
      store.setConversationArtifacts({
        [convId]: [
          artifactMeta('art-md', convId, 'report.md', 'text/markdown', mdBytes.byteLength),
          artifactMeta('art-img', convId, 'plot.png', 'image/png', pngBytes.byteLength),
        ],
      })
      return origLoadArtifacts(convId)
    }

    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(ArtifactPreviewSurface, { artifactId: 'art-md', conversationId: 21 }),
      ),
    )

    try {
      await flush()
      assert.equal(loadMetaCalls, 1, 'triggers on-demand loadConversationArtifacts when metadata is absent')
      const pane = mounted.host.querySelector<HTMLElement>(
        '.helmx-pane.preview-surface-pane[data-preview-surface="artifact"]',
      )
      assert.ok(pane !== null)
      assert.ok(
        pane.querySelector('.preview-surface-toolbar')?.getAttribute('aria-label') === 'report.md',
        'toolbar aria-label uses resolved artifact metadata name',
      )
      assert.ok(
        pane.querySelector('.preview-surface-path') === null,
        'artifact surface omits redundant path text rendered in tab label',
      )
      assert.ok(pane.querySelector('.artifact-markdown-preview') !== null, 'renders Markdown rich preview')
      assert.ok(pane.querySelector('button[aria-label="Copy"] .pane-action-label') !== null)
      assert.ok(pane.querySelector('button[aria-label="Download"] .pane-action-label') !== null)

      const sourceTab = [...pane.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((el) =>
        el.textContent?.includes('Source'),
      )
      assert.ok(sourceTab !== undefined)
      await act(async () => {
        sourceTab.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true }))
        sourceTab.click()
      })
      await flush()
      assert.ok(pane.querySelector('.preview-modal-code') !== null, 'toggles to Markdown source view')
      assert.ok(pane.querySelector('.artifact-markdown-preview') === null)
    } finally {
      mounted.unmount()
    }

    assert.equal(shim.active().length, 0, 'artifact blob URL revoked after unmount')

    // StrictMode double-mount check with image artifact
    const strictMount = mount(
      e(
        StrictMode,
        null,
        e(
          HostStoreProviders,
          { value: store },
          e(ArtifactPreviewSurface, { artifactId: 'art-img', conversationId: 21 }),
        ),
      ),
    )
    try {
      await waitForCondition(() => strictMount.host.querySelector('img.preview-modal-image') !== null)
      const img = strictMount.host.querySelector<HTMLImageElement>('img.preview-modal-image')
      assert.ok(img !== null)
      const src = img.getAttribute('src') ?? ''
      assert.match(src, /^blob:surface-test-/)
      assert.ok(shim.active().includes(src), 'StrictMode artifact image src stays live')
      assert.equal(shim.active().length, 1)
    } finally {
      strictMount.unmount()
      assert.equal(shim.active().length, 0, 'StrictMode artifact blob URLs revoked on unmount')
      shim.restore()
      globalThis.fetch = origFetch
    }
  })

  test('ArtifactPreviewSurface supports explicit retry when initial blob fetch fails', async () => {
    const origFetch = globalThis.fetch
    const shim = installObjectUrlShim()
    let attempt = 0
    globalThis.fetch = (async () => {
      attempt += 1
      if (attempt === 1) {
        return new Response(JSON.stringify({ error: { message: 'Temporary fetch failure' } }), {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(new Blob(['# Recovered Artifact\n\nLoaded on retry'], { type: 'text/markdown' }), {
        status: 200,
        headers: { 'Content-Type': 'text/markdown' },
      })
    }) as typeof fetch

    const store = makeTestStore({
      conversations: [conv(22, '/repo')],
      conversationArtifacts: {
        22: [artifactMeta('art-retry', 22, 'retry.md', 'text/markdown', 38)],
      },
    })
    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(ArtifactPreviewSurface, { artifactId: 'art-retry', conversationId: 22 }),
      ),
    )

    try {
      await flush()
      const errRow = mounted.host.querySelector<HTMLElement>('.preview-modal-error-row')
      assert.ok(errRow !== null, 'error row renders when artifact fetch fails')
      const retryBtn = errRow.querySelector<HTMLButtonElement>('button')
      assert.ok(retryBtn !== null, 'retry button renders in artifact surface error callout')
      await act(async () => {
        retryBtn.click()
      })
      await flush()
      assert.equal(attempt, 2)
      assert.ok(mounted.host.querySelector('.preview-modal-error-row') === null)
      assert.match(mounted.host.querySelector('.artifact-markdown-preview')?.textContent ?? '', /Recovered Artifact/)
    } finally {
      mounted.unmount()
      shim.restore()
      globalThis.fetch = origFetch
    }
  })
})

describe('PreviewShell modal vs surface contracts', () => {
  beforeEach(() => {
    ensureHappyDom()
  })

  afterEach(() => {
    resetHappyDom()
  })

  test('PREVIEW_TOOLBAR_SLOT delivers surface modal|surface and source metadata across workspace file and artifact containers', async () => {
    const origFetch = globalThis.fetch
    const shim = installObjectUrlShim()
    const received: PreviewToolbarSlotProps[] = []

    seedPluginClientModule('demo-preview-slot', 'slot.tsx', {
      ProbeAction: (props: PreviewToolbarSlotProps) => {
        received.push(props)
        return e(
          'button',
          {
            type: 'button',
            'data-slot-probe': `${props.source.kind}:${props.surface}`,
          },
          `${props.surface}:${props.name}`,
        )
      },
    })

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('/api/plugins/')) {
        return new Response('', { status: 200, headers: { 'x-helmx-client-hash': 'seeded' } })
      }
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
      if (url.includes('/api/artifacts/art-slot-s/content')) {
        return new Response(new Blob(['# Surface Artifact\n'], { type: 'text/markdown' }), {
          status: 200,
          headers: { 'Content-Type': 'text/markdown' },
        })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    const slotContribution = {
      pluginId: 'demo-preview-slot',
      surface: 'plugin.slot' as const,
      spec: {
        id: 'probe-action',
        target: PREVIEW_TOOLBAR_SLOT,
        client: { module: 'slot.tsx', export: 'ProbeAction' },
      },
    }
    const store = makeTestStore({
      conversations: [conv(31, '/repo', { nodeId: 'gpu-box' })],
      conversationArtifacts: {
        31: [artifactMeta('art-slot-s', 31, 'summary.md', 'text/markdown', 19)],
      },
      plugins: [
        {
          id: 'demo-preview-slot',
          name: 'Demo Preview Slot',
          version: '0.0.0',
          enabled: true,
          hooks: [],
          actions: [],
          tools: [],
          clientHashes: { 'slot.tsx': 'seeded' },
        },
      ],
      uiContributions: [slotContribution],
    })

    const modalMount = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(WorkspaceFilePreviewModal, {
          conversationId: 31,
          path: '/srv/docs/guide.md',
          onClose: () => {},
          inline: true,
        }),
      ),
    )
    try {
      await flush()
      const btn = modalMount.host.querySelector<HTMLButtonElement>(
        '[data-slot-probe="workspace-file:modal"]',
      )
      assert.ok(btn !== null, 'WorkspaceFilePreviewModal mounts PREVIEW_TOOLBAR_SLOT')
      const modalProps = received.findLast(
        (p) => p.source.kind === 'workspace-file' && p.surface === 'modal' && p.loaded,
      )
      assert.ok(modalProps !== undefined)
      assert.deepEqual(modalProps.source, {
        kind: 'workspace-file',
        conversationId: 31,
        path: '/srv/docs/guide.md',
        resolvedPath: '/srv/docs/guide.md',
        nodeId: 'gpu-box',
      })
      assert.equal(modalProps.name, 'guide.md')
      assert.equal(modalProps.markdown, true)
      assert.equal(modalProps.textExceeded, false)
    } finally {
      modalMount.unmount()
    }

    const fileSurfaceMount = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(WorkspaceFileSurface, { conversationId: 31, path: '/srv/docs/guide.md' }),
      ),
    )
    try {
      await flush()
      assert.ok(
        fileSurfaceMount.host.querySelector('[data-slot-probe="workspace-file:surface"]') !== null,
        'WorkspaceFileSurface mounts PREVIEW_TOOLBAR_SLOT with surface="surface"',
      )
      const surfaceProps = received.findLast(
        (p) => p.source.kind === 'workspace-file' && p.surface === 'surface' && p.loaded,
      )
      assert.ok(surfaceProps !== undefined)
      assert.deepEqual(surfaceProps.source, {
        kind: 'workspace-file',
        conversationId: 31,
        path: '/srv/docs/guide.md',
        resolvedPath: '/srv/docs/guide.md',
        nodeId: 'gpu-box',
      })
    } finally {
      fileSurfaceMount.unmount()
    }

    const artSurfaceMount = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(ArtifactPreviewSurface, { artifactId: 'art-slot-s', conversationId: 31 }),
      ),
    )
    try {
      await flush()
      assert.ok(
        artSurfaceMount.host.querySelector('[data-slot-probe="artifact:surface"]') !== null,
        'ArtifactPreviewSurface mounts PREVIEW_TOOLBAR_SLOT with surface="surface"',
      )
      const artProps = received.findLast(
        (p) => p.source.kind === 'artifact' && p.surface === 'surface' && p.loaded,
      )
      assert.ok(artProps !== undefined)
      assert.deepEqual(artProps.source, {
        kind: 'artifact',
        artifactId: 'art-slot-s',
        conversationId: 31,
      })
      assert.equal(artProps.name, 'summary.md')

      // Disabling plugin clears PREVIEW_TOOLBAR_SLOT cleanly in embedded surface
      await act(async () => {
        store.updateLive((prev) => ({ ...prev, uiContributions: [] }))
      })
      await flush()
      assert.ok(
        artSurfaceMount.host.querySelector('[data-slot-probe]') === null,
        'disabling plugin removes PREVIEW_TOOLBAR_SLOT from surface immediately',
      )
    } finally {
      artSurfaceMount.unmount()
      shim.restore()
      globalThis.fetch = origFetch
    }
  })

  test('preserves modal vs surface differences for non-Markdown artifacts and binary remote outside-cwd workspace files', async () => {
    const origFetch = globalThis.fetch
    const shim = installObjectUrlShim()
    const csvText = 'k,v\na,1\n'
    const pngBytes = new Uint8Array([137, 80, 78, 71])

    seedPluginClientModule('demo-diff-slot', 'slot.tsx', {
      SlotBtn: (props: PreviewToolbarSlotProps) =>
        e('button', { type: 'button', 'data-diff-slot': props.surface }, 'Slot'),
    })

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('/api/plugins/')) {
        return new Response('', { status: 200, headers: { 'x-helmx-client-hash': 'seeded' } })
      }
      if (url.includes('/api/artifacts/art-csv/content')) {
        return new Response(new Blob([csvText], { type: 'text/csv' }), { status: 200 })
      }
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
    }) as typeof fetch

    const store = makeTestStore({
      conversations: [conv(32, '/repo', { nodeId: 'mac-mini' })],
      conversationArtifacts: {
        32: [artifactMeta('art-csv', 32, 'metrics.csv', 'text/csv', csvText.length)],
      },
      plugins: [
        {
          id: 'demo-diff-slot',
          name: 'Demo Diff Slot',
          version: '0.0.0',
          enabled: true,
          hooks: [],
          actions: [],
          tools: [],
          clientHashes: { 'slot.tsx': 'seeded' },
        },
      ],
      uiContributions: [
        {
          pluginId: 'demo-diff-slot',
          surface: 'plugin.slot' as const,
          spec: {
            id: 'diff-slot',
            target: PREVIEW_TOOLBAR_SLOT,
            client: { module: 'slot.tsx', export: 'SlotBtn' },
          },
        },
      ],
    })

    // 1. Non-Markdown text artifact (CSV): modal omits secondary toolbar & copy; surface has toolbar + copy
    const csvModal = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(ArtifactPreviewModal, { artifactId: 'art-csv', conversationId: 32, onClose: () => {}, inline: true }),
      ),
    )
    try {
      await flush()
      assert.ok(
        csvModal.host.querySelector('.helmx-modal-toolbar') === null,
        'non-Markdown artifact modal omits secondary toolbar',
      )
      const headerTools = csvModal.host.querySelector<HTMLElement>('.helmx-modal-header-tools')
      assert.ok(headerTools !== null)
      assert.ok(
        headerTools.querySelector('button[aria-label="Copy"]') === null,
        'non-Markdown artifact modal chrome omits preview-level copy button',
      )
      assert.ok(headerTools.querySelector('[data-diff-slot="modal"]') !== null, 'slot renders in modal header tools')
      assert.ok(headerTools.querySelector('button[aria-label="Download"]') !== null, 'download renders in modal header tools')
    } finally {
      csvModal.unmount()
    }

    const csvSurface = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(ArtifactPreviewSurface, { artifactId: 'art-csv', conversationId: 32 }),
      ),
    )
    try {
      await flush()
      const toolbar = csvSurface.host.querySelector<HTMLElement>('.preview-surface-toolbar')
      assert.ok(toolbar !== null, 'embedded artifact surface renders compact toolbar')
      assert.ok(
        toolbar.querySelector('button[aria-label="Copy"]') !== null,
        'non-Markdown text artifact surface exposes CopyButton',
      )
      assert.ok(toolbar.querySelector('[data-diff-slot="surface"]') !== null)
      assert.ok(toolbar.querySelector('button[aria-label="Download"]') !== null)
    } finally {
      csvSurface.unmount()
    }

    // 2. Binary remote outside-cwd workspace file: modal puts badges in titleExtra & refresh/slot/download in headerActions
    const imgModal = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(WorkspaceFilePreviewModal, {
          conversationId: 32,
          path: '/var/img/chart.png',
          onClose: () => {},
          inline: true,
        }),
      ),
    )
    try {
      await waitForCondition(() => imgModal.host.querySelector('img.preview-modal-image') !== null)
      assert.ok(
        imgModal.host.querySelector('.helmx-modal-toolbar') === null,
        'binary workspace file modal omits secondary toolbar',
      )
      const titleRow = imgModal.host.querySelector<HTMLElement>('.helmx-modal-title-row')
      assert.ok(titleRow !== null)
      assert.match(titleRow.textContent ?? '', /Outside cwd/, 'Outside cwd badge placed in modal header')
      assert.match(titleRow.textContent ?? '', /mac-mini/, 'remote node badge placed in modal header')
      const headerTools = imgModal.host.querySelector<HTMLElement>('.helmx-modal-header-tools')
      assert.ok(headerTools !== null)
      assert.ok(headerTools.querySelector('button[aria-label="Refresh file"]') !== null)
      assert.ok(headerTools.querySelector('[data-diff-slot="modal"]') !== null)
      assert.ok(headerTools.querySelector('button[aria-label="Download"]') !== null)
      assert.ok(headerTools.querySelector('button[aria-label="Copy"]') === null)
    } finally {
      imgModal.unmount()
    }

    const imgSurface = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(WorkspaceFileSurface, { conversationId: 32, path: '/var/img/chart.png' }),
      ),
    )
    try {
      await waitForCondition(() => imgSurface.host.querySelector('img.preview-modal-image') !== null)
      const metaSlot = imgSurface.host.querySelector<HTMLElement>('.preview-surface-toolbar .helmx-pane-toolbar-meta')
      const actionsSlot = imgSurface.host.querySelector<HTMLElement>('.preview-surface-toolbar .helmx-pane-toolbar-actions')
      assert.ok(metaSlot !== null && actionsSlot !== null)
      assert.match(metaSlot.textContent ?? '', /Outside cwd/)
      assert.match(metaSlot.textContent ?? '', /mac-mini/)
      assert.ok(actionsSlot.querySelector('button[aria-label="Refresh file"]') !== null)
      assert.ok(actionsSlot.querySelector('[data-diff-slot="surface"]') !== null)
      assert.ok(actionsSlot.querySelector('button[aria-label="Download"]') !== null)
      assert.ok(actionsSlot.querySelector('button[aria-label="Copy"]') === null)
    } finally {
      imgSurface.unmount()
      shim.restore()
      globalThis.fetch = origFetch
    }
  })

  test('WorkspaceFilePreviewModal and WorkspaceFileSurface both recover from initial load error via Retry button', async () => {
    const origFetch = globalThis.fetch
    const shim = installObjectUrlShim()
    let failFirst = true
    globalThis.fetch = (async () => {
      if (failFirst) {
        failFirst = false
        return new Response(JSON.stringify({ error: { message: 'Node offline' } }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(new Blob(['# Recovered File\n\nReady'], { type: 'text/markdown' }), {
        status: 200,
        headers: { 'Content-Type': 'text/markdown' },
      })
    }) as typeof fetch

    const store = makeTestStore({ conversations: [conv(33, '/repo')] })

    const modalMount = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(WorkspaceFilePreviewModal, {
          conversationId: 33,
          path: 'README.md',
          onClose: () => {},
          inline: true,
        }),
      ),
    )
    try {
      await flush()
      const retryBtn = modalMount.host.querySelector<HTMLButtonElement>('.preview-modal-error-row button')
      assert.ok(retryBtn !== null, 'modal renders Retry button on initial load error')
      await act(async () => {
        retryBtn.click()
      })
      await flush()
      assert.ok(modalMount.host.querySelector('.preview-modal-error-row') === null)
      assert.match(modalMount.host.querySelector('.artifact-markdown-preview')?.textContent ?? '', /Recovered File/)
    } finally {
      modalMount.unmount()
    }

    failFirst = true
    const surfaceMount = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(WorkspaceFileSurface, { conversationId: 33, path: 'README.md' }),
      ),
    )
    try {
      await flush()
      const retryBtn = surfaceMount.host.querySelector<HTMLButtonElement>('.preview-modal-error-row button')
      assert.ok(retryBtn !== null, 'surface renders Retry button on initial load error')
      await act(async () => {
        retryBtn.click()
      })
      await flush()
      assert.ok(surfaceMount.host.querySelector('.preview-modal-error-row') === null)
      assert.match(surfaceMount.host.querySelector('.artifact-markdown-preview')?.textContent ?? '', /Recovered File/)
    } finally {
      surfaceMount.unmount()
      shim.restore()
      globalThis.fetch = origFetch
    }
  })

  test('modal preview restores focus to opener on Escape close and both containers expose focusable scroll regions', async () => {
    const origFetch = globalThis.fetch
    const shim = installObjectUrlShim()
    globalThis.fetch = (async () =>
      new Response(new Blob(['# Focus Check\n\nBody'], { type: 'text/markdown' }), {
        status: 200,
        headers: { 'Content-Type': 'text/markdown' },
      })) as typeof fetch

    const store = makeTestStore({ conversations: [conv(34, '/repo')] })

    function ModalFocusHarness(): React.ReactNode {
      const [open, setOpen] = React.useState(false)
      return e(
        HostStoreProviders,
        { value: store },
        e(
          'button',
          {
            type: 'button',
            'data-open-preview': 'true',
            onClick: () => setOpen(true),
          },
          'Open preview',
        ),
        open
          ? e(WorkspaceFilePreviewModal, {
              conversationId: 34,
              path: 'docs/focus.md',
              onClose: () => setOpen(false),
              inline: true,
            })
          : null,
      )
    }

    const modalMount = mount(e(ModalFocusHarness))
    try {
      const opener = modalMount.host.querySelector<HTMLButtonElement>('[data-open-preview="true"]')!
      opener.focus()
      assert.ok(document.activeElement === opener, 'opener focused before opening modal')

      await act(async () => {
        opener.click()
      })
      await flush()

      const dialog = modalMount.host.querySelector<HTMLElement>('[role="dialog"]')
      const bodyRegion = modalMount.host.querySelector<HTMLElement>('.preview-modal-body[role="region"]')
      assert.ok(dialog !== null && bodyRegion !== null)
      assert.equal(bodyRegion.getAttribute('tabindex'), '0')
      assert.ok(
        dialog.contains(document.activeElement),
        'focus moves inside modal dialog when opened',
      )

      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      await flush()

      assert.ok(modalMount.host.querySelector('[role="dialog"]') === null, 'Escape dismisses modal')
      assert.ok(document.activeElement === opener, 'Escape close restores focus back to opener trigger')
    } finally {
      modalMount.unmount()
    }

    const surfaceMount = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(WorkspaceFileSurface, { conversationId: 34, path: 'docs/focus.md' }),
      ),
    )
    try {
      await flush()
      const surfaceRegion = surfaceMount.host.querySelector<HTMLElement>(
        '.preview-modal-body.preview-surface-body[role="region"]',
      )
      assert.ok(surfaceRegion !== null, 'surface exposes focusable scroll region')
      assert.equal(surfaceRegion.getAttribute('tabindex'), '0')
      surfaceRegion.focus()
      assert.ok(document.activeElement === surfaceRegion, 'surface scroll region can take keyboard focus')
    } finally {
      surfaceMount.unmount()
      shim.restore()
      globalThis.fetch = origFetch
    }
  })
})
