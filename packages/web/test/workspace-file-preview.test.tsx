import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test, describe } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ConversationSummary } from '@helmx/protocol'
import {
  ModalMinimizedBar,
  ModalWindowProvider,
  ModalWindowRegistry,
} from '@helmx/ui'
import type { ActiveModal } from '../src/lib/types.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { setStoredToken } from '../src/lib/api.js'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as Record<string, unknown>).React = React

const { MarkdownView } = await import('../src/conversation/MarkdownView.js')
const { WorkspaceFilePreviewModal } = await import('../src/conversation/WorkspaceFilePreviewModal.js')
const { AssistantTurnView } = await import('../src/conversation/AssistantTurn.js')
const { ToolExpandedBody } = await import('../src/conversation/ToolExpandedBody.js')
const { clearWorkspaceFilePrefetch } = await import('../src/conversation/preview-modal/workspace-file-prefetch.js')
const {
  extractBashCommandFileRefs,
  parseInlineCodeFileRef,
  parseWorkspaceFileRef,
} = await import('../src/conversation/workspace-file-url.js')
const { extractTurnTouchedFiles } = await import('../src/conversation/turn-touched-files.js')
const { makeTestStore } = await import('./helpers/store.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')

function installFilePreviewFetchStub(
  handler?: (url: string, headers: Headers) => Response | Promise<Response>,
): { calls: Array<{ url: string; scope: string | null }>; restore: () => void } {
  clearWorkspaceFilePrefetch()
  const origFetch = globalThis.fetch
  const calls: Array<{ url: string; scope: string | null }> = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const headers = new Headers(init?.headers)
    calls.push({ url, scope: headers.get('x-helmx-file-scope') })
    if (handler !== undefined) return await handler(url, headers)
    return new Response(new Blob(['ok\n'], { type: 'text/plain; charset=utf-8' }), { status: 200 })
  }) as typeof fetch
  return {
    calls,
    restore: () => {
      globalThis.fetch = origFetch
      clearWorkspaceFilePrefetch()
    },
  }
}

const e = React.createElement

function conv(
  id: number,
  cwd: string,
  extra: Partial<Pick<ConversationSummary, 'nodeId' | 'parentConversationId' | 'status' | 'updatedAt' | 'completionSeq'>> = {},
): ConversationSummary {
  return {
    id,
    title: `Conv ${id}`,
    profileId: 'assistant',
    nodeId: extra.nodeId ?? 'local',
    cwd,
    ...(extra.parentConversationId !== undefined ? { parentConversationId: extra.parentConversationId } : {}),
    tags: [],
    status: extra.status ?? 'idle',
    completionSeq: extra.completionSeq ?? 0,
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: extra.updatedAt ?? '2026-01-01T00:00:00Z',
  } as unknown as ConversationSummary
}

async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
    })
  }
}

function resetBody(): void {
  for (const node of [...document.body.children]) {
    if (node.tagName === 'SCRIPT' || node.tagName === 'STYLE') continue
    node.remove()
  }
}

