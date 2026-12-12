import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary } from '@helmx/protocol'
import { ModalMinimizedBar, ModalWindowProvider, ModalWindowRegistry } from '@helmx/ui'
import type { ActiveModal } from '../src/lib/types.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { setStoredToken } from '../src/lib/api.js'
import {
  actClick,
  actKey,
  buttonByText,
  ensureHappyDom,
  flushMacrotask,
  withMountedRoot,
} from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { makeConversation, makeTestStore } from './helpers/fixtures.js'

ensureHappyDom()

const { MarkdownView } = await import('../src/conversation/MarkdownView.js')
const { WorkspaceFilePreviewModal } = await import('../src/conversation/WorkspaceFilePreviewModal.js')
const { AssistantTurnView } = await import('../src/conversation/AssistantTurn.js')
const { clearWorkspaceFilePrefetch } = await import('../src/conversation/preview-modal/workspace-file-prefetch.js')
const { parseWorkspaceFileRef } = await import('../src/conversation/workspace-file-url.js')
const { extractTurnTouchedFiles } = await import('../src/conversation/turn-touched-files.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')

const e = React.createElement

const conv = (
  id: number,
  cwd: string,
  extra: Partial<Pick<ConversationSummary, 'nodeId' | 'parentConversationId' | 'status' | 'updatedAt' | 'completionSeq'>> = {},
) => makeConversation(id, { title: `Conv ${id}`, cwd, ...extra })

async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await flushMacrotask(0)
}

async function clickAndFlush(el: Element | null | undefined): Promise<void> {
  await actClick(el)
  await flush()
}

function resetBody(): void {
  for (const node of [...document.body.children]) {
    if (node.tagName !== 'SCRIPT' && node.tagName !== 'STYLE') node.remove()
  }
}

afterEach(() => {
  clearWorkspaceFilePrefetch()
  setStoredToken(null)
  resetBody()
})

async function withFilePreviewFetch<T>(
  fn: (calls: Array<{ url: string; scope: string | null }>) => Promise<T>,
  handler?: (url: string, headers: Headers) => Response | Promise<Response>,
): Promise<T> {
  clearWorkspaceFilePrefetch()
  const calls: Array<{ url: string; scope: string | null }> = []
  try {
    return await withFetchStub(async (input, init) => {
      const url = String(input)
      const headers = new Headers(init?.headers)
      calls.push({ url, scope: headers.get('x-helmx-file-scope') })
      if (handler !== undefined) return await handler(url, headers)
      return new Response(new Blob(['ok\n'], { type: 'text/plain; charset=utf-8' }), { status: 200 })
    }, () => fn(calls))
  } finally {
    clearWorkspaceFilePrefetch()
  }
}

async function withObjectUrlShim<T>(
  fn: (shim: { active: () => string[]; created: () => string[] }) => Promise<T>,
): Promise<T> {
  const origCreate = URL.createObjectURL
  const origRevoke = URL.revokeObjectURL
  const created: string[] = []
  const live = new Set<string>()
  let seq = 0
  URL.createObjectURL = (() => {
    const url = `blob:ws-test-${++seq}`
    created.push(url)
    live.add(url)
    return url
  }) as typeof URL.createObjectURL
  URL.revokeObjectURL = ((url: string) => { live.delete(url) }) as typeof URL.revokeObjectURL
  try {
    return await fn({ active: () => [...live], created: () => [...created] })
  } finally {
    URL.createObjectURL = origCreate
    URL.revokeObjectURL = origRevoke
  }
}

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

const makeStoreWithSpy = (conversations: ConversationSummary[]) => {
  const opened: ActiveModal[] = []
  const store = makeTestStore({ conversations })
  spyActiveModal(store, opened)
  return { store, opened }
}

const previewModalEl = (store: HelmxExternalStore, props: React.ComponentProps<typeof WorkspaceFilePreviewModal>) =>
  e(HostStoreProviders, { value: store }, e(WorkspaceFilePreviewModal, props))

