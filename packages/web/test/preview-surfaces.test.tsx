import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test, afterEach, beforeEach, describe } from 'vitest'
import * as React from 'react'
import { StrictMode, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ArtifactMetadata, ConversationSummary } from '@helmx/protocol'
import { ensureHappyDom, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'

ensureHappyDom()

const { WorkspaceFileSurface } = await import('../src/conversation/WorkspaceFileSurface.js')
const { ArtifactPreviewSurface } = await import('../src/conversation/ArtifactPreviewSurface.js')
const { makeTestStore } = await import('./helpers/store.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')

const e = React.createElement

function conv(
  id: number,
  cwd: string,
  extra: Partial<Pick<ConversationSummary, 'status' | 'completionSeq'>> = {},
): ConversationSummary {
  return {
    id,
    title: `Conv ${id}`,
    profileId: 'assistant',
    nodeId: 'local',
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