function installObjectUrlShim(): { active: () => string[]; created: () => string[]; restore: () => void } {
  const origCreate = URL.createObjectURL
  const origRevoke = URL.revokeObjectURL
  const created: string[] = []
  const live = new Set<string>()
  let seq = 0
  URL.createObjectURL = (() => {
    seq += 1
    const url = `blob:ws-test-${seq}`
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

function mount(element: React.ReactElement): { host: HTMLElement; root: Root; unmount: () => void } {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  act(() => {
    root.render(element)
  })
  return {
    host,
    root,
    unmount: () => {
      act(() => {
        root.unmount()
      })
      host.remove()
    },
  }
}

/** 记录真实 setActiveModal 与桌面预览动作调用序列（委托真实动作）。 */
function spyActiveModal(store: HelmxExternalStore, opened: ActiveModal[]): void {
  const real = store.actions.setActiveModal
  ;(store.actions as unknown as { setActiveModal: (modal: ActiveModal) => void }).setActiveModal = (modal) => {
    opened.push(modal)
    real(modal)
  }
  const realOpenFilePreview = store.actions.openFilePreview
  ;(store.actions as unknown as { openFilePreview: typeof realOpenFilePreview }).openFilePreview = (opts) => {
    if (typeof window !== 'undefined' && window.innerWidth >= 1024) {
      opened.push({
        kind: 'workspace-file',
        conversationId: opts.conversationId,
        path: opts.path,
        ...(opts.startLine !== undefined ? { startLine: opts.startLine } : {}),
        ...(opts.endLine !== undefined ? { endLine: opts.endLine } : {}),
      })
    }
    realOpenFilePreview(opts)
  }
}

describe('MarkdownView workspace file links and inline images', () => {
  test('clicking a relative workspace link opens workspace-file modal with line range', async () => {
    const fetchStub = installFilePreviewFetchStub()
    const opened: ActiveModal[] = []
    const store = makeTestStore({
      conversations: [conv(12, '/repo')],
    })
    spyActiveModal(store, opened)

    resetBody()
    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(MarkdownView, {
          text: 'See [App](src/App.tsx#L10-L25) and [External](github.com/foo/bar)',
          conversationId: 12,
        }),
      ),
    )

    try {
      const chip = mounted.host.querySelector<HTMLButtonElement>('button.attachment-chip')
      assert.ok(chip !== null, 'relative link renders as attachment-chip button')
      assert.match(chip.textContent ?? '', /App/)

      // Bare web host remains a normal <a>
      const external = mounted.host.querySelector<HTMLAnchorElement>('a')
      assert.ok(external !== null, 'bare domain stays an <a> tag')
      assert.match(external.textContent ?? '', /External/)

      await act(async () => {
        chip.click()
        await flush()
      })
      assert.equal(fetchStub.calls.length, 1)
      assert.equal(fetchStub.calls[0]!.scope, 'node')
      assert.deepEqual(opened, [
        {
          kind: 'workspace-file',
          conversationId: 12,
          path: 'src/App.tsx',
          startLine: 10,
          endLine: 25,
        },
      ])
    } finally {
      mounted.unmount()
      fetchStub.restore()
      resetBody()
    }
  })

  test('clicking bare absolute links inside and outside conversationCwd opens node-scoped preview without raw <a>', async () => {
    const fetchStub = installFilePreviewFetchStub()
    const opened: ActiveModal[] = []
    const store = makeTestStore({
      conversations: [conv(15, '/root/code/helm')],
    })
    spyActiveModal(store, opened)

    resetBody()
    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(MarkdownView, {
          text: [
            '在 [SKILL.md](/root/code/helm/packages/plugins/src/profile/skill/SKILL.md#L12) 查看索引，',
            '外置路径 [Etc](/etc/passwd) 与 [WinOutside](C:/secret.txt)。',
          ].join(''),
          conversationId: 15,
        }),
      ),
    )

    try {
      const chips = [...mounted.host.querySelectorAll<HTMLButtonElement>('button.attachment-chip')]
      assert.equal(chips.length, 3, 'both cwd-contained and outside-cwd absolute links render as preview chips')
      assert.ok(mounted.host.querySelector('a') === null, 'no raw <a> emitted for local node file links')

      for (const chip of chips) {
        await act(async () => {
          chip.click()
          await flush()
        })
      }
      assert.deepEqual(opened, [
        {
          kind: 'workspace-file',
          conversationId: 15,
          path: 'packages/plugins/src/profile/skill/SKILL.md',
          startLine: 12,
        },
        {
          kind: 'workspace-file',
          conversationId: 15,
          path: '/etc/passwd',
        },
        {
          kind: 'workspace-file',
          conversationId: 15,
          path: 'C:\\secret.txt',
        },
      ])
    } finally {
      mounted.unmount()
      fetchStub.restore()
      resetBody()
    }
  })

  test('non-streaming relative image fetches with auth header and renders thumbnail; outside file:// image never auto-fetches while link previews on click', async () => {
    const requests: Array<{ url: string; auth: string | null; scope: string | null }> = []
    const origFetch = globalThis.fetch
    const shim = installObjectUrlShim()
    setStoredToken('secret-token-42')
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      requests.push({ url, auth: headers.get('Authorization'), scope: headers.get('x-helmx-file-scope') })
      return new Response(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), { status: 200 })
    }) as typeof fetch

    const opened: ActiveModal[] = []
    const store = makeTestStore({
      conversations: [conv(9, '/repo')],
    })
    spyActiveModal(store, opened)

    resetBody()
    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(MarkdownView, {
          text: [
            '![Diagram](docs/arch.png)',
            '',
            '[Outside](file:///etc/passwd)',
            '',
            '![OutsideImg](file:///etc/secret.png)',
          ].join('\n'),
          conversationId: 9,
          streaming: false,
        }),
      ),
    )

    try {
      await flush()
      assert.equal(requests.length, 1, 'only workspace-relative image triggers auto fetch (never outside file:// image)')
      assert.equal(requests[0]!.url, '/api/conversations/9/files/content?path=docs%2Farch.png&inline=1')
      assert.equal(requests[0]!.auth, 'Bearer secret-token-42')
      assert.equal(requests[0]!.scope, null, 'auto-loaded workspace image uses strict workspace scope without node header')

      const thumb = mounted.host.querySelector<HTMLButtonElement>('button.attachment-image-thumb')
      assert.ok(thumb !== null, 'image thumbnail renders after blob load')
      const thumbImg = thumb.querySelector('img')
      assert.ok(thumbImg !== null)
      assert.match(thumbImg.getAttribute('src') ?? '', /^blob:ws-test-/)

      const outsideChip = mounted.host.querySelector<HTMLButtonElement>('button.attachment-chip')
      assert.ok(outsideChip !== null, 'outside file:// link renders as click-to-preview button')
      assert.equal(outsideChip.textContent, 'Outside')
      assert.ok(mounted.host.querySelector('a[href^="file:"]') === null, 'must never emit <a href="file:...">')
      assert.ok(mounted.host.querySelector('img[src^="file:"]') === null, 'must never emit <img src="file:...">')

      await act(async () => {
        thumb.click()
      })
      assert.deepEqual(opened, [{ kind: 'workspace-file', conversationId: 9, path: 'docs/arch.png' }])
    } finally {
      mounted.unmount()
      assert.equal(shim.active().length, 0, 'ObjectURL revoked on unmount')
      shim.restore()
      globalThis.fetch = origFetch
      setStoredToken(null)
      resetBody()
    }
  })

  test('streaming tail block defers workspace image fetch until block settles or streaming ends', async () => {
    const requests: string[] = []
    const origFetch = globalThis.fetch
    const shim = installObjectUrlShim()
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      requests.push(String(input))
      return new Response(new Blob([new Uint8Array([1, 2])], { type: 'image/png' }), { status: 200 })
    }) as typeof fetch

    const store = makeTestStore({
      conversations: [conv(5, '/repo')],
    })

    resetBody()
    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(MarkdownView, {
          text: '![Prefix](prefix.png)\n\n![Tail](tail.png)',
          conversationId: 5,
          streaming: true,
        }),
      ),
    )

    try {
      await flush()
      assert.deepEqual(
        requests,
        ['/api/conversations/5/files/content?path=prefix.png&inline=1'],
        'prefix block fetches immediately while trailing streaming block defers fetch',
      )

      // Streaming completes -> trailing block now fetches
      await act(async () => {
        mounted.root.render(
          e(
            HostStoreProviders,
            { value: store },
            e(MarkdownView, {
              text: '![Prefix](prefix.png)\n\n![Tail](tail.png)',
              conversationId: 5,
              streaming: false,
            }),
          ),
        )
      })
      await flush()
      assert.equal(requests.length, 2)
      assert.equal(requests[1], '/api/conversations/5/files/content?path=tail.png&inline=1')
    } finally {
      mounted.unmount()
      shim.restore()
      globalThis.fetch = origFetch
      resetBody()
    }
  })

  test('resolves same-tree worktree absolute paths to sibling workspace while outside paths fall back to viewer node scope', async () => {
    const fetchStub = installFilePreviewFetchStub()
    const opened: ActiveModal[] = []
    const store = makeTestStore({
      conversations: [
        conv(1, '/root/code/helm'),
        conv(2, '/root/code/.helmx-worktrees/helm-bbcc88d1', { parentConversationId: 1 }),
        conv(3, '/root/code/helm', { parentConversationId: 1 }),
        conv(99, '/root/code/.helmx-worktrees/helm-other'),
      ],
    })
    spyActiveModal(store, opened)

    const md = [
      '- [conversations.ts:137](/root/code/.helmx-worktrees/helm-bbcc88d1/packages/cli/src/commands/conversations.ts:137)',
      '- [other.ts:12](/root/code/.helmx-worktrees/helm-other/src/other.ts:12)',
    ].join('\n')

    resetBody()
    const fromParent = mount(
      e(HostStoreProviders, { value: store }, e(MarkdownView, { text: md, conversationId: 1 })),
    )
    try {
      const chips = [...fromParent.host.querySelectorAll<HTMLButtonElement>('button.attachment-chip')]
      assert.equal(chips.length, 2, 'both same-tree worktree and node-scoped absolute path render as chips')
      assert.match(chips[0]!.textContent ?? '', /conversations\.ts:137/)

      await act(async () => {
        chips[0]!.click()
        await flush()
      })
      await act(async () => {
        chips[1]!.click()
        await flush()
      })
      assert.deepEqual(opened, [
        {
          kind: 'workspace-file',
          conversationId: 2,
          path: 'packages/cli/src/commands/conversations.ts',
          startLine: 137,
        },
        {
          kind: 'workspace-file',
          conversationId: 1,
          path: '/root/code/.helmx-worktrees/helm-other/src/other.ts',
          startLine: 12,
        },
      ])
    } finally {
      fromParent.unmount()
      resetBody()
    }

    opened.length = 0
    const fromReviewer = mount(
      e(HostStoreProviders, { value: store }, e(MarkdownView, { text: md, conversationId: 3 })),
    )
    try {
      const chips = [...fromReviewer.host.querySelectorAll<HTMLButtonElement>('button.attachment-chip')]
      assert.equal(chips.length, 2)
      await act(async () => {
        chips[0]!.click()
        await flush()
      })
      assert.deepEqual(opened, [
        {
          kind: 'workspace-file',
          conversationId: 2,
          path: 'packages/cli/src/commands/conversations.ts',
          startLine: 137,
        },
      ])
    } finally {
      fromReviewer.unmount()
      fetchStub.restore()
      resetBody()
    }
  })

  test('supports className merging on single .msg-ai-body root and onLinkClick for hash links without target=_blank', async () => {
    const store = makeTestStore({
      conversations: [conv(1, '/root/code/helm')],
    })
    const clicked: Array<{ href: string; defaultPrevented: boolean }> = []

    resetBody()
    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(MarkdownView, {
          text: 'See [#7](#swarm-post-7) and [Docs](https://example.com)',
          conversationId: 1,
          className: 'sw-panel-post-text',
          onLinkClick: (href, ev) => {
            if (href === '#swarm-post-7') ev.preventDefault()
            clicked.push({ href, defaultPrevented: ev.defaultPrevented })
          },
        }),
      ),
    )

    try {
      const roots = [...mounted.host.querySelectorAll('.msg-ai-body')]
      assert.equal(roots.length, 1, 'single .msg-ai-body root with zero nested wrappers')
      assert.ok(roots[0]!.classList.contains('sw-panel-post-text'), 'className merged onto .msg-ai-body root')

      const hashAnchor = mounted.host.querySelector<HTMLAnchorElement>('a[href="#swarm-post-7"]')
      assert.ok(hashAnchor !== null)
      assert.equal(hashAnchor.getAttribute('target'), null, 'hash-only anchor omits target=_blank')
      assert.equal(hashAnchor.getAttribute('rel'), null, 'hash-only anchor omits rel')

      const extAnchor = mounted.host.querySelector<HTMLAnchorElement>('a[href="https://example.com"]')
      assert.ok(extAnchor !== null)
      assert.equal(extAnchor.getAttribute('target'), '_blank')

      await act(async () => {
        hashAnchor.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
      })
      assert.deepEqual(clicked, [{ href: '#swarm-post-7', defaultPrevented: true }])
    } finally {
      mounted.unmount()
      resetBody()
    }
  })

  test('isolates MarkdownView from status/updatedAt churn while refreshing on workspace topology changes', async () => {
    const fetchStub = installFilePreviewFetchStub()
    const opened: ActiveModal[] = []
    const store = makeTestStore({
      conversations: [
        conv(1, '/root/code/helm'),
        conv(2, '/root/code/.helmx-worktrees/helm-bbcc88d1', { parentConversationId: 1 }),
      ],
    })
    spyActiveModal(store, opened)

    let renderCount = 0
    const text = 'New child link [foo.ts:9](/root/code/.helmx-worktrees/helm-new4/src/foo.ts:9)'

    resetBody()
    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(
          React.Profiler,
          {
            id: 'md-isolation',
            onRender: () => {
              renderCount += 1
            },
          },
          e(MarkdownView, { text, conversationId: 1 }),
        ),
      ),
    )

    try {
      assert.equal(renderCount, 1)
      assert.equal(mounted.host.querySelectorAll('button.attachment-chip').length, 1)

      // High-frequency status / updatedAt updates on child #2 must NOT re-render MarkdownView for #1.
      await act(async () => {
        store.updateLive((prev) => ({
          ...prev,
          conversations: prev.conversations.map((c) =>
            c.id === 2 ? ({ ...c, status: 'working', updatedAt: 999_999 } as unknown as ConversationSummary) : c,
          ),
        }))
      })
      assert.equal(renderCount, 1, 'status/updatedAt update does not trigger MarkdownView re-render')

      // Adding child #4 with a new worktree cwd DOES update workspaceTopology and re-attributes the preview chip to #4.
      await act(async () => {
        store.updateLive((prev) => ({
          ...prev,
          conversations: [
            ...prev.conversations,
            conv(4, '/root/code/.helmx-worktrees/helm-new4', { parentConversationId: 1 }),
          ],
        }))
      })
      assert.equal(renderCount, 2, 'topology addition triggers MarkdownView re-render')

      const chip = mounted.host.querySelector<HTMLButtonElement>('button.attachment-chip')
      assert.ok(chip !== null, 'new child worktree link becomes clickable attachment-chip')
      await act(async () => {
        chip.click()
        await flush()
      })
      assert.deepEqual(opened, [
        { kind: 'workspace-file', conversationId: 4, path: 'src/foo.ts', startLine: 9 },
      ])
    } finally {
      mounted.unmount()
      fetchStub.restore()
      resetBody()
    }
  })

  test('renders colon line ranges, file:// URLs, and Windows backslash links as clickable node chips', async () => {
    const fetchStub = installFilePreviewFetchStub()
    const opened: ActiveModal[] = []
    const store = makeTestStore({
      conversations: [conv(21, '/repo'), conv(22, 'C:\\repo')],
    })
    spyActiveModal(store, opened)

    resetBody()
    const posixMount = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(MarkdownView, {
          text: '[CHANGELOG.md](CHANGELOG.md:3) · [v0.6.0](CHANGELOG.md:3-74) · [FileUrl](file:///repo/CHANGELOG.md:3)',
          conversationId: 21,
        }),
      ),
    )
    try {
      const chips = [...posixMount.host.querySelectorAll<HTMLButtonElement>('button.attachment-chip')]
      assert.equal(chips.length, 3)
      assert.ok(posixMount.host.querySelector('a') === null, 'all resolved links render as chips without <a>')
      for (const chip of chips) {
        await act(async () => {
          chip.click()
          await flush()
        })
      }
      assert.deepEqual(opened, [
        { kind: 'workspace-file', conversationId: 21, path: 'CHANGELOG.md', startLine: 3 },
        { kind: 'workspace-file', conversationId: 21, path: 'CHANGELOG.md', startLine: 3, endLine: 74 },
        { kind: 'workspace-file', conversationId: 21, path: 'CHANGELOG.md', startLine: 3 },
      ])
    } finally {
      posixMount.unmount()
      resetBody()
    }

    opened.length = 0
    const winMount = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(MarkdownView, {
          text: String.raw`[WinBackslash](C:\repo\src\app.ts:7) · [WinOutside](C:\secret.txt)`,
          conversationId: 22,
        }),
      ),
    )
    try {
      const chips = [...winMount.host.querySelectorAll<HTMLButtonElement>('button.attachment-chip')]
      assert.equal(chips.length, 2)
      assert.match(chips[0]!.textContent ?? '', /WinBackslash/)
      assert.match(chips[1]!.textContent ?? '', /WinOutside/)
      assert.ok(winMount.host.querySelector('a') === null, 'no <a> rendered for Windows local paths')

      for (const chip of chips) {
        await act(async () => {
          chip.click()
          await flush()
        })
      }
      assert.deepEqual(opened, [
        { kind: 'workspace-file', conversationId: 22, path: 'src/app.ts', startLine: 7 },
        { kind: 'workspace-file', conversationId: 22, path: 'C:\\secret.txt' },
      ])
    } finally {
      winMount.unmount()
      fetchStub.restore()
      resetBody()
    }
  })

  test('degrades unresolved colon links, bare port hosts, unsafe schemes, and unsafe images to inert spans/chips with zero <a> or <img>', () => {
    const store = makeTestStore({
      conversations: [conv(23, '/repo')],
    })

    resetBody()
    const noConvMount = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(MarkdownView, {
          text: 'See [CHANGELOG.md](CHANGELOG.md:3)',
        }),
      ),
    )
    try {
      assert.ok(noConvMount.host.querySelector('a') === null, 'missing conversationId must not emit <a> for CHANGELOG.md:3')
      assert.ok(noConvMount.host.querySelector('button.attachment-chip') === null)
      const fallbackSpan = [...noConvMount.host.querySelectorAll('span')].find(
        (el) => el.textContent === 'CHANGELOG.md',
      )
      assert.ok(fallbackSpan !== undefined, 'degrades to ordinary <span>')
    } finally {
      noConvMount.unmount()
      resetBody()
    }

    const withConvMount = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(MarkdownView, {
          text: '[Port](EXAMPLE.ORG:8443) · [Js](javascript:alert(1)) · [Custom](custom:foo) · ![Bad](javascript:alert(1))',
          conversationId: 23,
        }),
      ),
    )
    try {
      assert.ok(withConvMount.host.querySelector('a') === null, 'zero <a> elements rendered')
      assert.ok(withConvMount.host.querySelector('img') === null, 'zero <img> elements rendered')
      for (const label of ['Port', 'Js', 'Custom']) {
        const span = [...withConvMount.host.querySelectorAll('span')].find(
          (el) => el.className === '' && el.textContent === label,
        )
        assert.ok(span !== undefined, `${label} renders as ordinary <span>`)
      }
      const badChip = withConvMount.host.querySelector('span.attachment-chip')
      assert.ok(badChip !== null, 'dangerous image renders as inert .attachment-chip')
      assert.match(badChip.textContent ?? '', /Bad/)
    } finally {
      withConvMount.unmount()
      resetBody()
    }
  })
})