describe('MarkdownView workspace file links and inline images', () => {
  test('clicking a relative workspace link opens workspace-file modal with line range', async () => {
    await withFilePreviewFetch(async (calls) => {
      const { store, opened } = makeStoreWithSpy([conv(12, '/repo')])
      await withMountedRoot(
        e(HostStoreProviders, { value: store }, e(MarkdownView, {
          text: 'See [App](src/App.tsx#L10-L25) and [External](github.com/foo/bar)',
          conversationId: 12,
        })),
        async ({ host }) => {
          const chip = host.querySelector<HTMLButtonElement>('button.attachment-chip')!
          assert.match(chip.textContent ?? '', /App/)
          assert.match(host.querySelector<HTMLAnchorElement>('a')?.textContent ?? '', /External/)
          await clickAndFlush(chip)
          assert.equal(calls.length, 1)
          assert.equal(calls[0]!.scope, 'node')
          assert.deepEqual(
            opened,
            [{ kind: 'workspace-file', conversationId: 12, path: 'src/App.tsx', startLine: 10, endLine: 25 }],
          )
        },
      )
    })
  })

  test('clicking bare absolute links inside and outside conversationCwd opens node-scoped preview without raw <a>', async () => {
    await withFilePreviewFetch(async () => {
      const { store, opened } = makeStoreWithSpy([conv(15, '/root/code/helm')])
      await withMountedRoot(
        e(HostStoreProviders, { value: store }, e(MarkdownView, {
          text: '在 [SKILL.md](/root/code/helm/packages/plugins/src/profile/skill/SKILL.md#L12) 查看索引，外置路径 [Etc](/etc/passwd) 与 [WinOutside](C:/secret.txt)。',
          conversationId: 15,
        })),
        async ({ host }) => {
          const chips = [...host.querySelectorAll<HTMLButtonElement>('button.attachment-chip')]
          assert.equal(chips.length, 3)
          assert.ok(host.querySelector('a') === null)
          for (const chip of chips) await clickAndFlush(chip)
          assert.deepEqual(opened, [
            {
              kind: 'workspace-file',
              conversationId: 15,
              path: 'packages/plugins/src/profile/skill/SKILL.md',
              startLine: 12,
            },
            { kind: 'workspace-file', conversationId: 15, path: '/etc/passwd' },
            { kind: 'workspace-file', conversationId: 15, path: 'C:\\secret.txt' },
          ])
        },
      )
    })
  })

  test('non-streaming relative image fetches with auth header and renders thumbnail; outside file:// image never auto-fetches while link previews on click', async () => {
    const requests: Array<{ url: string; auth: string | null; scope: string | null }> = []
    await withObjectUrlShim(async (shim) => {
      await withFetchStub(async (input, init) => {
        const headers = new Headers(init?.headers)
        requests.push({
          url: String(input),
          auth: headers.get('Authorization'),
          scope: headers.get('x-helmx-file-scope'),
        })
        return new Response(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), { status: 200 })
      }, async () => {
        const { store, opened } = makeStoreWithSpy([conv(9, '/repo')])
        await withMountedRoot(
          e(HostStoreProviders, { value: store }, e(MarkdownView, {
            text: [
              '![Diagram](docs/arch.png)',
              '',
              '[Outside](file:///etc/passwd)',
              '',
              '![OutsideImg](file:///etc/secret.png)',
            ].join('\n'),
            conversationId: 9,
            streaming: false,
          })),
          async ({ host }) => {
            await flush()
            assert.deepEqual(requests, [{
              url: '/api/conversations/9/files/content?path=docs%2Farch.png&inline=1',
              auth: 'Bearer secret-token-42',
              scope: null,
            }])
            const thumb = host.querySelector<HTMLButtonElement>('button.attachment-image-thumb')!
            assert.match(thumb.querySelector('img')?.getAttribute('src') ?? '', /^blob:ws-test-/)
            assert.equal(host.querySelector<HTMLButtonElement>('button.attachment-chip')?.textContent, 'Outside')
            assert.ok(host.querySelector('a[href^="file:"]') === null)
            assert.ok(host.querySelector('img[src^="file:"]') === null)
            await actClick(thumb)
            assert.deepEqual(opened, [{ kind: 'workspace-file', conversationId: 9, path: 'docs/arch.png' }])
          },
        )
        assert.equal(shim.active().length, 0)
      }, 'secret-token-42')
    })
  })

  test('streaming tail block defers workspace image fetch until block settles or streaming ends', async () => {
    const requests: string[] = []
    await withObjectUrlShim(async () => {
      await withFetchStub(async (input) => {
        requests.push(String(input))
        return new Response(new Blob([new Uint8Array([1, 2])], { type: 'image/png' }), { status: 200 })
      }, async () => {
        const store = makeTestStore({ conversations: [conv(5, '/repo')] })
        const mdEl = (streaming: boolean) =>
          e(
            HostStoreProviders,
            { value: store },
            e(MarkdownView, { text: '![Prefix](prefix.png)\n\n![Tail](tail.png)', conversationId: 5, streaming }),
          )
        await withMountedRoot(mdEl(true), async ({ rerender }) => {
          await flush()
          assert.deepEqual(requests, ['/api/conversations/5/files/content?path=prefix.png&inline=1'])
          await rerender(mdEl(false))
          await flush()
          assert.deepEqual(requests, [
            '/api/conversations/5/files/content?path=prefix.png&inline=1',
            '/api/conversations/5/files/content?path=tail.png&inline=1',
          ])
        })
      })
    })
  })

  test('resolves same-tree worktree absolute paths to sibling workspace while outside paths fall back to viewer node scope', async () => {
    await withFilePreviewFetch(async () => {
      const { store, opened } = makeStoreWithSpy([
        conv(1, '/root/code/helm'),
        conv(2, '/root/code/.helmx-worktrees/helm-bbcc88d1', { parentConversationId: 1 }),
        conv(3, '/root/code/helm', { parentConversationId: 1 }),
        conv(99, '/root/code/.helmx-worktrees/helm-other'),
      ])
      const md = [
        '- [conversations.ts:137](/root/code/.helmx-worktrees/helm-bbcc88d1/packages/cli/src/commands/conversations.ts:137)',
        '- [other.ts:12](/root/code/.helmx-worktrees/helm-other/src/other.ts:12)',
      ].join('\n')

      await withMountedRoot(e(
        HostStoreProviders,
        { value: store },
        e(MarkdownView, { text: md, conversationId: 1 }),
      ), async ({ host }) => {
        const chips = [...host.querySelectorAll<HTMLButtonElement>('button.attachment-chip')]
        assert.equal(chips.length, 2)
        assert.match(chips[0]!.textContent ?? '', /conversations\.ts:137/)
        await clickAndFlush(chips[0])
        await clickAndFlush(chips[1])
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
      })

      opened.length = 0
      await withMountedRoot(e(
        HostStoreProviders,
        { value: store },
        e(MarkdownView, { text: md, conversationId: 3 }),
      ), async ({ host }) => {
        const chips = [...host.querySelectorAll<HTMLButtonElement>('button.attachment-chip')]
        assert.equal(chips.length, 2)
        await clickAndFlush(chips[0])
        assert.deepEqual(opened, [
          {
            kind: 'workspace-file',
            conversationId: 2,
            path: 'packages/cli/src/commands/conversations.ts',
            startLine: 137,
          },
        ])
      })
    })
  })

  test('supports className merging on single .msg-ai-body root and onLinkClick for hash links without target=_blank', async () => {
    const store = makeTestStore({ conversations: [conv(1, '/root/code/helm')] })
    const clicked: Array<{ href: string; defaultPrevented: boolean }> = []
    await withMountedRoot(
      e(HostStoreProviders, { value: store }, e(MarkdownView, {
        text: 'See [#7](#swarm-post-7) and [Docs](https://example.com)',
        conversationId: 1,
        className: 'sw-panel-post-text',
        onLinkClick: (href, ev) => {
          if (href === '#swarm-post-7') ev.preventDefault()
          clicked.push({ href, defaultPrevented: ev.defaultPrevented })
        },
      })),
      async ({ host }) => {
        const roots = [...host.querySelectorAll('.msg-ai-body')]
        assert.equal(roots.length, 1)
        assert.ok(roots[0]!.classList.contains('sw-panel-post-text'))
        const hashAnchor = host.querySelector<HTMLAnchorElement>('a[href="#swarm-post-7"]')!
        assert.equal(hashAnchor.getAttribute('target'), null)
        assert.equal(hashAnchor.getAttribute('rel'), null)
        assert.equal(
          host.querySelector<HTMLAnchorElement>('a[href="https://example.com"]')?.getAttribute('target'),
          '_blank',
        )
        await actClick(hashAnchor, {})
        assert.deepEqual(clicked, [{ href: '#swarm-post-7', defaultPrevented: true }])
      },
    )
  })

  test('isolates MarkdownView from status/updatedAt churn while refreshing on workspace topology changes', async () => {
    await withFilePreviewFetch(async () => {
      const { store, opened } = makeStoreWithSpy([
        conv(1, '/root/code/helm'),
        conv(2, '/root/code/.helmx-worktrees/helm-bbcc88d1', { parentConversationId: 1 }),
      ])
      let renderCount = 0
      const text = 'New child link [foo.ts:9](/root/code/.helmx-worktrees/helm-new4/src/foo.ts:9)'
      await withMountedRoot(
        e(
          HostStoreProviders,
          { value: store },
          e(
            React.Profiler,
            { id: 'md-isolation', onRender: () => { renderCount += 1 } },
            e(MarkdownView, { text, conversationId: 1 }),
          ),
        ),
        async ({ host }) => {
          assert.equal(renderCount, 1)
          assert.equal(host.querySelectorAll('button.attachment-chip').length, 1)

          await act(async () => {
            store.updateLive((prev) => ({
              ...prev,
              conversations: prev.conversations.map((c) => (c.id === 2 ? {
                ...c,
                status: 'working',
                updatedAt: 999_999,
              } : c)),
            }))
          })
          assert.equal(renderCount, 1)

          await act(async () => {
            store.updateLive((prev) => ({
              ...prev,
              conversations: [
                ...prev.conversations,
                conv(4, '/root/code/.helmx-worktrees/helm-new4', { parentConversationId: 1 }),
              ],
            }))
          })
          assert.equal(renderCount, 2)
          await clickAndFlush(host.querySelector<HTMLButtonElement>('button.attachment-chip'))
          assert.deepEqual(opened, [{ kind: 'workspace-file', conversationId: 4, path: 'src/foo.ts', startLine: 9 }])
        },
      )
    })
  })

  test('renders colon line ranges, file:// URLs, and Windows backslash links as clickable node chips', async () => {
    await withFilePreviewFetch(async () => {
      const { store, opened } = makeStoreWithSpy([conv(21, '/repo'), conv(22, 'C:\\repo')])
      await withMountedRoot(
        e(HostStoreProviders, { value: store }, e(MarkdownView, {
          text: '[CHANGELOG.md](CHANGELOG.md:3) · [v0.6.0](CHANGELOG.md:3-74) · [FileUrl](file:///repo/CHANGELOG.md:3)',
          conversationId: 21,
        })),
        async ({ host }) => {
          const chips = [...host.querySelectorAll<HTMLButtonElement>('button.attachment-chip')]
          assert.equal(chips.length, 3)
          assert.ok(host.querySelector('a') === null)
          for (const chip of chips) await clickAndFlush(chip)
          assert.deepEqual(opened, [
            { kind: 'workspace-file', conversationId: 21, path: 'CHANGELOG.md', startLine: 3 },
            { kind: 'workspace-file', conversationId: 21, path: 'CHANGELOG.md', startLine: 3, endLine: 74 },
            { kind: 'workspace-file', conversationId: 21, path: 'CHANGELOG.md', startLine: 3 },
          ])
        },
      )

      opened.length = 0
      await withMountedRoot(
        e(HostStoreProviders, { value: store }, e(MarkdownView, {
          text: String.raw`[WinBackslash](C:\repo\src\app.ts:7) · [WinOutside](C:\secret.txt)`,
          conversationId: 22,
        })),
        async ({ host }) => {
          const chips = [...host.querySelectorAll<HTMLButtonElement>('button.attachment-chip')]
          assert.equal(chips.length, 2)
          assert.match(chips[0]!.textContent ?? '', /WinBackslash/)
          assert.match(chips[1]!.textContent ?? '', /WinOutside/)
          assert.ok(host.querySelector('a') === null)
          for (const chip of chips) await clickAndFlush(chip)
          assert.deepEqual(opened, [
            { kind: 'workspace-file', conversationId: 22, path: 'src/app.ts', startLine: 7 },
            { kind: 'workspace-file', conversationId: 22, path: 'C:\\secret.txt' },
          ])
        },
      )
    })
  })

  test('degrades unresolved colon links, bare port hosts, unsafe schemes, and unsafe images to inert spans/chips with zero <a> or <img>', async () => {
    const store = makeTestStore({ conversations: [conv(23, '/repo')] })
    await withMountedRoot(
      e(HostStoreProviders, { value: store }, e(MarkdownView, { text: 'See [CHANGELOG.md](CHANGELOG.md:3)' })),
      async ({ host }) => {
        assert.ok(host.querySelector('a') === null)
        assert.ok(host.querySelector('button.attachment-chip') === null)
        assert.ok([...host.querySelectorAll('span')].some((el) => el.textContent === 'CHANGELOG.md'))
      },
    )
    await withMountedRoot(
      e(HostStoreProviders, { value: store }, e(MarkdownView, {
        text: '[Port](EXAMPLE.ORG:8443) · [Js](javascript:alert(1)) · [Custom](custom:foo) · ![Bad](javascript:alert(1))',
        conversationId: 23,
      })),
      async ({ host }) => {
        assert.ok(host.querySelector('a') === null)
        assert.ok(host.querySelector('img') === null)
        for (const label of ['Port', 'Js', 'Custom']) {
          assert.ok([...host.querySelectorAll('span')].some((el) => el.className === '' && el.textContent === label))
        }
        assert.match(host.querySelector('span.attachment-chip')?.textContent ?? '', /Bad/)
      },
    )
  })
})