describe('WorkspaceFilePreviewModal', () => {
  test('renders Markdown with workspaceBaseDir so nested relative links resolve recursively', async () => {
    const opened: ActiveModal[] = []
    const origFetch = globalThis.fetch
    const shim = installObjectUrlShim()
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('path=docs%2Fguide.md')) {
        return new Response(
          new Blob(['# Guide\n\nSee [API](./api.md#L3) and [Root](../README.md)'], { type: 'text/markdown' }),
          { status: 200 },
        )
      }
      if (url.includes('path=docs%2Fapi.md') || url.includes('path=README.md')) {
        return new Response(new Blob(['# Target\n'], { type: 'text/markdown' }), { status: 200 })
      }
      return new Response('not found', { status: 404 })
    }) as typeof fetch

    const store = makeTestStore({
      conversations: [conv(3, '/repo')],
    })
    spyActiveModal(store, opened)

    resetBody()
    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(WorkspaceFilePreviewModal, {
          conversationId: 3,
          path: 'docs/guide.md',
          onClose: () => {},
          inline: true,
        }),
      ),
    )

    try {
      await flush()
      assert.ok(
        document.querySelector('.helmx-tabs-segmented.helmx-tabs-sm') !== null,
        'Markdown preview mode switcher uses sm SegmentedControl',
      )
      const chips = [...document.querySelectorAll<HTMLButtonElement>('button.attachment-chip')]
      const apiChip = chips.find((c) => (c.textContent ?? '').includes('API'))
      const rootChip = chips.find((c) => (c.textContent ?? '').includes('Root'))
      assert.ok(apiChip !== undefined, 'nested ./api.md chip rendered')
      assert.ok(rootChip !== undefined, 'nested ../README.md chip rendered')

      await act(async () => {
        apiChip.click()
        await flush()
      })
      await act(async () => {
        rootChip.click()
        await flush()
      })
      assert.deepEqual(opened, [
        { kind: 'workspace-file', conversationId: 3, path: 'docs/api.md', startLine: 3 },
        { kind: 'workspace-file', conversationId: 3, path: 'README.md' },
      ])
    } finally {
      mounted.unmount()
      assert.equal(shim.active().length, 0)
      shim.restore()
      globalThis.fetch = origFetch
      resetBody()
    }
  })

  test('renders code file with octet-stream mime fallback and highlights target line range', async () => {
    const origFetch = globalThis.fetch
    const shim = installObjectUrlShim()
    globalThis.fetch = (async () =>
      new Response(
        new Blob(['line 1\nline 2\nline 3\nline 4\n'], { type: 'application/octet-stream' }),
        { status: 200 },
      )) as typeof fetch

    const store = makeTestStore({ conversations: [conv(8, '/repo')] })
    resetBody()
    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(WorkspaceFilePreviewModal, {
          conversationId: 8,
          path: 'src/index.ts',
          startLine: 2,
          endLine: 3,
          onClose: () => {},
          inline: true,
        }),
      ),
    )

    try {
      await flush()
      const rows = [...document.querySelectorAll<HTMLElement>('.code-line')]
      assert.equal(rows.length, 4)
      assert.equal(rows[0]!.dataset.highlighted, undefined)
      assert.equal(rows[1]!.dataset.highlighted, 'true')
      assert.equal(rows[2]!.dataset.highlighted, 'true')
      assert.equal(rows[3]!.dataset.highlighted, undefined)
      assert.match(document.body.textContent ?? '', /L2-3/)
    } finally {
      mounted.unmount()
      shim.restore()
      globalThis.fetch = origFetch
      resetBody()
    }
  })

  test('renders explicit error callout when file fetch fails', async () => {
    const origFetch = globalThis.fetch
    const shim = installObjectUrlShim()
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: { code: 'not_found', message: 'File missing' } }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch

    const store = makeTestStore({ conversations: [conv(8, '/repo')] })
    resetBody()
    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(WorkspaceFilePreviewModal, {
          conversationId: 8,
          path: 'missing.txt',
          onClose: () => {},
          inline: true,
        }),
      ),
    )

    try {
      await flush()
      const errCallout = document.querySelector('.callout-error')
      assert.ok(errCallout !== null, 'error callout rendered')
      assert.match(errCallout.textContent ?? '', /File missing/)
    } finally {
      mounted.unmount()
      shim.restore()
      globalThis.fetch = origFetch
      resetBody()
    }
  })

  test('Escape closes a nested outline popover first without closing PreviewModalShell', async () => {
    const origFetch = globalThis.fetch
    const shim = installObjectUrlShim()
    globalThis.fetch = (async () =>
      new Response('# Title\n\n## Section A\n\nBody text\n', {
        status: 200,
        headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
      })) as typeof fetch

    let closeCalls = 0
    const store = makeTestStore({ conversations: [conv(8, '/repo')] })
    resetBody()
    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(WorkspaceFilePreviewModal, {
          conversationId: 8,
          path: 'docs/guide.md',
          onClose: () => { closeCalls += 1 },
          inline: true,
        }),
      ),
    )

    try {
      await flush()
      const outlineBtn = document.querySelector<HTMLButtonElement>('button[aria-label*="Markdown outline"]')
      assert.ok(outlineBtn !== null, 'markdown outline trigger rendered')
      await act(async () => {
        outlineBtn!.click()
      })
      await flush()
      assert.ok(document.querySelector('.conversation-outline-popover') !== null, 'outline popover opened')

      // First Escape closes only the outline popover; PreviewModalShell stays open
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      await flush()
      assert.equal(closeCalls, 0, 'first Escape must not dismiss PreviewModalShell while nested popover is open')

      // Second Escape closes PreviewModalShell itself
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      })
      await flush()
      assert.equal(closeCalls, 1, 'second Escape closes PreviewModalShell')
    } finally {
      mounted.unmount()
      shim.restore()
      globalThis.fetch = origFetch
      resetBody()
    }
  })

  test('defaults CHANGELOG.md with startLine=3 to source mode with L3 badge and line 3 highlight, then switches cleanly to rich view', async () => {
    const origFetch = globalThis.fetch
    const shim = installObjectUrlShim()
    globalThis.fetch = (async () =>
      new Response('# Changelog\n\n## v0.6.0\n\nRelease notes.\n', {
        status: 200,
        headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
      })) as typeof fetch

    const store = makeTestStore({ conversations: [conv(8, '/repo')] })
    resetBody()
    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(WorkspaceFilePreviewModal, {
          conversationId: 8,
          path: 'CHANGELOG.md',
          startLine: 3,
          onClose: () => {},
          inline: true,
        }),
      ),
    )

    try {
      await flush()
      assert.ok(document.querySelector('.preview-modal-code') !== null, 'defaults to source view when startLine is provided')
      assert.ok(document.querySelector('.artifact-markdown-preview') === null)
      assert.match(document.body.textContent ?? '', /L3/)

      const line3 = document.querySelector<HTMLElement>('.code-line[data-line="3"]')
      const line1 = document.querySelector<HTMLElement>('.code-line[data-line="1"]')
      assert.ok(line3 !== null)
      assert.equal(line3.getAttribute('data-highlighted'), 'true')
      assert.equal(line1?.getAttribute('data-highlighted') ?? null, null)

      const sourceSeg = document.querySelector<HTMLElement>('.helmx-tabs-segmented')
      const sourceOutlineTrigger = document.querySelector<HTMLButtonElement>('.conversation-outline-trigger')
      assert.ok(sourceSeg !== null && sourceOutlineTrigger !== null, 'outline trigger stays visible in source view')
      assert.ok(
        (sourceSeg.compareDocumentPosition(sourceOutlineTrigger) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
        'outline trigger follows segmented control in source view',
      )

      const scrolledInSource: HTMLElement[] = []
      const origScrollIntoView = HTMLElement.prototype.scrollIntoView
      HTMLElement.prototype.scrollIntoView = function () {
        scrolledInSource.push(this)
      }
      try {
        await act(async () => {
          sourceOutlineTrigger.click()
        })
        await flush()
        const v060Option = [...document.querySelectorAll<HTMLButtonElement>('.conversation-outline-item')].find((btn) =>
          (btn.textContent ?? '').includes('v0.6.0'),
        )
        assert.ok(v060Option !== undefined, 'source outline lists v0.6.0 heading')
        await act(async () => {
          v060Option.click()
        })
        await flush()
        const lastScrolled = scrolledInSource.at(-1)
        assert.ok(lastScrolled === line3, 'clicking v0.6.0 in source view scrolls to .code-line[data-line="3"]')
      } finally {
        HTMLElement.prototype.scrollIntoView = origScrollIntoView
      }

      const richTab = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((el) =>
        el.textContent?.includes('Rich text'),
      )
      assert.ok(richTab !== undefined, 'Rich text tab rendered')
      await act(async () => {
        richTab.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true }))
        richTab.click()
      })
      await flush()

      assert.ok(document.querySelector('.artifact-markdown-preview') !== null, 'switches to rich Markdown preview')
      assert.ok(document.querySelector('.preview-modal-code') === null)
      assert.equal(document.querySelector('.artifact-markdown-preview h2')?.textContent, 'v0.6.0')
      const richSeg = document.querySelector<HTMLElement>('.helmx-tabs-segmented')
      const richOutlineTrigger = document.querySelector<HTMLButtonElement>('.conversation-outline-trigger')
      assert.ok(richSeg !== null && richOutlineTrigger !== null, 'outline trigger remains visible in rich view')
      assert.ok(
        (richSeg.compareDocumentPosition(richOutlineTrigger) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
        'outline trigger stays after segmented control in rich view',
      )
    } finally {
      mounted.unmount()
      shim.restore()
      globalThis.fetch = origFetch
      resetBody()
    }
  })

  test('in-place refreshes Markdown on manual button, window focus, visibilitychange, and turn settlement while preserving DOM & scrollTop', async () => {
    const origFetch = globalThis.fetch
    const shim = installObjectUrlShim()
    let currentContent = '# Version 1\n\nInitial body'
    let fetchCount = 0
    globalThis.fetch = (async () => {
      fetchCount += 1
      return new Response(new Blob([currentContent], { type: 'text/markdown' }), {
        status: 200,
        headers: { 'Content-Type': 'text/markdown; charset=utf-8' },
      })
    }) as typeof fetch

    const store = makeTestStore({
      conversations: [conv(8, '/repo', { status: 'working', completionSeq: 1 })],
    })
    resetBody()
    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(WorkspaceFilePreviewModal, {
          conversationId: 8,
          path: 'docs/notes.md',
          onClose: () => {},
          inline: true,
        }),
      ),
    )

    try {
      await flush()
      const previewBefore = document.querySelector<HTMLElement>('.artifact-markdown-preview')
      const modalBody = document.querySelector<HTMLElement>('.preview-modal-body')
      assert.ok(previewBefore !== null && modalBody !== null)
      assert.match(previewBefore.textContent ?? '', /Version 1/)
      assert.equal(fetchCount, 1)

      modalBody.scrollTop = 240

      // 1. Conversation turn settles -> auto-refreshes updated content with zero unmount & preserves scrollTop
      currentContent = '# Version 2\n\nAgent updated body'
      await act(async () => {
        store.updateLive((prev) => ({
          ...prev,
          conversations: [conv(8, '/repo', { status: 'idle', completionSeq: 2 })],
        }))
      })
      await flush()
      assert.equal(fetchCount, 2)
      const previewAfterTurn = document.querySelector<HTMLElement>('.artifact-markdown-preview')
      assert.ok(previewAfterTurn === previewBefore, 'Markdown preview container never unmounts on refresh')
      assert.equal(modalBody.scrollTop, 240, 'scrollTop stays preserved across refresh')
      assert.match(previewBefore.textContent ?? '', /Version 2/)

      // 2. Manual refresh when bytes are unchanged -> no extra ObjectURL created and DOM nodes untouched
      const refreshBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Refresh file"]')
      assert.ok(refreshBtn !== null, 'manual refresh button rendered')
      const createdAfterTurn = shim.created().length
      const paragraphBeforeSame = previewBefore.querySelector('p')
      await act(async () => {
        refreshBtn.click()
      })
      await flush()
      assert.equal(fetchCount, 3)
      assert.equal(shim.created().length, createdAfterTurn, 'identical bytes do not allocate new ObjectURL')
      assert.ok(previewBefore.querySelector('p') === paragraphBeforeSame, 'identical bytes keep inner DOM node untouched')

      // 3. Manual refresh button updates immediately when content changed
      currentContent = '# Version 3\n\nLocal edit body'
      await act(async () => {
        refreshBtn.click()
      })
      await flush()
      assert.equal(fetchCount, 4)
      assert.ok(document.querySelector('.artifact-markdown-preview') === previewBefore)
      assert.equal(modalBody.scrollTop, 240)
      assert.match(previewBefore.textContent ?? '', /Version 3/)

      // 4. Focus event triggers revalidation, and immediate visibilitychange within 1s cooldown is deduplicated
      currentContent = '# Version 4\n\nFocus updated body'
      await act(async () => {
        window.dispatchEvent(new Event('focus'))
      })
      await flush()
      assert.equal(fetchCount, 5)
      assert.ok(document.querySelector('.artifact-markdown-preview') === previewBefore)
      assert.match(previewBefore.textContent ?? '', /Version 4/)

      await act(async () => {
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await flush()
      assert.equal(fetchCount, 5, 'back-to-back visibilitychange inside 1s cooldown does not duplicate fetch')
    } finally {
      mounted.unmount()
      shim.restore()
      globalThis.fetch = origFetch
      resetBody()
    }
  })

  test('background refresh error keeps body visible with warn stale badge; manual refresh error notifies; subsequent refresh clears badge', async () => {
    const origFetch = globalThis.fetch
    const shim = installObjectUrlShim()
    let failNext = false
    let content = '# Stable Doc\n\nOriginal paragraph'
    globalThis.fetch = (async () => {
      if (failNext) {
        return new Response(JSON.stringify({ error: { code: 'not_found', message: 'Temporarily missing' } }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(new Blob([content], { type: 'text/markdown' }), { status: 200 })
    }) as typeof fetch

    const store = makeTestStore({ conversations: [conv(8, '/repo')] })
    resetBody()
    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(WorkspaceFilePreviewModal, {
          conversationId: 8,
          path: 'README.md',
          onClose: () => {},
          inline: true,
        }),
      ),
    )

    try {
      await flush()
      assert.match(document.body.textContent ?? '', /Stable Doc/)

      // Background focus failure preserves body and renders warn badge without pushing toast notice
      failNext = true
      await act(async () => {
        window.dispatchEvent(new Event('focus'))
      })
      await flush()
      assert.match(document.body.textContent ?? '', /Stable Doc/, 'existing body stays visible on background refresh error')
      assert.match(document.body.textContent ?? '', /Sync failed/, 'stale warn badge shown')
      assert.equal(store.getNotices().length, 0, 'background failure stays non-intrusive without toast')

      // Manual refresh failure pushes explicit error notification while still preserving body
      const refreshBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Refresh file"]')!
      await act(async () => {
        refreshBtn.click()
      })
      await flush()
      assert.equal(store.getNotices().length, 1, 'manual refresh failure surfaces explicit notice')
      assert.match(store.getNotices()[0]!.body ?? '', /Temporarily missing/)

      // Successful manual refresh updates content and clears stale badge
      failNext = false
      content = '# Recovered Doc\n\nFresh content'
      await act(async () => {
        refreshBtn.click()
      })
      await flush()
      assert.match(document.body.textContent ?? '', /Recovered Doc/)
      assert.doesNotMatch(document.body.textContent ?? '', /Sync failed/, 'stale badge clears after recovery')
    } finally {
      mounted.unmount()
      shim.restore()
      globalThis.fetch = origFetch
      resetBody()
    }
  })

  test('suppresses auto-refresh while minimized and automatically revalidates upon restore', async () => {
    const origFetch = globalThis.fetch
    const shim = installObjectUrlShim()
    let fetchCount = 0
    let content = '# Initial Minimized Test'
    globalThis.fetch = (async () => {
      fetchCount += 1
      return new Response(new Blob([content], { type: 'text/markdown' }), { status: 200 })
    }) as typeof fetch

    const store = makeTestStore({
      conversations: [conv(8, '/repo', { status: 'working', completionSeq: 1 })],
    })
    const registry = new ModalWindowRegistry({ canDock: true })
    resetBody()
    const mounted = mount(
      <HostStoreProviders value={store}>
        <ModalWindowProvider registry={registry} canDock>
          <ModalMinimizedBar />
          <WorkspaceFilePreviewModal
            conversationId={8}
            path="docs/parked.md"
            windowId="file:8:docs/parked.md"
            onClose={() => {}}
            inline
          />
        </ModalWindowProvider>
      </HostStoreProviders>,
    )

    try {
      await flush()
      assert.equal(fetchCount, 1)

      // Minimize window -> focus & turn settlement must NOT fetch while parked
      const minBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Minimize"]')
      assert.ok(minBtn !== null, 'minimize button available')
      await act(async () => {
        minBtn.click()
      })
      await flush()

      content = '# Updated While Minimized'
      await act(async () => {
        window.dispatchEvent(new Event('focus'))
        store.updateLive((prev) => ({
          ...prev,
          conversations: [conv(8, '/repo', { status: 'idle', completionSeq: 2 })],
        }))
      })
      await flush()
      assert.equal(fetchCount, 1, 'no background fetch while minimized')

      // Restore from minimized bar -> triggers immediate revalidation and shows fresh content
      const restoreBtn = document.querySelector<HTMLButtonElement>('.helmx-modal-minimized-restore')
      assert.ok(restoreBtn !== null, 'minimized restore pill rendered')
      await act(async () => {
        restoreBtn.click()
      })
      await flush()
      assert.equal(fetchCount, 2, 'restoring from minimized triggers revalidation')
      assert.match(document.body.textContent ?? '', /Updated While Minimized/)
    } finally {
      mounted.unmount()
      shim.restore()
      globalThis.fetch = origFetch
      resetBody()
    }
  })

  test('supports standard CommonMark [label](<path>) links (spaces, UTF-8, ~/, file://, line ranges)', async () => {
    const fetchStub = installFilePreviewFetchStub()
    const opened: ActiveModal[] = []
    const store = makeTestStore({
      conversations: [conv(30, '/repo')],
    })
    spyActiveModal(store, opened)

    resetBody()
    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(MarkdownView, {
          text: [
            '[Space](<src/my file.ts#L10-L20>)',
            '[Chinese](</Users/me/文档/笔记.md>)',
            '[Home](<~/.config/my app.toml>)',
            '[FileUri](<file:///etc/hosts>)',
          ].join(' · '),
          conversationId: 30,
        }),
      ),
    )

    try {
      const chips = [...mounted.host.querySelectorAll<HTMLButtonElement>('button.attachment-chip')]
      assert.equal(chips.length, 4)
      for (const chip of chips) {
        await act(async () => {
          chip.click()
          await flush()
        })
      }
      assert.deepEqual(opened, [
        { kind: 'workspace-file', conversationId: 30, path: 'src/my file.ts', startLine: 10, endLine: 20 },
        { kind: 'workspace-file', conversationId: 30, path: '/Users/me/文档/笔记.md' },
        { kind: 'workspace-file', conversationId: 30, path: '~/.config/my app.toml' },
        { kind: 'workspace-file', conversationId: 30, path: '/etc/hosts' },
      ])
      // Direct angle-bracket wrapping in href is also cleanly unwrapped
      assert.deepEqual(parseWorkspaceFileRef('<src/my file.ts>', { conversationCwd: '/repo', scope: 'node' }), {
        path: 'src/my file.ts',
      })
      assert.deepEqual(parseWorkspaceFileRef('%3C/etc/hosts%3E', { conversationCwd: '/repo', scope: 'node' }), {
        path: '/etc/hosts',
      })
    } finally {
      mounted.unmount()
      fetchStub.restore()
      resetBody()
    }
  })

  test('auto-lights high-confidence inline code file paths, rejects false positives, and defers streaming tail', async () => {
    const fetchStub = installFilePreviewFetchStub()
    const opened: ActiveModal[] = []
    const store = makeTestStore({
      conversations: [conv(31, '/repo')],
    })
    spyActiveModal(store, opened)

    const text = [
      'Updated `~/.config/app.toml`, `/etc/nginx/nginx.conf:42`, `packages/web/src/App.tsx`, and `README.md`.',
      '',
      'Ignore `console.log`, `res.json`, `process.env`, `/api/v1/users`, `../lib/api.js`, `cat /etc/hosts`, `@helmx/protocol/browser`.',
    ].join('\n')

    resetBody()
    const streamingMount = mount(
      e(HostStoreProviders, { value: store }, e(MarkdownView, { text: 'Editing `~/.config/app.to`', conversationId: 31, streaming: true })),
    )
    try {
      assert.equal(
        streamingMount.host.querySelectorAll('button.md-code-file-link').length,
        0,
        'streaming tail block defers inline code path lighting until settled',
      )
    } finally {
      streamingMount.unmount()
      resetBody()
    }

    const settledMount = mount(
      e(HostStoreProviders, { value: store }, e(MarkdownView, { text, conversationId: 31, streaming: false })),
    )
    try {
      const codeButtons = [...settledMount.host.querySelectorAll<HTMLButtonElement>('button.md-code-file-link')]
      assert.deepEqual(
        codeButtons.map((b) => b.textContent),
        ['~/.config/app.toml', '/etc/nginx/nginx.conf:42', 'packages/web/src/App.tsx', 'README.md'],
      )
      await act(async () => {
        codeButtons[1]!.click()
        await flush()
      })
      assert.deepEqual(opened, [
        { kind: 'workspace-file', conversationId: 31, path: '/etc/nginx/nginx.conf', startLine: 42 },
      ])
    } finally {
      settledMount.unmount()
      fetchStub.restore()
      resetBody()
    }

    // Direct unit checks on false positives
    const opts = { conversationId: 31, conversationCwd: '/repo' }
    assert.equal(parseInlineCodeFileRef('console.log', opts), null)
    assert.equal(parseInlineCodeFileRef('res.json', opts), null)
    assert.equal(parseInlineCodeFileRef('process.env', opts), null)
    assert.equal(parseInlineCodeFileRef('/api/v1/users', opts), null)
    assert.equal(parseInlineCodeFileRef('../lib/api.js', opts), null)
    assert.equal(parseInlineCodeFileRef('@helmx/protocol/browser', opts), null)
    assert.equal(parseInlineCodeFileRef('cat /etc/hosts', opts), null)
  })

  test('prefetch-then-open toasts in place on 404 without opening error tab, and reuses prefetched blob once on success with Outside cwd badge', async () => {
    const notices: Array<{ level: string; title: string; body?: string }> = []
    const opened: ActiveModal[] = []
    const store = makeTestStore({
      conversations: [conv(32, '/repo', { nodeId: 'mac-mini' })],
    })
    spyActiveModal(store, opened)
    ;(store.actions as unknown as { pushNotice: (n: { level: string; title: string; body?: string }) => void }).pushNotice = (n) => {
      notices.push(n)
    }

    // 1. Missing file (404): toast in place, NEVER opens preview modal / right-stage error tab
    const missingStub = installFilePreviewFetchStub(async () =>
      new Response(JSON.stringify({ error: { code: 'file_not_found', message: 'file not found: ~/.config/missing.toml' } }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      }),
    )
    resetBody()
    const missingMount = mount(
      e(HostStoreProviders, { value: store }, e(MarkdownView, { text: 'Check `~/.config/missing.toml`', conversationId: 32 })),
    )
    try {
      const btn = missingMount.host.querySelector<HTMLButtonElement>('button.md-code-file-link')
      assert.ok(btn !== null)
      await act(async () => {
        btn.click()
        await flush()
      })
      assert.equal(opened.length, 0, '404 must NOT open a blank error preview')
      assert.equal(notices.length, 1)
      assert.equal(notices[0]!.level, 'error')
      assert.match(notices[0]!.body ?? '', /missing\.toml/)
    } finally {
      missingMount.unmount()
      missingStub.restore()
      resetBody()
    }

    // 2. Existing outside-cwd file: single fetch primes cache, canonicalizes path, modal mounts with zero second fetch and shows Outside cwd + node badges
    const shim = installObjectUrlShim()
    const okStub = installFilePreviewFetchStub(async () =>
      new Response(new Blob(['port = 8080\n'], { type: 'text/plain; charset=utf-8' }), {
        status: 200,
        headers: {
          'x-helmx-resolved-path': encodeURIComponent('/Users/me/.config/app.toml'),
          'x-helmx-inside-cwd': '0',
        },
      }),
    )
    const okMount = mount(
      e(HostStoreProviders, { value: store }, e(MarkdownView, { text: 'Edit `~/.config/app.toml`', conversationId: 32 })),
    )
    try {
      const btn = okMount.host.querySelector<HTMLButtonElement>('button.md-code-file-link')
      assert.ok(btn !== null)
      await act(async () => {
        btn.click()
        await flush()
      })
      assert.equal(okStub.calls.length, 1)
      assert.deepEqual(opened, [
        { kind: 'workspace-file', conversationId: 32, path: '/Users/me/.config/app.toml' },
      ])

      const modalMount = mount(
        e(
          HostStoreProviders,
          { value: store },
          e(WorkspaceFilePreviewModal, {
            conversationId: 32,
            path: '/Users/me/.config/app.toml',
            onClose: () => {},
            inline: true,
          }),
        ),
      )
      try {
        await flush()
        assert.equal(okStub.calls.length, 1, 'modal consumes primed prefetch slot with zero duplicate HTTP request')
        const bodyText = document.body.textContent ?? ''
        assert.match(bodyText, /port = 8080/)
        assert.match(bodyText, /mac-mini/)
        assert.match(bodyText, /Outside cwd|工作区外/)
      } finally {
        modalMount.unmount()
      }
    } finally {
      okMount.unmount()
      shim.restore()
      okStub.restore()
      resetBody()
    }
  })

  test('renders turn-level modified files bar on AssistantTurnView and bash command file chips on BashToolBody', async () => {
    const fetchStub = installFilePreviewFetchStub()
    const opened: ActiveModal[] = []
    const conversation = conv(40, '/repo')
    const store = makeTestStore({
      conversations: [conversation],
    })
    spyActiveModal(store, opened)

    const turn = {
      kind: 'assistant' as const,
      key: 'turn-40',
      entryIds: ['e1'],
      live: false,
      segments: [
        {
          kind: 'step-group' as const,
          key: 'sg-1',
          stepCount: 3,
          steps: [
            {
              kind: 'tool' as const,
              tool: {
                key: 't-edit',
                toolName: 'edit',
                status: 'done' as const,
                isError: false,
                input: { path: '/etc/nginx/nginx.conf' },
                presentationMeta: {
                  path: '/etc/nginx/nginx.conf',
                  nodeId: 'local',
                  replaced: true,
                  diff: {
                    rows: [{ kind: 'add', newLine: 18, text: 'listen 8080;' }],
                    addedLines: 2,
                    removedLines: 1,
                    firstChangedLine: 18,
                    truncated: false,
                  },
                },
              },
            },
            {
              kind: 'tool' as const,
              tool: {
                key: 't-running',
                toolName: 'write',
                status: 'running' as const,
                isError: false,
                input: { path: 'pending.ts', content: 'x' },
              },
            },
            {
              kind: 'tool' as const,
              tool: {
                key: 't-failed',
                toolName: 'write',
                status: 'error' as const,
                isError: true,
                input: { path: 'failed.ts', content: 'x' },
              },
            },
          ],
        },
        { kind: 'text' as const, key: 'txt-1', text: 'Done updating config.' },
      ],
    }

    const extracted = extractTurnTouchedFiles(turn, { conversationId: 40, conversationCwd: '/repo' })
    assert.equal(extracted.length, 1, 'ignores running and failed mutations')
    assert.equal(extracted[0]!.path, '/etc/nginx/nginx.conf')
    assert.equal(extracted[0]!.outsideCwd, true)
    assert.equal(extracted[0]!.startLine, 18)
    assert.equal(extracted[0]!.edits?.length, 1, 'preserves validated ToolEditDiff for inline turn diff preview')

    resetBody()
    const turnMount = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(AssistantTurnView, {
          turn,
          conversation,
          onForkFromHere: async () => {},
        }),
      ),
    )
    try {
      const chip = turnMount.host.querySelector<HTMLButtonElement>('button.turn-touched-file-chip')
      assert.ok(chip !== null, 'turn-level touched file chip renders without expanding step group')
      const chipSvg = chip.querySelector('svg')
      assert.ok(chipSvg !== null, 'chip renders a registered file icon')
      assert.ok(
        !chipSvg.classList.contains('lucide-circle'),
        'must render registered file-diff icon instead of Circle fallback',
      )
      assert.match(chip.textContent ?? '', /nginx\/nginx\.conf/)
      assert.match(chip.textContent ?? '', /\+2/)
      assert.equal(chip.getAttribute('aria-expanded'), 'false')
      // Clicking an edit chip toggles the inline turn diff panel first instead of jumping straight to full file.
      await act(async () => {
        chip.click()
        await flush()
      })
      assert.equal(opened.length, 0, 'clicking an edit chip opens inline diff before full-file preview')
      assert.equal(chip.getAttribute('aria-expanded'), 'true')
      const diffPanel = turnMount.host.querySelector<HTMLElement>('.turn-touched-diff-panel')
      assert.ok(diffPanel !== null, 'inline turn diff panel renders below touched file chips')
      assert.match(diffPanel.textContent ?? '', /listen 8080;/)
      assert.ok(diffPanel.querySelector('.trace-diff') !== null, 'reuses AppliedDiffView trace-diff markup')

      // Clicking "Open file" inside the inline diff panel opens the workspace file preview at startLine.
      const openFullBtn = [...diffPanel.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        /Open file|打开完整文件/.test(b.textContent ?? ''),
      )
      assert.ok(openFullBtn !== undefined, 'inline diff panel exposes Open file action')
      await act(async () => {
        openFullBtn.click()
        await flush()
      })
      assert.deepEqual(opened, [
        { kind: 'workspace-file', conversationId: 40, path: '/etc/nginx/nginx.conf', startLine: 18 },
      ])

      // Clicking the active edit chip again collapses the inline diff panel cleanly.
      await act(async () => {
        chip.click()
        await flush()
      })
      assert.ok(turnMount.host.querySelector('.turn-touched-diff-panel') === null, 'second click collapses diff panel')
    } finally {
      turnMount.unmount()
      resetBody()
    }

    // Multi-edit honest chronological segmentation, accordion switching, write direct-open, and write-supersedes-edit
    opened.length = 0
    const multiTurn = {
      kind: 'assistant' as const,
      key: 'turn-multi',
      entryIds: ['a-multi'],
      live: false,
      segments: [
        {
          kind: 'step-group' as const,
          key: 'g-multi',
          stepCount: 5,
          steps: [
            {
              kind: 'tool' as const,
              tool: {
                key: 't-e1',
                toolName: 'edit',
                status: 'done' as const,
                isError: false,
                input: { path: 'src/alpha.ts' },
                presentationMeta: {
                  path: 'src/alpha.ts',
                  nodeId: 'local',
                  replaced: true,
                  diff: {
                    rows: [
                      { kind: 'remove', oldLine: 2, text: 'const a = 1' },
                      { kind: 'add', newLine: 2, text: 'const a = 2' },
                    ],
                    addedLines: 1,
                    removedLines: 1,
                    firstChangedLine: 2,
                    truncated: false,
                  },
                },
              },
            },
            {
              kind: 'tool' as const,
              tool: {
                key: 't-e2',
                toolName: 'edit',
                status: 'done' as const,
                isError: false,
                input: { path: 'src/alpha.ts' },
                presentationMeta: {
                  path: 'src/alpha.ts',
                  nodeId: 'local',
                  replaced: true,
                  diff: {
                    rows: [
                      { kind: 'add', newLine: 10, text: 'export const b = 3' },
                    ],
                    addedLines: 1,
                    removedLines: 0,
                    firstChangedLine: 10,
                    truncated: false,
                  },
                },
              },
            },
            {
              kind: 'tool' as const,
              tool: {
                key: 't-e3',
                toolName: 'edit',
                status: 'done' as const,
                isError: false,
                input: { path: 'src/beta.ts' },
                presentationMeta: {
                  path: 'src/beta.ts',
                  nodeId: 'local',
                  replaced: true,
                  diff: {
                    rows: [{ kind: 'add', newLine: 1, text: 'export const beta = true' }],
                    addedLines: 1,
                    removedLines: 0,
                    firstChangedLine: 1,
                    truncated: false,
                  },
                },
              },
            },
            {
              kind: 'tool' as const,
              tool: {
                key: 't-w1',
                toolName: 'write',
                status: 'done' as const,
                isError: false,
                input: { path: 'docs/new.md', content: '# Title\nbody\n' },
              },
            },
            // Edit followed by full write on the same file supersedes earlier edits honestly.
            {
              kind: 'tool' as const,
              tool: {
                key: 't-w2',
                toolName: 'write',
                status: 'done' as const,
                isError: false,
                input: { path: 'src/beta.ts', content: 'export const beta = "rewritten"\n' },
              },
            },
          ],
        },
        { kind: 'text' as const, key: 'txt-multi', text: 'Updated files.' },
      ],
    }

    const multiExtracted = extractTurnTouchedFiles(multiTurn, { conversationId: 40, conversationCwd: '/repo' })
    assert.equal(multiExtracted.length, 3)
    assert.equal(multiExtracted[0]!.path, 'src/alpha.ts')
    assert.equal(multiExtracted[0]!.edits?.length, 2, 'keeps both sequential edits without synthetic merge')
    assert.equal(multiExtracted[1]!.path, 'src/beta.ts')
    assert.equal(multiExtracted[1]!.kind, 'write')
    assert.equal(multiExtracted[1]!.edits, undefined, 'subsequent full write supersedes prior edit diffs')
    assert.equal(multiExtracted[2]!.path, 'docs/new.md')
    assert.equal(multiExtracted[2]!.kind, 'write')

    const multiMount = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(AssistantTurnView, {
          turn: multiTurn,
          conversation,
          onForkFromHere: async () => {},
        }),
      ),
    )
    try {
      const chips = [...multiMount.host.querySelectorAll<HTMLButtonElement>('button.turn-touched-file-chip')]
      assert.equal(chips.length, 3)
      // Clicking multi-edit chip shows segmented #1 / #2 edits honestly
      await act(async () => {
        chips[0]!.click()
        await flush()
      })
      const panel = multiMount.host.querySelector<HTMLElement>('.turn-touched-diff-panel')
      assert.ok(panel !== null)
      assert.equal(panel.querySelectorAll('.turn-touched-diff-step').length, 2)
      assert.match(panel.textContent ?? '', /const a = 2/)
      assert.match(panel.textContent ?? '', /export const b = 3/)

      // Clicking a write chip directly opens workspace file preview (no diff drawer)
      await act(async () => {
        chips[2]!.click()
        await flush()
      })
      assert.deepEqual(opened, [{ kind: 'workspace-file', conversationId: 40, path: 'docs/new.md' }])
    } finally {
      multiMount.unmount()
      resetBody()
    }

    // Bash command path extraction & BashToolBody chip rendering
    opened.length = 0
    const bashCmd = "sed -i 's/old/new/' ~/.config/app.toml && tee /etc/nginx/nginx.conf < scripts/gen.sh"
    const bashRefs = extractBashCommandFileRefs(bashCmd, { conversationId: 40, conversationCwd: '/repo' })
    assert.deepEqual(
      bashRefs.map((r) => r.path),
      ['~/.config/app.toml', '/etc/nginx/nginx.conf', 'scripts/gen.sh'],
    )

    const bashMount = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(ToolExpandedBody, {
          conversationId: 40,
          tool: {
            key: 't-bash',
            toolName: 'bash',
            status: 'done',
            isError: false,
            input: { command: bashCmd },
            resultText: 'a/packages/noise.ts\nnode_modules/x/index.js\n',
          },
        }),
      ),
    )
    try {
      const bashChips = [...bashMount.host.querySelectorAll<HTMLButtonElement>('.trace-bash-files button.turn-touched-file-chip')]
      assert.equal(bashChips.length, 3, 'renders chips from bash command only, ignoring noisy stdout')
      await act(async () => {
        bashChips[0]!.click()
        await flush()
      })
      assert.deepEqual(opened, [
        { kind: 'workspace-file', conversationId: 40, path: '~/.config/app.toml' },
      ])
    } finally {
      bashMount.unmount()
      fetchStub.restore()
      resetBody()
    }
  })
})