describe('WorkspaceFilePreviewModal', () => {
  test('renders Markdown with workspaceBaseDir so nested relative links resolve recursively', async () => {
    await withObjectUrlShim(async (shim) => {
      await withFetchStub(async (input) => {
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
      }, async () => {
        const { store, opened } = makeStoreWithSpy([conv(3, '/repo')])
        await withMountedRoot(
          previewModalEl(store, { conversationId: 3, path: 'docs/guide.md', onClose: () => {}, inline: true }),
          async () => {
            await flush()
            assert.ok(document.querySelector('.helmx-tabs-segmented.helmx-tabs-sm') !== null)
            const chips = [...document.querySelectorAll<HTMLButtonElement>('button.attachment-chip')]
            await clickAndFlush(chips.find((c) => (c.textContent ?? '').includes('API')))
            await clickAndFlush(chips.find((c) => (c.textContent ?? '').includes('Root')))
            assert.deepEqual(opened, [
              { kind: 'workspace-file', conversationId: 3, path: 'docs/api.md', startLine: 3 },
              { kind: 'workspace-file', conversationId: 3, path: 'README.md' },
            ])
          },
        )
        assert.equal(shim.active().length, 0)
      })
    })
  })

  test('renders code file with octet-stream mime fallback and highlights target line range', async () => {
    await withObjectUrlShim(async () => {
      await withFetchStub(
        async () =>
          new Response(
            new Blob(['line 1\nline 2\nline 3\nline 4\n'], { type: 'application/octet-stream' }),
            { status: 200 },
          ),
        async () => {
          const store = makeTestStore({ conversations: [conv(8, '/repo')] })
          await withMountedRoot(
            previewModalEl(
              store,
              { conversationId: 8, path: 'src/index.ts', startLine: 2, endLine: 3, onClose: () => {}, inline: true },
            ),
            async () => {
              await flush()
              const rows = [...document.querySelectorAll<HTMLElement>('.code-line')]
              assert.deepEqual(rows.map((r) => r.dataset.highlighted), [undefined, 'true', 'true', undefined])
              assert.match(document.body.textContent ?? '', /L2-3/)
            },
          )
        },
      )
    })
  })

  test('renders explicit error callout when file fetch fails', async () => {
    await withObjectUrlShim(async () => {
      await withFetchStub(
        async () => jsonOk({ error: { code: 'not_found', message: 'File missing' } }, 404),
        async () => {
          const store = makeTestStore({ conversations: [conv(8, '/repo')] })
          await withMountedRoot(
            previewModalEl(store, { conversationId: 8, path: 'missing.txt', onClose: () => {}, inline: true }),
            async () => {
              await flush()
              assert.match(document.querySelector('.callout-error')?.textContent ?? '', /File missing/)
            },
          )
        },
      )
    })
  })

  test('Escape closes a nested outline popover first without closing PreviewModalShell', async () => {
    await withObjectUrlShim(async () => {
      await withFetchStub(
        async () =>
          new Response(
            '# Title\n\n## Section A\n\nBody text\n',
            { status: 200, headers: { 'Content-Type': 'text/markdown; charset=utf-8' } },
          ),
        async () => {
          let closeCalls = 0
          const store = makeTestStore({ conversations: [conv(8, '/repo')] })
          await withMountedRoot(
            previewModalEl(
              store,
              { conversationId: 8, path: 'docs/guide.md', onClose: () => { closeCalls += 1 }, inline: true },
            ),
            async () => {
              await flush()
              await clickAndFlush(document.querySelector<HTMLButtonElement>('button[aria-label*="Markdown outline"]'))
              assert.ok(document.querySelector('.conversation-outline-popover') !== null)
              await actKey(document, 'Escape')
              await flush()
              assert.equal(closeCalls, 0)
              await actKey(document, 'Escape')
              await flush()
              assert.equal(closeCalls, 1)
            },
          )
        },
      )
    })
  })

  test('defaults CHANGELOG.md with startLine=3 to source mode with L3 badge and line 3 highlight, then switches cleanly to rich view', async () => {
    await withObjectUrlShim(async () => {
      await withFetchStub(
        async () =>
          new Response(
            '# Changelog\n\n## v0.6.0\n\nRelease notes.\n',
            { status: 200, headers: { 'Content-Type': 'text/markdown; charset=utf-8' } },
          ),
        async () => {
          const store = makeTestStore({ conversations: [conv(8, '/repo')] })
          await withMountedRoot(
            previewModalEl(
              store,
              { conversationId: 8, path: 'CHANGELOG.md', startLine: 3, onClose: () => {}, inline: true },
            ),
            async () => {
              await flush()
              assert.ok(document.querySelector('.preview-modal-code') !== null)
              assert.ok(document.querySelector('.artifact-markdown-preview') === null)
              assert.match(document.body.textContent ?? '', /L3/)

              const paneToolbar =
                document.querySelector<HTMLElement>(
                  '.preview-modal .helmx-modal-toolbar .helmx-pane-toolbar[role="toolbar"]'
                )!
              const startSlot = paneToolbar.querySelector<HTMLElement>('.helmx-pane-toolbar-start')!
              const metaSlot = paneToolbar.querySelector<HTMLElement>('.helmx-pane-toolbar-meta')!
              const actionsSlot = paneToolbar.querySelector<HTMLElement>('.helmx-pane-toolbar-actions')!
              assert.ok(startSlot.querySelector('.helmx-tabs-segmented') !== null)
              assert.ok(startSlot.querySelector('.conversation-outline-trigger') !== null)
              assert.match(metaSlot.textContent ?? '', /L3/)
              assert.doesNotMatch(actionsSlot.textContent ?? '', /L3/)
              assert.ok(actionsSlot.querySelector('button[aria-label="Copy"] .pane-action-label') !== null)
              assert.ok(actionsSlot.querySelector('button[aria-label="Download"] .pane-action-label') !== null)

              const line3 = document.querySelector<HTMLElement>('.code-line[data-line="3"]')!
              assert.equal(line3.getAttribute('data-highlighted'), 'true')
              assert.equal(
                document.querySelector('.code-line[data-line="1"]')?.getAttribute('data-highlighted') ?? null,
                null,
              )

              const sourceSeg = document.querySelector<HTMLElement>('.helmx-tabs-segmented')!
              const sourceOutlineTrigger = document.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!
              assert.ok((sourceSeg.compareDocumentPosition(sourceOutlineTrigger) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)

              const scrolledInSource: HTMLElement[] = []
              const origScrollIntoView = HTMLElement.prototype.scrollIntoView
              HTMLElement.prototype.scrollIntoView = function () { scrolledInSource.push(this) }
              try {
                await clickAndFlush(sourceOutlineTrigger)
                await clickAndFlush([...document.querySelectorAll<HTMLButtonElement>('.conversation-outline-item')].find((b) => (b.textContent ?? '').includes('v0.6.0')))
                assert.ok(scrolledInSource.at(-1) === line3)
              } finally {
                HTMLElement.prototype.scrollIntoView = origScrollIntoView
              }

              const richTab =
                [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((el) => el.textContent?.includes('Rich text'))!
              await act(async () => {
                richTab.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true }))
                richTab.click()
              })
              await flush()
              assert.ok(document.querySelector('.artifact-markdown-preview') !== null)
              assert.ok(document.querySelector('.preview-modal-code') === null)
              assert.equal(document.querySelector('.artifact-markdown-preview h2')?.textContent, 'v0.6.0')
              const richSeg = document.querySelector<HTMLElement>('.helmx-tabs-segmented')!
              const richOutlineTrigger = document.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!
              assert.ok((richSeg.compareDocumentPosition(richOutlineTrigger) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)
            },
          )
        },
      )
    })
  })

  test('in-place refreshes Markdown on manual button, window focus, visibilitychange, and turn settlement while preserving DOM & scrollTop', async () => {
    await withObjectUrlShim(async (shim) => {
      let currentContent = '# Version 1\n\nInitial body'
      let fetchCount = 0
      await withFetchStub(async () => {
        fetchCount += 1
        return new Response(
          new Blob([currentContent], { type: 'text/markdown' }),
          { status: 200, headers: { 'Content-Type': 'text/markdown; charset=utf-8' } },
        )
      }, async () => {
        const store = makeTestStore({ conversations: [conv(8, '/repo', { status: 'working', completionSeq: 1 })] })
        await withMountedRoot(
          previewModalEl(store, { conversationId: 8, path: 'docs/notes.md', onClose: () => {}, inline: true }),
          async () => {
            await flush()
            const previewBefore = document.querySelector<HTMLElement>('.artifact-markdown-preview')!
            const modalBody = document.querySelector<HTMLElement>('.preview-modal-body')!
            assert.match(previewBefore.textContent ?? '', /Version 1/)
            assert.equal(fetchCount, 1)
            modalBody.scrollTop = 240

            currentContent = '# Version 2\n\nAgent updated body'
            await act(async () => {
              store.updateLive((prev) => ({
                ...prev,
                conversations: [conv(8, '/repo', { status: 'idle', completionSeq: 2 })],
              }))
            })
            await flush()
            assert.equal(fetchCount, 2)
            assert.ok(document.querySelector('.artifact-markdown-preview') === previewBefore)
            assert.equal(modalBody.scrollTop, 240)
            assert.match(previewBefore.textContent ?? '', /Version 2/)

            const refreshBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Refresh file"]')!
            const createdAfterTurn = shim.created().length
            const paragraphBeforeSame = previewBefore.querySelector('p')
            await clickAndFlush(refreshBtn)
            assert.equal(fetchCount, 3)
            assert.equal(shim.created().length, createdAfterTurn)
            assert.ok(previewBefore.querySelector('p') === paragraphBeforeSame)

            currentContent = '# Version 3\n\nLocal edit body'
            await clickAndFlush(refreshBtn)
            assert.equal(fetchCount, 4)
            assert.ok(document.querySelector('.artifact-markdown-preview') === previewBefore)
            assert.equal(modalBody.scrollTop, 240)
            assert.match(previewBefore.textContent ?? '', /Version 3/)

            currentContent = '# Version 4\n\nFocus updated body'
            await act(async () => { window.dispatchEvent(new Event('focus')) })
            await flush()
            assert.equal(fetchCount, 5)
            assert.ok(document.querySelector('.artifact-markdown-preview') === previewBefore)
            assert.match(previewBefore.textContent ?? '', /Version 4/)

            await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
            await flush()
            assert.equal(fetchCount, 5)
          },
        )
      })
    })
  })

  test('background refresh error keeps body visible with warn stale badge; manual refresh error notifies; subsequent refresh clears badge', async () => {
    await withObjectUrlShim(async () => {
      let failNext = false
      let content = '# Stable Doc\n\nOriginal paragraph'
      await withFetchStub(async () => {
        if (failNext) return jsonOk({ error: { code: 'not_found', message: 'Temporarily missing' } }, 404)
        return new Response(new Blob([content], { type: 'text/markdown' }), { status: 200 })
      }, async () => {
        const store = makeTestStore({ conversations: [conv(8, '/repo')] })
        await withMountedRoot(
          previewModalEl(store, { conversationId: 8, path: 'README.md', onClose: () => {}, inline: true }),
          async () => {
            await flush()
            assert.match(document.body.textContent ?? '', /Stable Doc/)

            failNext = true
            await act(async () => { window.dispatchEvent(new Event('focus')) })
            await flush()
            assert.match(document.body.textContent ?? '', /Stable Doc/)
            assert.match(document.body.textContent ?? '', /Sync failed/)
            assert.equal(store.getNotices().length, 0)

            const refreshBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Refresh file"]')!
            await clickAndFlush(refreshBtn)
            assert.equal(store.getNotices().length, 1)
            assert.match(store.getNotices()[0]!.body ?? '', /Temporarily missing/)

            failNext = false
            content = '# Recovered Doc\n\nFresh content'
            await clickAndFlush(refreshBtn)
            assert.match(document.body.textContent ?? '', /Recovered Doc/)
            assert.doesNotMatch(document.body.textContent ?? '', /Sync failed/)
          },
        )
      })
    })
  })

  test('suppresses auto-refresh while minimized and automatically revalidates upon restore', async () => {
    await withObjectUrlShim(async () => {
      let fetchCount = 0
      let content = '# Initial Minimized Test'
      await withFetchStub(async () => {
        fetchCount += 1
        return new Response(new Blob([content], { type: 'text/markdown' }), { status: 200 })
      }, async () => {
        const store = makeTestStore({ conversations: [conv(8, '/repo', { status: 'working', completionSeq: 1 })] })
        const registry = new ModalWindowRegistry({ canDock: true })
        await withMountedRoot(
          <HostStoreProviders value={store}>
            <ModalWindowProvider registry={registry} canDock>
              <ModalMinimizedBar />
              <WorkspaceFilePreviewModal conversationId=
                {8} path="docs/parked.md" windowId="file:8:docs/parked.md" onClose={() => {}} inline />
            </ModalWindowProvider>
          </HostStoreProviders>,
          async () => {
            await flush()
            assert.equal(fetchCount, 1)

            await clickAndFlush(document.querySelector<HTMLButtonElement>('button[aria-label="Minimize"]'))
            content = '# Updated While Minimized'
            await act(async () => {
              window.dispatchEvent(new Event('focus'))
              store.updateLive((prev) => ({
                ...prev,
                conversations: [conv(8, '/repo', { status: 'idle', completionSeq: 2 })],
              }))
            })
            await flush()
            assert.equal(fetchCount, 1)

            await clickAndFlush(document.querySelector<HTMLButtonElement>('.helmx-modal-minimized-restore'))
            assert.equal(fetchCount, 2)
            assert.match(document.body.textContent ?? '', /Updated While Minimized/)
          },
        )
      })
    })
  })

  test('supports standard CommonMark [label](<path>) links (spaces, UTF-8, ~/, file://, line ranges)', async () => {
    await withFilePreviewFetch(async () => {
      const { store, opened } = makeStoreWithSpy([conv(30, '/repo')])
      await withMountedRoot(
        e(HostStoreProviders, { value: store }, e(MarkdownView, {
          text: [
            '[Space](<src/my file.ts#L10-L20>)',
            '[Chinese](</Users/me/文档/笔记.md>)',
            '[Home](<~/.config/my app.toml>)',
            '[FileUri](<file:///etc/hosts>)',
          ].join(' · '),
          conversationId: 30,
        })),
        async ({ host }) => {
          const chips = [...host.querySelectorAll<HTMLButtonElement>('button.attachment-chip')]
          assert.equal(chips.length, 4)
          for (const chip of chips) await clickAndFlush(chip)
          assert.deepEqual(opened, [
            { kind: 'workspace-file', conversationId: 30, path: 'src/my file.ts', startLine: 10, endLine: 20 },
            { kind: 'workspace-file', conversationId: 30, path: '/Users/me/文档/笔记.md' },
            { kind: 'workspace-file', conversationId: 30, path: '~/.config/my app.toml' },
            { kind: 'workspace-file', conversationId: 30, path: '/etc/hosts' },
          ])
          assert.deepEqual(
            parseWorkspaceFileRef('<src/my file.ts>', { conversationCwd: '/repo', scope: 'node' }),
            { path: 'src/my file.ts' },
          )
          assert.deepEqual(
            parseWorkspaceFileRef('%3C/etc/hosts%3E', { conversationCwd: '/repo', scope: 'node' }),
            { path: '/etc/hosts' },
          )
        },
      )
    })
  })

  test('keeps inline code file paths as plain code and only turns explicit Markdown links into file preview buttons', async () => {
    await withFilePreviewFetch(async () => {
      const { store, opened } = makeStoreWithSpy([conv(31, '/repo')])
      const text = [
        'Mentioned `~/.config/app.toml`, `/etc/nginx/nginx.conf:42`, `packages/web/src/App.tsx`, and `README.md`.',
        '',
        'Linked [nginx.conf](/etc/nginx/nginx.conf:42) and [App.tsx](packages/web/src/App.tsx).',
      ].join('\n')
      await withMountedRoot(
        e(HostStoreProviders, { value: store }, e(MarkdownView, { text, conversationId: 31, streaming: false })),
        async ({ host }) => {
          const codeEls = [...host.querySelectorAll('code')]
          assert.deepEqual(
            codeEls.map((el) => el.textContent),
            ['~/.config/app.toml', '/etc/nginx/nginx.conf:42', 'packages/web/src/App.tsx', 'README.md'],
          )
          for (const el of codeEls) assert.ok(el.closest('button') === null)
          const linkButtons = [...host.querySelectorAll<HTMLButtonElement>('button.attachment-chip')]
          assert.deepEqual(linkButtons.map((b) => b.textContent), ['nginx.conf', 'App.tsx'])
          await clickAndFlush(linkButtons[0])
          assert.deepEqual(
            opened,
            [{ kind: 'workspace-file', conversationId: 31, path: '/etc/nginx/nginx.conf', startLine: 42 }],
          )
        },
      )
    })
  })

  test('prefetch-then-open toasts in place on 404 without opening error tab, and reuses prefetched blob once on success with Outside cwd badge', async () => {
    const notices: Array<{ level: string; title: string; body?: string }> = []
    const { store, opened } = makeStoreWithSpy([conv(32, '/repo', { nodeId: 'mac-mini' })])
    ;(
      store.actions as unknown as {
        pushNotice: (n: { level: string; title: string; body?: string }) => void
      }
    ).pushNotice = (n) => {
      notices.push(n)
    }

    await withFilePreviewFetch(
      async () => {
        await withMountedRoot(
          e(
            HostStoreProviders,
            { value: store },
            e(MarkdownView, { text: 'Check [missing.toml](~/.config/missing.toml)', conversationId: 32 }),
          ),
          async ({ host }) => {
            await clickAndFlush(host.querySelector<HTMLButtonElement>('button.attachment-chip'))
            assert.equal(opened.length, 0)
            assert.equal(notices.length, 1)
            assert.equal(notices[0]!.level, 'error')
            assert.match(notices[0]!.body ?? '', /missing\.toml/)
          },
        )
      },
      async () => jsonOk({ error: { code: 'file_not_found', message: 'file not found: ~/.config/missing.toml' } }, 404),
    )

    await withObjectUrlShim(async () => {
      await withFilePreviewFetch(
        async (calls) => {
          await withMountedRoot(
            e(
              HostStoreProviders,
              { value: store },
              e(MarkdownView, { text: 'Edit [app.toml](~/.config/app.toml)', conversationId: 32 }),
            ),
            async ({ host }) => {
              await clickAndFlush(host.querySelector<HTMLButtonElement>('button.attachment-chip'))
              assert.equal(calls.length, 1)
              assert.deepEqual(
                opened,
                [{ kind: 'workspace-file', conversationId: 32, path: '/Users/me/.config/app.toml' }],
              )
              await withMountedRoot(
                previewModalEl(
                  store,
                  { conversationId: 32, path: '/Users/me/.config/app.toml', onClose: () => {}, inline: true },
                ),
                async () => {
                  await flush()
                  assert.equal(calls.length, 1)
                  const bodyText = document.body.textContent ?? ''
                  assert.match(bodyText, /port = 8080/)
                  assert.match(bodyText, /mac-mini/)
                  assert.match(bodyText, /Outside cwd|工作区外/)
                },
              )
            },
          )
        },
        async () =>
          new Response(new Blob(['port = 8080\n'], { type: 'text/plain; charset=utf-8' }), {
            status: 200,
            headers: {
              'x-helmx-resolved-path': encodeURIComponent('/Users/me/.config/app.toml'),
              'x-helmx-inside-cwd': '0',
            },
          }),
      )
    })
  })

  test('renders turn-level modified files bar on AssistantTurnView', async () => {
    const editStep = (
      key: string,
      path: string,
      rows: Array<Record<string,
      unknown>>,
      addedLines: number,
      removedLines: number,
      firstChangedLine: number,
    ) => ({
      kind: 'tool' as const,
      tool: {
        key,
        toolName: 'edit',
        status: 'done' as const,
        isError: false,
        input: { path },
        presentationMeta: {
          path,
          nodeId: 'local',
          replaced: true,
          diff: { rows, addedLines, removedLines, firstChangedLine, truncated: false },
        },
      },
    })
    const writeStep = (key: string, path: string, content: string, status: 'done' | 'running' | 'error' = 'done') => ({
      kind: 'tool' as const,
      tool: { key, toolName: 'write', status, isError: status === 'error', input: { path, content } },
    })

    await withFilePreviewFetch(async () => {
      const conversation = conv(40, '/repo')
      const { store, opened } = makeStoreWithSpy([conversation])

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
              editStep(
                't-edit',
                '/etc/nginx/nginx.conf',
                [{ kind: 'add', newLine: 18, text: 'listen 8080;' }],
                2,
                1,
                18,
              ),
              writeStep('t-running', 'pending.ts', 'x', 'running'),
              writeStep('t-failed', 'failed.ts', 'x', 'error'),
            ],
          },
          { kind: 'text' as const, key: 'txt-1', text: 'Done updating config.' },
        ],
      }

      const extracted = extractTurnTouchedFiles(turn, { conversationId: 40, conversationCwd: '/repo' })
      assert.equal(extracted.length, 1)
      assert.equal(extracted[0]!.path, '/etc/nginx/nginx.conf')
      assert.equal(extracted[0]!.outsideCwd, true)
      assert.equal(extracted[0]!.startLine, 18)
      assert.equal(extracted[0]!.edits?.length, 1)

      await withMountedRoot(
        e(
          HostStoreProviders,
          { value: store },
          e(AssistantTurnView, { turn, conversation, onForkFromHere: async () => {} }),
        ),
        async ({ host }) => {
          const chip = host.querySelector<HTMLButtonElement>('button.turn-touched-file-chip')!
          assert.ok(chip !== null && !chip.querySelector('svg')!.classList.contains('lucide-circle'))
          assert.match(chip.textContent ?? '', /nginx\/nginx\.conf/)
          assert.match(chip.textContent ?? '', /\+2/)
          assert.equal(chip.getAttribute('aria-expanded'), 'false')

          await clickAndFlush(chip)
          assert.equal(opened.length, 0)
          assert.equal(chip.getAttribute('aria-expanded'), 'true')
          const diffPanel = host.querySelector<HTMLElement>('.turn-touched-diff-panel')!
          assert.match(diffPanel.textContent ?? '', /listen 8080;/)
          assert.ok(diffPanel.querySelector('.trace-diff') !== null)

          await clickAndFlush(buttonByText(diffPanel, /Open file|打开完整文件/))
          assert.deepEqual(
            opened,
            [{ kind: 'workspace-file', conversationId: 40, path: '/etc/nginx/nginx.conf', startLine: 18 }],
          )

          await clickAndFlush(chip)
          assert.ok(host.querySelector('.turn-touched-diff-panel') === null)
        },
      )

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
              editStep(
                't-e1',
                'src/alpha.ts',
                [{ kind: 'remove', oldLine: 2, text: 'const a = 1' }, { kind: 'add', newLine: 2, text: 'const a = 2' }],
                1,
                1,
                2,
              ),
              editStep('t-e2', 'src/alpha.ts', [{ kind: 'add', newLine: 10, text: 'export const b = 3' }], 1, 0, 10),
              editStep('t-e3', 'src/beta.ts', [{ kind: 'add', newLine: 1, text: 'export const beta = true' }], 1, 0, 1),
              writeStep('t-w1', 'docs/new.md', '# Title\nbody\n'),
              writeStep('t-w2', 'src/beta.ts', 'export const beta = "rewritten"\n'),
            ],
          },
          { kind: 'text' as const, key: 'txt-multi', text: 'Updated files.' },
        ],
      }

      const multiExtracted = extractTurnTouchedFiles(multiTurn, { conversationId: 40, conversationCwd: '/repo' })
      assert.equal(multiExtracted.length, 3)
      assert.equal(multiExtracted[0]!.path, 'src/alpha.ts')
      assert.equal(multiExtracted[0]!.edits?.length, 2)
      assert.equal(multiExtracted[1]!.path, 'src/beta.ts')
      assert.equal(multiExtracted[1]!.kind, 'write')
      assert.equal(multiExtracted[1]!.edits, undefined)
      assert.equal(multiExtracted[2]!.path, 'docs/new.md')
      assert.equal(multiExtracted[2]!.kind, 'write')

      await withMountedRoot(
        e(
          HostStoreProviders,
          { value: store },
          e(AssistantTurnView, { turn: multiTurn, conversation, onForkFromHere: async () => {} }),
        ),
        async ({ host }) => {
          const chips = [...host.querySelectorAll<HTMLButtonElement>('button.turn-touched-file-chip')]
          assert.equal(chips.length, 3)
          await clickAndFlush(chips[0])
          const panel = host.querySelector<HTMLElement>('.turn-touched-diff-panel')!
          assert.equal(panel.querySelectorAll('.turn-touched-diff-step').length, 2)
          assert.match(panel.textContent ?? '', /const a = 2/)
          assert.match(panel.textContent ?? '', /export const b = 3/)

          await clickAndFlush(chips[2])
          assert.deepEqual(opened, [{ kind: 'workspace-file', conversationId: 40, path: 'docs/new.md' }])
        },
      )
    })
  })
})
