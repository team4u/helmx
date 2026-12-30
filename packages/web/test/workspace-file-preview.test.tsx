import './helpers/register-happy-dom.js'
import { PreviewShell } from '../src/conversation/PreviewShell.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { workspaceBinding, type ConversationSummary } from '@helmx/protocol'
import { deferred } from '@helmx/test-kit'
import { ModalDialog, MobilePreviewBar, MobilePreviewProvider } from '@helmx/ui'
import type { ActiveModal } from '../src/lib/types.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'
import { setStoredToken } from '../src/lib/api.js'
import { actClick, actEvent, actKey, actType, buttonByText, ensureHappyDom, flushMacrotask, makeRect, mockMatchMedia, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'
import { getByRole, openMenuAndClick, queryByRole } from './helpers/dom-interactions.js'
import { jsonOk, withFetchStub, withPreviewFetch } from './helpers/fetch-stub.js'
import { makeConversation, makeTestStore, stubStoreActions } from './helpers/fixtures.js'

ensureHappyDom()

const { MarkdownView } = await import('../src/conversation/MarkdownView.js')
const { AssistantFixture: AssistantTurnView } = await import('./helpers/timeline-fixture.js')
const { parseWorkspaceFileRef } = await import('../src/conversation/workspace-file-url.js')
const { extractTurnTouchedFiles } = await import('../src/conversation/turn-touched-files.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { TurnTouchedFilesBar } = await import('../src/conversation/TurnTouchedFilesBar.js')
const { useActiveModal } = await import('../src/lib/store-context.js')

const e = React.createElement
const conv = (id: number, cwd: string, extra: Partial<Pick<ConversationSummary, 'nodeId' | 'parentConversationId' | 'status' | 'updatedAt' | 'completionSeq'>> = {}) =>
  makeConversation(id, { title: `Conv ${id}`, cwd, ...extra })

async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await flushMacrotask(0)
}
const clickAndFlush = async (el: Element | null | undefined, init?: MouseEventInit) => { await actClick(el, init); await flush() }
/** 「刷新文件」是次级操作，收在预览工具条/头部的「更多」菜单里；复制、引用、下载保持内联。 */
const refreshViaMenu = async () => { await openMenuAndClick(document.querySelector('button.preview-more-trigger'), 'Refresh file'); await flush() }

afterEach(() => {
  setStoredToken(null)
  for (const node of [...document.body.children]) if (node.tagName !== 'SCRIPT' && node.tagName !== 'STYLE') node.remove()
})

async function withFilePreviewFetch<T>(
  fn: (calls: Array<{ url: string; scope: string | null }>) => Promise<T>,
  handler?: (url: string, headers: Headers) => Response | Promise<Response>,
): Promise<T> {
  const calls: Array<{ url: string; scope: string | null }> = []
  return withPreviewFetch(async (input, init) => {
    const url = String(input)
    const headers = new Headers(init?.headers)
    calls.push({ url, scope: headers.get('x-helmx-file-scope') })
    return handler ? handler(url, headers) : new Response(new Blob(['ok\n'], { type: 'text/plain; charset=utf-8' }), { status: 200 })
  }, () => fn(calls))
}

async function withObjectUrlShim<T>(fn: (shim: { active: () => string[]; created: () => string[] }) => Promise<T>): Promise<T> {
  const { createObjectURL: origCreate, revokeObjectURL: origRevoke } = URL
  const created: string[] = []
  const live = new Set<string>()
  let seq = 0
  URL.createObjectURL = (() => { const url = `blob:ws-test-${++seq}`; created.push(url); live.add(url); return url }) as typeof URL.createObjectURL
  URL.revokeObjectURL = ((url: string) => { live.delete(url) }) as typeof URL.revokeObjectURL
  try { return await fn({ active: () => [...live], created: () => [...created] }) } finally {
    URL.createObjectURL = origCreate
    URL.revokeObjectURL = origRevoke
  }
}

function makeStoreWithSpy(conversations: ConversationSummary[]) {
  const opened: ActiveModal[] = []
  const store = makeTestStore({ conversations })
  const realModal = store.actions.setActiveModal
  const realOpenFile = store.actions.openFilePreview
  stubStoreActions(store, {
    setActiveModal: (modal) => { opened.push(modal); realModal(modal) },
    openFilePreview: (opts) => {
      opened.push({ kind: 'file', conversationId: opts.conversationId, path: opts.path, ...(opts.startLine !== undefined ? { startLine: opts.startLine } : {}), ...(opts.endLine !== undefined ? { endLine: opts.endLine } : {}) })
      realOpenFile(opts)
    },
  })
  return { store, opened }
}

const previewModalEl = (store: HelmxExternalStore, { onClose, inline, ...file }: Omit<Extract<ActiveModal, { kind: 'file' }>, 'kind'> & { onClose: () => void; inline: boolean }) =>
  e(HostStoreProviders, { value: store }, e(PreviewShell, { target: { kind: 'file', ...file }, modal: { onClose, inline } }))

describe('MarkdownView workspace file links and inline images', () => {
  test.each([{ cwd: '/other' }, { nodeId: 'remote' }])('a verified file cannot open under a changed workspace %j', async change => {
    const { openWorkspaceFileVerified } = await import('../src/conversation/preview-blob-hooks.js')
    const { store, opened } = makeStoreWithSpy([conv(11, '/repo')])
    const pending = deferred<Response>()
    try {
      await withFilePreviewFetch(async () => {
        const opening = openWorkspaceFileVerified(store, { conversationId: 11, path: 'same.md', mode: 'pinned' })
        store.updateLive(state => ({ ...state, conversations: state.conversations.map(item => ({ ...item, ...change })) }))
        pending.resolve(new Response('previous workspace'))
        assert.equal(await opening, false)
        assert.deepEqual(opened, [])
        assert.equal(store.getNotices().length, 1)
      }, () => pending.promise)
    } finally { store.dispose() }
  })

  test('bound previews retain the original workspace and revision across navigation and stop on a node switch', async () => {
    const { openWorkspaceFileVerified } = await import('../src/conversation/preview-blob-hooks.js')
    const source = conv(11, '/repo', { nodeId: 'north' })
    const { store, opened } = makeStoreWithSpy([source])
    const file = { conversationId: 11, path: 'same.md#L1', binding: workspaceBinding(source), startLine: 2, expectedRevision: '1'.repeat(64) }
    try {
      await withObjectUrlShim(() => withFilePreviewFetch(async calls => {
        assert.equal(await openWorkspaceFileVerified(store, { ...file, expectedRevision: '2'.repeat(64) }), false)
        assert.equal(opened.length, 0)
        assert.ok(await openWorkspaceFileVerified(store, file))
        assert.deepEqual(store.getNavSlice().activeModal, { kind: 'file', ...file })
        await withMountedRoot(previewModalEl(store, { ...file, inline: true, onClose() {} }), async () => {
          await flush()
          assert.ok(calls.every(({ url, scope }) => !scope && new URL(url, 'https://example.org').searchParams.get('expectedWorkspace') === file.binding))
          const count = calls.length
          await act(async () => store.updateLive(state => ({ ...state, conversations: [{ ...source, nodeId: 'south' }] })))
          await flush()
          assert.equal(await openWorkspaceFileVerified(store, file), false)
          assert.equal(calls.length, count)
          assert.doesNotMatch(document.body.textContent!, /original content/)
        })
      }, () => new Response('original content', { headers: { 'x-helmx-file-revision': file.expectedRevision, 'content-type': 'text/plain' } })))
    } finally { store.dispose() }
  })

  test('a sparse directory invalidates an open when its retained node changes', async () => {
    const { openWorkspaceFileVerified } = await import('../src/conversation/preview-blob-hooks.js')
    const { store, opened } = makeStoreWithSpy([])
    const cache = store.requestActions.conversationSummaries
    const watermark = { bootId: 'boot', seq: 7 }
    store.observeConversationSnapshot({ ...watermark, conversationCoverage: 'sparse' }, [])
    const pending = deferred<Response>()
    let nodeId = 'north'
    await withFetchStub(async input => String(input).includes('/files/content') ? pending.promise :
      jsonOk({ conversations: [conv(11, '/repo', { nodeId })], watermark }), async () => {
      const release = cache.subscribeConversationSummaryState(11, () => {})
      try {
        await waitForCondition(() => cache.getConversationSummaryState(11)?.summary?.nodeId === 'north')
        const opening = openWorkspaceFileVerified(store, { conversationId: 11, path: 'same.md' })
        nodeId = 'south'
        cache.reloadConversationSummary(11)
        await waitForCondition(() => cache.getConversationSummaryState(11)?.summary?.nodeId === 'south')
        assert.equal(store.getConversationSummary(11), undefined)
        pending.resolve(new Response('north'))
        assert.equal(await opening, false)
        assert.deepEqual(opened, [])
        assert.equal(store.getNotices().length, 1)
      } finally { release(); store.dispose() }
    })
  })

  test('a verified reopen updates the mounted reader once and never substitutes for its next refresh', async () => {
    const { openWorkspaceFileVerified } = await import('../src/conversation/preview-blob-hooks.js')
    const store = makeTestStore({ conversations: [conv(11, '/repo')] })
    const file = { conversationId: 11, path: 'same.md' }
    let version = 0
    await withObjectUrlShim(() => withFilePreviewFetch(async calls => {
      await withMountedRoot(previewModalEl(store, { ...file, inline: true, onClose() {} }), async () => {
        await flush()
        assert.match(document.body.textContent!, /revision 1/)
        await act(async () => { assert.ok(await openWorkspaceFileVerified(store, file)) })
        await flush()
        assert.match(document.body.textContent!, /revision 2/)
        await refreshViaMenu()
        assert.equal(calls.length, 3)
        assert.match(document.body.textContent!, /revision 3/)
      })
    }, () => new Response(`revision ${++version}`, { headers: { 'content-type': 'text/markdown' } })))
  })

  test('verified opens share cancellation across sources and ignore hidden or deleted owners', async () => {
    const { openWorkspaceFileVerified } = await import('../src/conversation/preview-blob-hooks.js')
    const store = makeTestStore({ conversations: [conv(1, '/repo')] })
    const slow = deferred<Response>()
    const removed = deferred<Response>()
    try {
      await withFilePreviewFetch(async () => {
        const first = openWorkspaceFileVerified(store, { conversationId: 1, path: 'slow.md' })
        store.actions.openArtifactPreview({ artifactId: 'report', conversationId: 1 })
        slow.resolve(new Response('late'))
        assert.equal(await first, false)
        const source = document.createElement('button')
        document.body.append(source)
        const hidden = openWorkspaceFileVerified(store, { conversationId: 1, path: 'hidden.md', source })
        source.hidden = true
        assert.equal(await hidden, false)
        source.remove()
        const last = openWorkspaceFileVerified(store, { conversationId: 1, path: 'removed.md' })
        store.observeConversationDeletion(1, 10)
        removed.resolve(new Response('deleted'))
        assert.equal(await last, false)
        assert.deepEqual(store.getActiveModal(), { kind: 'artifact', artifactId: 'report', conversationId: 1 })
        assert.equal(store.getNotices().length, 0)
      }, url => url.includes('slow.md') ? slow.promise : url.includes('removed.md') ? removed.promise : new Response('hidden'))
    } finally { store.dispose() }
  })

  test('relative links keep the reader in place on failure and only the latest visible request opens a preview', async () => {
    const { store, opened } = makeStoreWithSpy([conv(1, '/repo'), conv(2, '/other')])
    const slow = deferred<Response>()
    const leaving = deferred<Response>()
    const ok = () => new Response(new Blob(['ok'], { type: 'text/markdown' }))
    await withFilePreviewFetch(async (calls) => {
      const text = '[Outside](../../outside.md) [Missing](./missing.md) [First](./slow.md) [Second](./guide.md#L3) [Leaving](./leaving.md) [Web](https://example.com/)'
      await withMountedRoot(e(HostStoreProviders, { value: store }, e(MarkdownView, { text, conversationId: 1, workspaceBaseDir: 'docs' })), async ({ host }) => {
        const chip = (label: string) => queryByRole(host, 'button', { name: label, exact: true, selector: 'button.attachment-chip' })
        const origin = store.getNavSlice()
        const outside = host.querySelector('a[data-helmx-link-target="../../outside.md"]')
        assert.ok(outside && !outside.hasAttribute('href') && host.querySelector('a[href="https://example.com/"]')?.getAttribute('target') === '_blank')
        await actKey(outside, 'Enter')
        await clickAndFlush(chip('Missing'))
        assert.deepEqual(store.getNotices().map(({ title, body }) => [title, body]), [
          ['Cannot resolve file path', '../../outside.md'], ['File not found', 'docs/missing.md'],
        ])
        assert.ok(opened.length === 0 && calls.length === 1 && store.getNavSlice() === origin)

        await actClick(chip('First'))
        assert.equal(chip('First')?.getAttribute('aria-busy'), 'true')
        await clickAndFlush(chip('Second'))
        slow.resolve(ok())
        await flush()
        assert.deepEqual(opened, [{ kind: 'file', conversationId: 1, path: 'docs/guide.md', startLine: 3 }])
        assert.equal(chip('First')?.getAttribute('aria-busy'), null)

        await actClick(chip('Leaving'))
        await act(async () => store.actions.openTarget('conversation:2'))
        leaving.resolve(ok())
        await flush()
        assert.equal(opened.length, 1)
      })
    }, async (url) => {
      const path = new URL(url, 'http://localhost').searchParams.get('path')
      if (path === 'docs/missing.md') return jsonOk({ error: { code: 'file_not_found', message: 'file not found' } }, 404)
      if (path === 'docs/slow.md') return slow.promise
      if (path === 'docs/leaving.md') return leaving.promise
      return ok()
    })
  })
  test('relative, absolute (inside/outside cwd), worktree sibling, colon/file:///Windows, CommonMark <path>, and inline-code vs link boundary', async () => {
    await withFilePreviewFetch(async (calls) => {
      const { store, opened } = makeStoreWithSpy([
        conv(1, '/root/code/helm'),
        conv(2, '/root/code/.helmx-worktrees/helm-bbcc88d1', { parentConversationId: 1 }),
        conv(3, '/root/code/helm', { parentConversationId: 1 }),
        conv(99, '/root/code/.helmx-worktrees/helm-other'),
        conv(12, '/repo'),
        conv(15, '/root/code/helm'),
        conv(21, '/repo'),
        conv(22, 'C:\\repo'),
        conv(30, '/repo'),
        conv(31, '/repo'),
      ])

      type Preview = Extract<ActiveModal, { kind: 'file' }>
      async function checkLinks(conversationId: number, text: string, expected: Omit<Preview, 'kind'>[], options: {
        firstLabel?: RegExp; external?: RegExp; firstOnly?: boolean
      } = {}) {
        opened.length = 0
        await withMountedRoot(e(HostStoreProviders, { value: store }, e(MarkdownView, { text, conversationId })), async ({ host }) => {
          const chips = [...host.querySelectorAll<HTMLButtonElement>('button.attachment-chip')]
          if (options.firstLabel) assert.match(chips[0]!.textContent ?? '', options.firstLabel)
          if (options.external) assert.match(host.querySelector('a')?.textContent ?? '', options.external)
          else assert.ok(host.querySelector('a') === null)
          const selected = options.firstOnly ? chips.slice(0, 1) : chips
          assert.equal(selected.length, expected.length, text)
          for (const chip of selected) await clickAndFlush(chip)
          assert.deepEqual(opened, expected.map(file => ({ kind: 'file', ...file })), text)
        })
      }

      // Relative + external link
      await checkLinks(12, 'See [App](src/App.tsx#L10-L25) and [External](github.com/foo/bar)', [
        { conversationId: 12, path: 'src/App.tsx', startLine: 10, endLine: 25 },
      ], { firstLabel: /App/, external: /External/ })
      assert.deepEqual([calls.length, calls[0]!.scope], [1, 'node'])

      // Bare absolute inside/outside cwd
      await checkLinks(15, '在 [SKILL.md](/root/code/helm/packages/plugins/src/profile/skill/SKILL.md#L12) 查看索引，外置路径 [Etc](/etc/passwd) 与 [WinOutside](C:/secret.txt)。', [
        { conversationId: 15, path: 'packages/plugins/src/profile/skill/SKILL.md', startLine: 12 },
        { conversationId: 15, path: '/etc/passwd' },
        { conversationId: 15, path: 'C:\\secret.txt' },
      ])

      // Same-tree worktree sibling resolution (from parent & from sibling)
      const wtMd = '- [conversations.ts:137](/root/code/.helmx-worktrees/helm-bbcc88d1/packages/cli/src/commands/conversations.ts:137)\n- [other.ts:12](/root/code/.helmx-worktrees/helm-other/src/other.ts:12)'
      const sibling = { conversationId: 2, path: 'packages/cli/src/commands/conversations.ts', startLine: 137 }
      await checkLinks(1, wtMd, [sibling, {
        conversationId: 1, path: '/root/code/.helmx-worktrees/helm-other/src/other.ts', startLine: 12,
      }], { firstLabel: /conversations\.ts:137/ })
      await checkLinks(3, wtMd, [sibling], { firstOnly: true })

      // Colon line ranges, file://, Windows backslash
      const changelog = { conversationId: 21, path: 'CHANGELOG.md', startLine: 3 }
      await checkLinks(21, '[CHANGELOG.md](CHANGELOG.md:3) · [v0.6.0](CHANGELOG.md:3-74) · [FileUrl](file:///repo/CHANGELOG.md:3)', [
        changelog, { ...changelog, endLine: 74 }, changelog,
      ])
      await checkLinks(22, String.raw`[WinBackslash](C:\repo\src\app.ts:7) · [WinOutside](C:\secret.txt)`, [
        { conversationId: 22, path: 'src/app.ts', startLine: 7 },
        { conversationId: 22, path: 'C:\\secret.txt' },
      ])

      // CommonMark [label](<path>) links
      await checkLinks(30, '[Space](<src/my file.ts#L10-L20>) · [Chinese](</Users/me/文档/笔记.md>) · [Home](<~/.config/my app.toml>) · [FileUri](<file:///etc/hosts>)', [
        { conversationId: 30, path: 'src/my file.ts', startLine: 10, endLine: 20 },
        { conversationId: 30, path: '/Users/me/文档/笔记.md' },
        { conversationId: 30, path: '~/.config/my app.toml' },
        { conversationId: 30, path: '/etc/hosts' },
      ])
      assert.deepEqual(parseWorkspaceFileRef('<src/my file.ts>', { conversationCwd: '/repo', scope: 'node' }), { path: 'src/my file.ts' })
      assert.deepEqual(parseWorkspaceFileRef('%3C/etc/hosts%3E', { conversationCwd: '/repo', scope: 'node' }), { path: '/etc/hosts' })

      // Inline code paths remain plain <code>, explicit Markdown links become chips
      opened.length = 0
      const inlineText = 'Mentioned `~/.config/app.toml`, `/etc/nginx/nginx.conf:42`, `packages/web/src/App.tsx`, and `README.md`.\n\nLinked [nginx.conf](/etc/nginx/nginx.conf:42) and [App.tsx](packages/web/src/App.tsx).'
      await withMountedRoot(e(HostStoreProviders, { value: store }, e(MarkdownView, { text: inlineText, conversationId: 31, streaming: false })), async ({ host }) => {
        const codeEls = [...host.querySelectorAll('code')]
        assert.deepEqual(codeEls.map((el) => el.textContent), ['~/.config/app.toml', '/etc/nginx/nginx.conf:42', 'packages/web/src/App.tsx', 'README.md'])
        for (const el of codeEls) assert.ok(el.closest('button') === null)
        const linkBtns = [...host.querySelectorAll<HTMLButtonElement>('button.attachment-chip')]
        assert.deepEqual(linkBtns.map((b) => b.textContent), ['nginx.conf', 'App.tsx'])
        await clickAndFlush(linkBtns[0])
        assert.deepEqual(opened, [{ kind: 'file', conversationId: 31, path: '/etc/nginx/nginx.conf', startLine: 42 }])
      })
    })
  })

  test('inline images (auth header, outside file:// guard, streaming tail defer), className/onLinkClick, render isolation, and unsafe scheme degradation', async () => {
    // Non-streaming relative image + outside file:// guard
    const reqs: Array<{ url: string; auth: string | null; scope: string | null }> = []
    await withObjectUrlShim(async (shim) => {
      await withFetchStub(async (input, init) => {
        const h = new Headers(init?.headers)
        reqs.push({ url: String(input), auth: h.get('Authorization'), scope: h.get('x-helmx-file-scope') })
        return new Response(new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }), { status: 200 })
      }, async () => {
        const { store, opened } = makeStoreWithSpy([conv(9, '/repo')])
        await withMountedRoot(e(HostStoreProviders, { value: store }, e(MarkdownView, { text: '![Diagram](docs/arch.png)\n\n[Outside](file:///etc/passwd)\n\n![OutsideImg](file:///etc/secret.png)', conversationId: 9, streaming: false })), async ({ host }) => {
          await flush()
          assert.deepEqual(reqs, [{ url: '/api/conversations/9/files/content?path=docs%2Farch.png&inline=1', auth: 'Bearer secret-token-42', scope: null }])
          const thumb = host.querySelector<HTMLButtonElement>('button.attachment-image-thumb')!
          assert.match(thumb.querySelector('img')?.getAttribute('src') ?? '', /^blob:ws-test-/)
          assert.ok(host.querySelector('button.attachment-chip')?.textContent === 'Outside' && !host.querySelector('a[href^="file:"]') && !host.querySelector('img[src^="file:"]'))
          await actClick(thumb)
          assert.deepEqual(opened, [{ kind: 'file', conversationId: 9, path: 'docs/arch.png' }])
        })
        assert.equal(shim.active().length, 0)
      }, 'secret-token-42')
    })

    // Streaming tail defer
    const streamReqs: string[] = []
    await withObjectUrlShim(async () => {
      await withFetchStub(async (input) => {
        streamReqs.push(String(input))
        return new Response(new Blob([new Uint8Array([1, 2])], { type: 'image/png' }), { status: 200 })
      }, async () => {
        const store = makeTestStore({ conversations: [conv(5, '/repo')] })
        const mdEl = (streaming: boolean) => e(HostStoreProviders, { value: store }, e(MarkdownView, { text: '![Prefix](prefix.png)\n\n![Tail](tail.png)', conversationId: 5, streaming }))
        await withMountedRoot(mdEl(true), async ({ rerender }) => {
          await flush()
          assert.deepEqual(streamReqs, ['/api/conversations/5/files/content?path=prefix.png&inline=1'])
          await rerender(mdEl(false))
          await flush()
          assert.deepEqual(streamReqs, ['/api/conversations/5/files/content?path=prefix.png&inline=1', '/api/conversations/5/files/content?path=tail.png&inline=1'])
        })
      })
    })

    // className merging, hash onLinkClick, unsafe schemes & unresolved links
    const store = makeTestStore({ conversations: [conv(1, '/root/code/helm'), conv(23, '/repo')] })
    const clicked: Array<{ href: string; defaultPrevented: boolean }> = []
    await withMountedRoot(e(HostStoreProviders, { value: store }, e(MarkdownView, {
      text: 'See [#7](#swarm-post-7) and [Docs](https://example.com)', conversationId: 1, className: 'sw-panel-post-text',
      onLinkClick: (href, ev) => { if (href === '#swarm-post-7') ev.preventDefault(); clicked.push({ href, defaultPrevented: ev.defaultPrevented }) },
    })), async ({ host }) => {
      const roots = [...host.querySelectorAll('.msg-ai-body')]
      assert.ok(roots.length === 1 && roots[0]!.classList.contains('sw-panel-post-text'))
      const hashA = host.querySelector<HTMLAnchorElement>('a[href="#swarm-post-7"]')!
      assert.deepEqual([hashA.getAttribute('target'), hashA.getAttribute('rel'), host.querySelector<HTMLAnchorElement>('a[href="https://example.com"]')?.getAttribute('target')], [null, null, '_blank'])
      await actClick(hashA, {})
      assert.deepEqual(clicked, [{ href: '#swarm-post-7', defaultPrevented: true }])
    })

    await withMountedRoot(e(HostStoreProviders, { value: store }, e(MarkdownView, { text: 'See [CHANGELOG.md](CHANGELOG.md:3)' })), async ({ host }) => {
      assert.ok(!host.querySelector('a') && !host.querySelector('button.attachment-chip') && [...host.querySelectorAll('span')].some((el) => el.textContent === 'CHANGELOG.md'))
    })
    await withMountedRoot(e(HostStoreProviders, { value: store }, e(MarkdownView, { text: '[Port](EXAMPLE.ORG:8443) · [Js](javascript:alert(1)) · [Custom](custom:foo) · ![Bad](javascript:alert(1))', conversationId: 23 })), async ({ host }) => {
      assert.ok(!host.querySelector('a') && !host.querySelector('img'))
      for (const label of ['Port', 'Js', 'Custom']) assert.ok([...host.querySelectorAll('span')].some((el) => el.className === '' && el.textContent === label))
      assert.match(host.querySelector('span.attachment-chip')?.textContent ?? '', /Bad/)
    })

    // Render isolation on status/updatedAt churn vs topology change
    await withFilePreviewFetch(async () => {
      const { store: isoStore, opened } = makeStoreWithSpy([conv(1, '/root/code/helm'), conv(2, '/root/code/.helmx-worktrees/helm-bbcc88d1', { parentConversationId: 1 })])
      let renders = 0
      await withMountedRoot(
        e(HostStoreProviders, { value: isoStore }, e(React.Profiler, { id: 'md-isolation', onRender: () => { renders += 1 } }, e(MarkdownView, { text: 'New child link [foo.ts:9](/root/code/.helmx-worktrees/helm-new4/src/foo.ts:9)', conversationId: 1 }))),
        async ({ host }) => {
          assert.deepEqual([renders, host.querySelectorAll('button.attachment-chip').length], [1, 1])
          await act(async () => { isoStore.updateLive((p) => ({ ...p, conversations: p.conversations.map((c) => (c.id === 2 ? { ...c, status: 'working', updatedAt: 999_999 } : c)) })) })
          assert.equal(renders, 1)
          await act(async () => { isoStore.updateLive((p) => ({ ...p, conversations: [...p.conversations, conv(4, '/root/code/.helmx-worktrees/helm-new4', { parentConversationId: 1 })] })) })
          assert.equal(renders, 2)
          await clickAndFlush(host.querySelector<HTMLButtonElement>('button.attachment-chip'))
          assert.deepEqual(opened, [{ kind: 'file', conversationId: 4, path: 'src/foo.ts', startLine: 9 }])
        },
      )
    })
  })
})

describe('File preview & AssistantTurnView touched files', () => {
  test('ready closes the snapshot gap, overflow reloads in place and unmount cancels the watcher', async () => {
    await withObjectUrlShim(async () => {
      let reads = 0
      let closed = 0
      let connections = 0
      let send!: (text: string) => void
      await withFetchStub(async (input, init) => {
        if (String(input).includes('/files/watch')) {
          connections += 1
          assert.equal(new Headers(init?.headers).get('x-helmx-file-scope'), 'node')
          return new Response(new ReadableStream<Uint8Array>({
            start(controller) { send = (text) => controller.enqueue(new TextEncoder().encode(text)) },
            cancel() { closed += 1 },
          }), { headers: { 'content-type': 'application/x-ndjson' } })
        }
        reads += 1
        return new Response(`# Snapshot ${reads}`, { headers: { 'content-type': 'text/markdown' } })
      }, async () => {
        const store = makeTestStore({ conversations: [conv(8, '/repo')] })
        await withMountedRoot(previewModalEl(store, { conversationId: 8, path: 'docs/notes.md', onClose: () => {}, inline: true }), async () => {
          await flush()
          const body = document.querySelector<HTMLElement>('.preview-modal-body')!
          body.scrollTop = 180
          await act(async () => {
            send('{"type":"rea')
            send('dy","mode":"polling"}\n')
          })
          await waitForCondition(() => document.body.textContent?.includes('Snapshot 2') === true)
          await act(async () => send('{"type":"change"}\n{"type":"overflow"}\n'))
          await waitForCondition(() => document.body.textContent?.includes('Snapshot 3') === true)
          assert.ok(document.querySelector('.preview-modal-body') === body)
          assert.equal(body.scrollTop, 180)
          assert.equal(reads, 3)
          await act(async () => send('{"type":"error","error":{"code":"node_offline","message":"node disconnected"}}\n'))
          await flush()
          assert.ok(document.querySelector('[title*="node_offline"]'))
          await waitForCondition(() => connections === 2)
          await act(async () => send('{"type":"ready","mode":"native"}\n'))
          await waitForCondition(() => document.body.textContent?.includes('Snapshot 4') === true)
          assert.ok(document.querySelector('[title*="node_offline"]') === null)
        })
        assert.equal(closed, 2)
      })
    })
  })

  test('nested markdown links, octet-stream line highlight, error callout, Esc outline-first, and CHANGELOG source/rich toggle with outline jump', async () => {
    await withObjectUrlShim(async (shim) => {
      await withPreviewFetch(async (input) => {
        const url = String(input)
        if (url.includes('path=docs%2Fguide.md')) return new Response(new Blob(['# Guide\n\n## Section A\n\nSee [API](./api.md#L3), [Root](../README.md) and [Missing](./missing.md)'], { type: 'text/markdown' }), { status: 200, headers: { 'Content-Type': 'text/markdown; charset=utf-8' } })
        if (url.includes('path=docs%2Fapi.md') || url.includes('path=README.md')) return new Response(new Blob(['# Target\n'], { type: 'text/markdown' }), { status: 200 })
        if (url.includes('path=src%2Findex.ts')) return new Response(new Blob(['line 1\nline 2\nline 3\nline 4\n'], { type: 'application/octet-stream' }), { status: 200 })
        if (url.includes('path=docs%2Fmissing.md')) return jsonOk({ error: { code: 'not_found', message: 'Linked file missing' } }, 404)
        if (url.includes('path=missing.txt')) return jsonOk({ error: { code: 'not_found', message: 'File missing' } }, 404)
        if (url.includes('path=CHANGELOG.md')) return new Response('# Changelog\n\n## v0.6.0\n\n#\n\n#### Details\n\nRelease notes.\n', { status: 200, headers: { 'Content-Type': 'text/markdown; charset=utf-8' } })
        return new Response('not found', { status: 404 })
      }, async () => {
        // Nested relative links + Esc outline-first
        const { store, opened } = makeStoreWithSpy([conv(3, '/repo'), conv(8, '/repo')])
        let closes = 0
        await withMountedRoot(previewModalEl(store, { conversationId: 3, path: 'docs/guide.md', onClose: () => { closes += 1 }, inline: true }), async () => {
          await flush()
          assert.ok(document.querySelector('.helmx-tabs-segmented.helmx-tabs-sm') !== null)
          await clickAndFlush(getByRole(document, 'button', { name: 'API', selector: 'button.attachment-chip' }))
          await clickAndFlush(getByRole(document, 'button', { name: 'Root', selector: 'button.attachment-chip' }))
          assert.deepEqual(opened, [{ kind: 'file', conversationId: 3, path: 'docs/api.md', startLine: 3 }, { kind: 'file', conversationId: 3, path: 'README.md' }])
          await clickAndFlush(getByRole(document, 'button', { name: 'Missing', selector: 'button.attachment-chip' }))
          assert.match(document.querySelector('[role="dialog"] [role="alert"]')?.textContent ?? '', /Linked file missing/)
          assert.deepEqual([closes, opened.length, store.getNotices().length], [0, 2, 0])

          await clickAndFlush(document.querySelector<HTMLButtonElement>('button[aria-label*="Markdown outline"]'))
          assert.ok(document.querySelector('.conversation-outline-popover') !== null)
          await actKey(document, 'Escape')
          await flush()
          assert.equal(closes, 0)
          await actKey(document, 'Escape')
          await flush()
          assert.equal(closes, 1)
        })
        assert.equal(shim.active().length, 0)

        // Octet-stream highlight & 404 error callout
        await withMountedRoot(previewModalEl(store, { conversationId: 8, path: 'src/index.ts', startLine: 2, endLine: 3, onClose: () => {}, inline: true }), async () => {
          await flush()
          assert.deepEqual([...document.querySelectorAll<HTMLElement>('.code-line')].map((r) => r.dataset.highlighted), [undefined, 'true', 'true', undefined])
          assert.match(document.body.textContent ?? '', /L2-3/)
        })
        await withMountedRoot(previewModalEl(store, { conversationId: 8, path: 'missing.txt', onClose: () => {}, inline: true }), async () => {
          await flush()
          assert.match(document.querySelector('.callout-error')?.textContent ?? '', /File missing/)
        })

        // CHANGELOG with startLine=3 defaults to source view + toolbar slots + outline jump + rich switch
        await withMountedRoot(previewModalEl(store, { conversationId: 8, path: 'CHANGELOG.md', startLine: 3, onClose: () => {}, inline: true }), async () => {
          await flush()
          assert.ok(document.querySelector('.preview-modal-code') !== null && !document.querySelector('.artifact-markdown-preview') && /L3/.test(document.body.textContent ?? ''))
          const toolbar = document.querySelector<HTMLElement>('.preview-modal .helmx-modal-toolbar .helmx-pane-toolbar[role="toolbar"]')!
          const startSlot = toolbar.querySelector<HTMLElement>('.helmx-pane-toolbar-start')!
          const metaSlot = toolbar.querySelector<HTMLElement>('.helmx-pane-toolbar-meta')!
          const actionsSlot = toolbar.querySelector<HTMLElement>('.helmx-pane-toolbar-actions')!
          assert.ok(startSlot.querySelector('.helmx-tabs-segmented') && startSlot.querySelector('.conversation-outline-trigger') && /L3/.test(metaSlot.textContent ?? '') && !/L3/.test(actionsSlot.textContent ?? ''))
          assert.ok(actionsSlot.querySelector('button[aria-label="Copy"] .pane-action-label') && actionsSlot.querySelector('button[aria-label="Download"] .pane-action-label'))

          const line3 = document.querySelector<HTMLElement>('.code-line[data-line="3"]')!
          assert.deepEqual([line3.getAttribute('data-highlighted'), document.querySelector('.code-line[data-line="1"]')?.getAttribute('data-highlighted') ?? null], ['true', null])
          const srcSeg = document.querySelector<HTMLElement>('.helmx-tabs-segmented')!
          const srcOutline = document.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!
          assert.ok((srcSeg.compareDocumentPosition(srcOutline) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)

          const scrolled: HTMLElement[] = []
          const origScroll = HTMLElement.prototype.scrollIntoView
          HTMLElement.prototype.scrollIntoView = function () { scrolled.push(this) }
          const outlineRows = () => [...document.querySelectorAll<HTMLButtonElement>('.conversation-outline-item')]
          try {
            await clickAndFlush(srcOutline)
            assert.deepEqual(outlineRows().map((row) => [row.textContent, row.closest('[role=treeitem]')?.getAttribute('aria-level')]), [
              ['Changelog', '1'], ['v0.6.0', '2'], ['Details', '3'],
            ])
            const branch = outlineRows()[1]!.closest('[role=treeitem]')!
            await clickAndFlush(branch.querySelector<HTMLButtonElement>('[data-outline-toggle]'))
            assert.equal(branch.getAttribute('aria-expanded'), 'false')
            assert.equal(outlineRows().length, 2)
            const search = document.querySelector<HTMLInputElement>('.conversation-outline-popover input')!
            await actType(search, 'Details')
            assert.deepEqual(outlineRows().map((row) => row.textContent), ['Changelog', 'v0.6.0', 'Details'])
            await actType(search, '')
            assert.equal(outlineRows().length, 2)
            await clickAndFlush(branch.querySelector<HTMLButtonElement>('[data-outline-toggle]'))
            await clickAndFlush(outlineRows().find((row) => row.textContent === 'Details'))
            assert.ok(scrolled.at(-1) === document.querySelector('.code-line[data-line="7"]'))

            const richTab = getByRole<HTMLButtonElement>(document, 'tab', { name: 'Rich text' })
            await actEvent(richTab, new MouseEvent('mousedown', { button: 0, bubbles: true }))
            await clickAndFlush(richTab)
            assert.ok(document.querySelector('.artifact-markdown-preview') && !document.querySelector('.preview-modal-code') && document.querySelector('.artifact-markdown-preview h2')?.textContent === 'v0.6.0')
            const richOutline = document.querySelector<HTMLButtonElement>('.conversation-outline-trigger')!
            assert.ok((document.querySelector('.helmx-tabs-segmented')!.compareDocumentPosition(richOutline) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0)
            const body = document.querySelector<HTMLElement>('.preview-modal-body')!
            const richHeadings = [...body.querySelectorAll<HTMLElement>('[data-heading-index]:not([data-heading-index="2"])')]
            Object.defineProperties(body, { clientHeight: { get: () => 400 }, scrollHeight: { get: () => 1200 } })
            body.getBoundingClientRect = () => makeRect({ top: 60, height: 400 })
            richHeadings.forEach((heading, index) => {
              heading.getBoundingClientRect = () => makeRect({ top: 60 + [30, 680, 1090][index]! - body.scrollTop, height: 24 })
            })
            body.scrollTop = 800
            await clickAndFlush(richOutline)
            const current = () => outlineRows().filter((row) => row.getAttribute('aria-current') === 'location').map((row) => row.textContent)
            assert.deepEqual(current(), ['Details'])
            assert.equal(document.querySelectorAll('.helmx-outline-entry[data-keyboard-target]').length, 0)
            await clickAndFlush(outlineRows().find((row) => row.textContent === 'Details'))
            assert.ok(scrolled.at(-1) === body.querySelector('.artifact-markdown-preview h4'))
            body.scrollTop = 750
            await actEvent(body, new Event('scroll')); await flushMacrotask(30)
            await clickAndFlush(richOutline)
            assert.deepEqual(current(), ['Details'])
            await actEvent(body, new WheelEvent('wheel', { deltaY: -10 }))
            await actEvent(body, new Event('scroll')); await flushMacrotask(30)
            assert.deepEqual(current(), ['v0.6.0'])
          } finally { HTMLElement.prototype.scrollIntoView = origScroll }
        })
      })
    })
  })

  test('in-place refresh (turn settlement/manual/focus/visibilitychange), error stale badge, suspension and prefetch-then-open', async t => {
    // In-place refresh preserving DOM & scrollTop
    await withObjectUrlShim(async (shim) => {
      let currentContent = '# Version 1\n\nInitial body'
      let fetchCount = 0
      await withPreviewFetch(async () => {
        fetchCount += 1
        return new Response(new Blob([currentContent], { type: 'text/markdown' }), { status: 200, headers: { 'Content-Type': 'text/markdown; charset=utf-8' } })
      }, async () => {
        const store = makeTestStore({ conversations: [conv(8, '/repo', { status: 'working', completionSeq: 1 })] })
        await withMountedRoot(previewModalEl(store, { conversationId: 8, path: 'docs/notes.md', onClose: () => {}, inline: true }), async () => {
          await flush()
          const prev = document.querySelector<HTMLElement>('.artifact-markdown-preview')!
          const body = document.querySelector<HTMLElement>('.preview-modal-body')!
          assert.equal(fetchCount, 1)
          assert.match(prev.textContent ?? '', /Version 1/)
          body.scrollTop = 240

          currentContent = '# Version 2\n\nAgent updated body'
          await act(async () => { store.updateLive((p) => ({ ...p, conversations: [conv(8, '/repo', { status: 'idle', completionSeq: 2 })] })) })
          await flush()
          assert.equal(fetchCount, 2)
          assert.ok(document.querySelector('.artifact-markdown-preview') === prev && body.scrollTop === 240 && /Version 2/.test(prev.textContent ?? ''))

          const createdAfterTurn = shim.created().length
          const pBefore = prev.querySelector('p')
          await refreshViaMenu()
          assert.equal(fetchCount, 3)
          assert.ok(shim.created().length === createdAfterTurn && prev.querySelector('p') === pBefore)

          currentContent = '# Version 3\n\nLocal edit body'
          await refreshViaMenu()
          assert.equal(fetchCount, 4)
          assert.ok(document.querySelector('.artifact-markdown-preview') === prev && body.scrollTop === 240 && /Version 3/.test(prev.textContent ?? ''))

          currentContent = '# Version 4\n\nFocus updated body'
          await actEvent(window, new Event('focus')); await flush()
          assert.equal(fetchCount, 5)
          assert.ok(document.querySelector('.artifact-markdown-preview') === prev && /Version 4/.test(prev.textContent ?? ''))

          await actEvent(document, new Event('visibilitychange')); await flush()
          assert.equal(fetchCount, 5)
        })
      })
    })

    // Background failures keep the stale preview. Manual refresh reports its result in the preview.
    await withObjectUrlShim(async () => {
      let failNext = false
      let content = '# Stable Doc\n\nOriginal paragraph'
      await withPreviewFetch(async () => (failNext ? jsonOk({ error: { code: 'not_found', message: 'Temporarily missing' } }, 404) : new Response(new Blob([content], { type: 'text/markdown' }), { status: 200 })), async () => {
        const store = makeTestStore({ conversations: [conv(8, '/repo')] })
        await withMountedRoot(previewModalEl(store, { conversationId: 8, path: 'README.md', onClose: () => {}, inline: true }), async () => {
          await flush()
          assert.match(document.body.textContent ?? '', /Stable Doc/)
          failNext = true
          await actEvent(window, new Event('focus')); await flush()
          assert.ok(/Stable Doc/.test(document.body.textContent ?? '') && /Sync failed/.test(document.body.textContent ?? '') && store.getNotices().length === 0)
          await refreshViaMenu()
          assert.match(document.querySelector('[role="dialog"] [role="alert"]')?.textContent ?? '', /Temporarily missing/)
          assert.deepEqual(store.getNotices(), [])
          failNext = false
          content = '# Recovered Doc\n\nFresh content'
          await refreshViaMenu()
          assert.ok(/Recovered Doc/.test(document.body.textContent ?? '') && !/Sync failed/.test(document.body.textContent ?? ''))
          assert.equal(document.querySelector('[role="dialog"] [role="status"]')?.textContent, 'File refreshed')
        })
      })
    })

    // A successful retry learns the resolved path. It should still report against the original request.
    await withObjectUrlShim(async () => {
      const pendingDownload = deferred<Response>()
      let available = false
      let downloadStarted = false
      await withPreviewFetch(async (input) => {
        if (!String(input).includes('inline=1')) { downloadStarted = true; return pendingDownload.promise }
        return available
          ? new Response(new Blob(['# Recovered'], { type: 'text/markdown' }), {
            status: 200, headers: { 'x-helmx-resolved-path': encodeURIComponent('/repo/missing.md') },
          })
          : jsonOk({ error: { code: 'not_found', message: 'Not found' } }, 404)
      }, async () => {
        const store = makeTestStore({ conversations: [conv(8, '/repo')] })
        await withMountedRoot(previewModalEl(store, { conversationId: 8, path: 'missing.md', onClose: () => {}, inline: true }), async ({ rerender }) => {
          await waitForCondition(() => document.querySelector('.preview-modal-error-row') !== null)
          available = true
          await clickAndFlush(document.querySelector('.preview-modal-error-row button'))
          assert.equal(document.querySelector('[role="dialog"] [role="status"]')?.textContent, 'File refreshed')
          await actClick(document.querySelector('button[aria-label="Download"]'))
          assert.equal(downloadStarted, true)
          await rerender(e(React.Fragment))
          await act(async () => pendingDownload.resolve(jsonOk({ error: { code: 'io_error', message: 'Download failed late' } }, 500)))
          await waitForCondition(() => store.getNotices().length === 1)
          assert.equal(store.getNotices()[0]?.body, 'Download failed late')
        })
      })
    })

    // Suspension suppresses refresh and revalidates on restore
    await withObjectUrlShim(async () => {
      let fetches = 0
      let content = '# Initial Suspended Test'
      const subscriptions: AbortSignal[] = []
      await withFetchStub(async (input, init) => {
        if (String(input).includes('/files/watch')) {
          subscriptions.push(init!.signal!)
          return new Response(new ReadableStream<Uint8Array>(), { headers: { 'content-type': 'application/x-ndjson' } })
        }
        fetches += 1
        return new Response(new Blob([content], { type: 'text/markdown' }), { status: 200 })
      }, async () => {
        const store = makeTestStore({ conversations: [conv(8, '/repo', { status: 'working', completionSeq: 1 })] })
        const media = mockMatchMedia(query => query.includes('max-width'))
        t.onTestFinished(media.restore)
        await withMountedRoot(
          <HostStoreProviders value={store}>
            <MobilePreviewProvider>
              <MobilePreviewBar />
              <PreviewShell target={{ kind: 'file', conversationId: 8, path: 'docs/parked.md' }} modal={{ onClose() {}, inline: true }} />
            </MobilePreviewProvider>
          </HostStoreProviders>,
          async () => {
            await flush()
            assert.equal(fetches, 1)
            await clickAndFlush(document.querySelector<HTMLButtonElement>('button[aria-label="Suspend preview"]'))
            assert.deepEqual(subscriptions.map((signal) => signal.aborted), [true])
            content = '# Updated While Suspended'
            await act(async () => { window.dispatchEvent(new Event('focus')); store.updateLive((p) => ({ ...p, conversations: [conv(8, '/repo', { status: 'idle', completionSeq: 2 })] })) })
            await flush()
            assert.equal(fetches, 1)
            await clickAndFlush(document.querySelector<HTMLButtonElement>('[data-resume-preview]'))
            assert.deepEqual(subscriptions.map((signal) => signal.aborted), [true, false])
            assert.equal(fetches, 2)
            assert.match(document.body.textContent ?? '', /Updated While Suspended/)
          },
        )
        media.restore()
      })
    })

    // Prefetch-then-open: 404 toasts in place without opening tab; success reuses blob once with Outside cwd badge
    const notices: Array<{ level: string; title: string; body?: string }> = []
    const { store, opened } = makeStoreWithSpy([conv(32, '/repo', { nodeId: 'mac-mini' })])
    stubStoreActions(store, { pushNotice: ((n: { level: string; title: string; body?: string }) => { notices.push(n) }) as typeof store.actions.pushNotice })
    await withFilePreviewFetch(async () => {
      await withMountedRoot(e(HostStoreProviders, { value: store }, e(MarkdownView, { text: 'Check [missing.toml](~/.config/missing.toml)', conversationId: 32 })), async ({ host }) => {
        await clickAndFlush(host.querySelector<HTMLButtonElement>('button.attachment-chip'))
        assert.ok(opened.length === 0 && notices.length === 1 && notices[0]!.level === 'error' && /missing\.toml/.test(notices[0]!.body ?? ''))
      })
    }, async () => jsonOk({ error: { code: 'file_not_found', message: 'file not found: ~/.config/missing.toml' } }, 404))

    await withObjectUrlShim(async () => {
      await withFilePreviewFetch(async (calls) => {
        await withMountedRoot(e(HostStoreProviders, { value: store }, e(MarkdownView, { text: 'Edit [app.toml](~/.config/app.toml)', conversationId: 32 })), async ({ host }) => {
          await clickAndFlush(host.querySelector<HTMLButtonElement>('button.attachment-chip'))
          assert.equal(calls.length, 1)
          assert.deepEqual(opened, [{ kind: 'file', conversationId: 32, path: '/Users/me/.config/app.toml' }])
          await withMountedRoot(previewModalEl(store, { conversationId: 32, path: '/Users/me/.config/app.toml', onClose: () => {}, inline: true }), async () => {
            await flush()
            assert.equal(calls.length, 1)
            const txt = document.body.textContent ?? ''
            assert.ok(/port = 8080/.test(txt) && /mac-mini/.test(txt) && /Outside cwd|工作区外/.test(txt))
          })
        })
      }, async () => new Response(new Blob(['port = 8080\n'], { type: 'text/plain; charset=utf-8' }), {
        status: 200, headers: { 'x-helmx-resolved-path': encodeURIComponent('/Users/me/.config/app.toml'), 'x-helmx-inside-cwd': '0' },
      }))
    })
  })

  test('closing the host file preview restores the same Diff, scroll position and focus on desktop and in a narrow pane', async () => {
    const conversation = conv(40, '/repo')
    const file = {
      key: 'src/app.ts', conversationId: 40, path: 'src/app.ts', displayPath: 'src/app.ts', outsideCwd: false,
      kind: 'edit' as const, startLine: 3,
      edits: [{ diff: { rows: [{ kind: 'add' as const, newLine: 3, text: 'added line' }], addedLines: 1, removedLines: 0, firstChangedLine: 3, truncated: false } }],
    }
    const store = makeTestStore({ conversations: [conversation] })
    function PreviewHarness() {
      const modal = useActiveModal()
      return e(React.Fragment, null,
        e(TurnTouchedFilesBar, { files: [file], conversation }),
        modal?.kind === 'file' ? e(PreviewShell, { target: modal, modal: { onClose: () => store.actions.setActiveModal(null) } }) : null,
      )
    }

    const qFilePreview = () => document.querySelector<HTMLElement>('.preview-modal[role="dialog"]')
    await withFilePreviewFetch(async () => {
      for (const [width, selector] of [[950, '.turn-touched-viewer-modal'], [390, '.turn-touched-sheet']] as const) {
        await withMountedRoot(e(HostStoreProviders, { value: store }, e(PreviewHarness)), async ({ host }) => {
          const wrap = host.querySelector('.turn-touched-files-wrap')!
          Object.defineProperty(wrap, 'clientWidth', { value: width })
          const chip = host.querySelector('button.turn-touched-file-chip')!
          await actClick(chip)
          const diff = () => document.querySelector<HTMLElement>(selector)
          const fileButton = () => getByRole(diff()!, 'button', { name: 'Open file' })
          assert.match(diff()?.textContent ?? '', /added line/)
          if (width === 950) {
            await actClick(getByRole(diff()!, 'button', { name: 'Fullscreen' }))
            assert.ok(diff()?.classList.contains('helmx-modal-fullscreen'))
          }
          diff()!.querySelector<HTMLElement>('.turn-touched-viewer-body')!.scrollTop = 80
          await act(async () => { (fileButton() as HTMLElement).focus() })
          await actClick(fileButton())
          await waitForCondition(() => document.querySelector('.preview-modal[role="dialog"]') !== null)
          const fullFile = document.querySelector<HTMLElement>('.preview-modal[role="dialog"]')!
          assert.ok(diff() === null && fullFile.contains(document.activeElement))
          await actKey(fullFile, 'Escape')
          await waitForCondition(() => diff() !== null)
          await flushMacrotask()
          assert.match(diff()?.textContent ?? '', /added line/)
          assert.equal(diff()!.querySelector<HTMLElement>('.turn-touched-viewer-body')?.scrollTop, 80)
          if (width === 950) assert.ok(diff()?.classList.contains('helmx-modal-fullscreen'))
          assert.ok(document.activeElement === fileButton())
          await actKey(diff(), 'Escape')
          await flushMacrotask()
          assert.ok(diff() === null && document.activeElement === chip)
          await actClick(chip)
          await actClick(fileButton())
          await waitForCondition(() => qFilePreview() !== null)
          await actClick(getByRole(qFilePreview()!, 'button', { name: 'Open in workbench' }))
          assert.ok(diff() === null && qFilePreview() === null)
          assert.equal(store.getRightStage().activeKey, 'file:40:src/app.ts')
          await act(async () => store.actions.closeRightStage())
        })
      }
    })
  })

  test('renders turn-level modified files bar on AssistantTurnView (single & multi-edit/write)', async () => {
    const editStep = (key: string, path: string, rows: Array<Record<string, unknown>>, addedLines: number, removedLines: number, firstChangedLine: number) => ({
      kind: 'tool' as const, key,
      tool: { key, toolName: 'edit', status: 'done' as const, isError: false, input: { path }, presentationMeta: { path, nodeId: 'local', replaced: true, diff: { rows, addedLines, removedLines, firstChangedLine, truncated: false } } },
    })
    const writeStep = (key: string, path: string, content: string, status: 'done' | 'running' | 'error' = 'done') => ({
      kind: 'tool' as const, key, tool: { key, toolName: 'write', status, isError: status === 'error', input: { path, content } },
    })

    await withFilePreviewFetch(async () => {
      const conversation = conv(40, '/repo')
      const opened: Array<Parameters<HelmxExternalStore['actions']['openFilePreview']>[0]> = []
      const store = makeTestStore({ conversations: [conversation], actionOverrides: { openFilePreview: (request) => { if (request.mode === 'pinned') request.onPromote?.(); opened.push(request) } } })
      const turn = {
        kind: 'assistant' as const, key: 'turn-40', entryIds: [1], live: false,
        segments: [
          editStep('t-edit', '/etc/nginx/nginx.conf', [{ kind: 'add', newLine: 18, text: 'listen 8080;' }], 2, 1, 18), writeStep('t-running', 'pending.ts', 'x', 'running'), writeStep('t-failed', 'failed.ts', 'x', 'error'),
          { kind: 'text' as const, response: { state: 'settled' as const }, key: 'txt-1', text: 'Done updating config.' },
        ],
      }
      const ext = extractTurnTouchedFiles(turn, { conversationId: 40, conversationCwd: '/repo' })
      assert.deepEqual([ext.length, ext[0]!.path, ext[0]!.outsideCwd, ext[0]!.startLine, ext[0]!.edits?.length], [1, '/etc/nginx/nginx.conf', true, 18, 1])

      await withMountedRoot(e(HostStoreProviders, { value: store }, e(AssistantTurnView, { turn, conversation, onForkFromHere: async () => {} })), async ({ host }) => {
        const chip = host.querySelector<HTMLButtonElement>('button.turn-touched-file-chip')!
        assert.ok(!chip.querySelector('svg')!.classList.contains('lucide-circle') && /nginx\/nginx\.conf/.test(chip.textContent ?? '') && /\+2/.test(chip.textContent ?? '') && chip.getAttribute('aria-expanded') === 'false')
        // 单文件 chip 打开桌面居中 ModalDialog diff 预览（工作区外徽标随标题），不再内联展开
        await clickAndFlush(chip)
        assert.ok(opened.length === 0 && chip.getAttribute('aria-expanded') === 'true')
        const viewer = document.querySelector<HTMLElement>('.turn-touched-viewer-modal[role="dialog"]')!
        assert.ok(/listen 8080;/.test(viewer.textContent ?? '') && viewer.querySelector('.trace-diff') !== null)
        assert.match(viewer.querySelector('.helmx-modal-title-row')?.textContent ?? '', /Outside cwd|工作区外/)
        assert.ok(host.querySelector('.turn-touched-diff-panel') === null)
        // 普通点击「打开文件」：不传 mode，预览保持打开（宿主文件弹窗叠于其上）
        await clickAndFlush(buttonByText(viewer, /^Open file$|打开完整文件$/))
        const { onPromote, source, ...request } = opened[0]!
        assert.ok(source === buttonByText(viewer, /^Open file$|打开完整文件$/) && typeof onPromote === 'function')
        assert.deepEqual(request, { conversationId: 40, path: '/etc/nginx/nginx.conf', startLine: 18 })
        assert.ok(document.querySelector('.turn-touched-viewer-modal[role="dialog"]') !== null)
        // Ctrl 单击「打开文件」：传 mode: 'pinned' 并收起预览（焦点交由新打开的标签页，不抢回）
        await clickAndFlush(buttonByText(viewer, /^Open file$|打开完整文件$/), { ctrlKey: true })
        const { source: pinnedSource, onPromote: pinnedPromote, ...pinnedRequest } = opened[1]!
        assert.ok(pinnedSource === source && typeof pinnedPromote === 'function')
        assert.deepEqual(pinnedRequest, { conversationId: 40, path: '/etc/nginx/nginx.conf', startLine: 18, mode: 'pinned' })
        assert.ok(document.querySelector('.turn-touched-viewer-modal[role="dialog"]') === null)
        assert.equal(chip.getAttribute('aria-expanded'), 'false')
      })

      opened.length = 0
      const multiTurn = {
        kind: 'assistant' as const, key: 'turn-multi', entryIds: [2], live: false,
        segments: [
          editStep('t-e1', 'src/alpha.ts', [{ kind: 'remove', oldLine: 2, text: 'const a = 1' }, { kind: 'add', newLine: 2, text: 'const a = 2' }], 1, 1, 2),
          editStep('t-e2', 'src/alpha.ts', [{ kind: 'add', newLine: 10, text: 'export const b = 3' }], 1, 0, 10),
          editStep('t-e3', 'src/beta.ts', [{ kind: 'add', newLine: 1, text: 'export const beta = true' }], 1, 0, 1),
          writeStep('t-w1', 'docs/new.md', '# Title\nbody\n'),
          writeStep('t-w2', 'src/beta.ts', 'export const beta = "rewritten"\n'),
          { kind: 'text' as const, response: { state: 'settled' as const }, key: 'txt-multi', text: 'Updated files.' },
        ],
      }
      const mExt = extractTurnTouchedFiles(multiTurn, { conversationId: 40, conversationCwd: '/repo' })
      assert.deepEqual(mExt.map((x) => [x.path, x.kind, x.edits?.length]), [['src/alpha.ts', 'edit', 2], ['src/beta.ts', 'write', undefined], ['docs/new.md', 'write', undefined]])

      await withMountedRoot(e(HostStoreProviders, { value: store }, e(AssistantTurnView, { turn: multiTurn, conversation, onForkFromHere: async () => {} })), async ({ host }) => {
        const chips = [...host.querySelectorAll<HTMLButtonElement>('button.turn-touched-file-chip')]
        assert.equal(chips.length, 3)
        await clickAndFlush(chips[0])
        const viewer = document.querySelector<HTMLElement>('.turn-touched-viewer-modal[role="dialog"]')!
        assert.ok(viewer.querySelectorAll('.turn-touched-diff-step').length === 2 && /const a = 2/.test(viewer.textContent ?? '') && /export const b = 3/.test(viewer.textContent ?? ''))
        // 同组上一项/下一项：alpha.ts 是唯一带 diff 的文件（beta.ts 被 write 覆盖、docs/new.md 为写入），不显示翻页控件
        assert.ok(viewer.querySelector('.turn-touched-viewer-pos') === null)
        await actClick(viewer.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!)
        await flush()
        assert.ok(document.querySelector('.turn-touched-viewer-modal[role="dialog"]') === null)
        // 无 diff 的写入文件 chip：普通点击不传 mode，Shift 单击固定为 mode: 'pinned'
        await clickAndFlush(chips[2])
        assert.ok(opened[0]?.source === chips[2])
        assert.deepEqual(opened.map(({ source: _source, ...request }) => request), [{ conversationId: 40, path: 'docs/new.md' }])
        await clickAndFlush(chips[2], { shiftKey: true })
        assert.deepEqual(opened[1], { conversationId: 40, path: 'docs/new.md', mode: 'pinned', source: chips[2] })
      })
    })
  })
})

test('HTML file preview checks actual asset paths within the workspace, stops on file replacement and honors line links', async () => {
  const { store } = makeStoreWithSpy([conv(8, '/repo')])
  const source = '<a href="child.html">Go</a><img src="assets/logo.png"><img src="bad.png"><script src="../bad.js"></script>\n<h1>First</h1>'
  let page = source
  await withObjectUrlShim(() => withFilePreviewFetch(async calls => {
    const modal = (startLine?: number) => previewModalEl(store, { conversationId: 8, path: 'site/index.html', startLine, onClose: () => {}, inline: true })
    await withMountedRoot(modal(), async ({ rerender }) => {
      const run = () => document.querySelector<HTMLButtonElement>('button[aria-label="Run JavaScript"]')
      await waitForCondition(() => !!run() && !run()?.disabled)
      assert.ok(document.querySelector('.html-preview-stage iframe'))
      const warning = document.querySelector('.callout-warn')?.textContent ?? ''
      assert.ok(warning.includes('bad.png') && warning.includes('../bad.js') && !warning.includes('logo.png'))
      assert.ok(calls.some(({ url, scope }) => url.includes('assets%2Flogo.png') && scope === null &&
        new URL(url, 'http://test').searchParams.get('expectedResolvedPath') === '/repo/site/assets/logo.png'))
      assert.ok(!calls.some(({ url }) => url.includes('bad.js')))
      await actClick(run())
      assert.ok(document.querySelector('button[aria-label="Stop JavaScript"]'))
      page = source.replace('First', 'Changed')
      await refreshViaMenu()
      await waitForCondition(() => !!run() && !run()?.disabled)
      await actClick(run())
      await openMenuAndClick(document.querySelector('button[aria-label="Switch page"]'), 'child.html')
      await waitForCondition(() => !!run() && !run()?.disabled && !!document.querySelector('iframe[title="child.html"]'))
      const assetCount = () => calls.filter(({ url }) => url.includes('child.png')).length
      assert.equal(assetCount(), 1)
      const { clickTab } = await import('./helpers/preview.js')
      await clickTab(document, 'Source')
      await waitForCondition(() => !!document.querySelector('.preview-modal-code')?.textContent?.includes('Child page'))
      assert.equal(assetCount(), 1)
      await rerender(modal(2))
      await waitForCondition(() => !!document.querySelector('.preview-modal-code [data-line="2"][data-highlighted="true"]'))
      assert.ok(!document.querySelector('iframe') && document.querySelector('.preview-modal-code')?.textContent?.includes('Changed'))
    })
  }, url => {
    const path = new URL(url, 'http://test').searchParams.get('path')!
    return new Response(path.endsWith('child.html') ? '<p>Child page</p><img src="child.png">' : path.endsWith('.html') ? page : 'image', { headers: {
      'content-type': path.endsWith('.html') ? 'text/html' : 'text/css', 'x-helmx-inside-cwd': '1',
      'x-helmx-workspace-path': encodeURIComponent(path.endsWith('bad.png') ? 'other/hidden.png' : path),
      'x-helmx-resolved-path': encodeURIComponent(`/repo/${path}`),
    } })
  }))
})

test('artifact links in one answer share its document sequence without duplicates or links from other messages', async () => {
  const { store } = makeStoreWithSpy([conv(1, '/repo')])
  let group: readonly string[] | undefined
  stubStoreActions(store, { openArtifactPreview: opts => { group = opts.siblings } })
  await withMountedRoot(e(HostStoreProviders, { value: store },
    e(MarkdownView, { conversationId: 1, text: '[A](artifact:first) [B](artifact:second) [Again](artifact:first)' }),
    e(MarkdownView, { conversationId: 1, text: '[C](artifact:third)' })), async ({ host }) => {
    await actClick(host.querySelectorAll('button.attachment-chip')[1])
    assert.deepEqual(group, ['first', 'second'])
  })
})

test('a suspended reader resumes at the user’s scroll offset without repeating its initial line jump', async t => {
  const store = makeTestStore({ conversations: [conv(8, '/repo')] })
  t.onTestFinished(mockMatchMedia(query => query.includes('max-width')).restore)
  const original = HTMLElement.prototype.scrollIntoView
  let jumps = 0
  HTMLElement.prototype.scrollIntoView = function () { if (this.dataset.line === '3') jumps++ }
  t.onTestFinished(() => { HTMLElement.prototype.scrollIntoView = original })
  await withObjectUrlShim(() => withPreviewFetch(async () => new Response('line\n'.repeat(100), { headers: { 'content-type': 'text/plain' } }), () => withMountedRoot(
    <HostStoreProviders value={store}>
      <MobilePreviewProvider>
        <MobilePreviewBar />
        <PreviewShell target={{ kind: 'file', conversationId: 8, path: 'lines.txt', startLine: 3 }} modal={{ onClose() {}, inline: true }} />
      </MobilePreviewProvider>
    </HostStoreProviders>, async () => {
      await waitForCondition(() => jumps > 0)
      const body = document.querySelector<HTMLElement>('.preview-modal-body')!
      body.scrollTop = 321
      await actEvent(body, new Event('scroll'))
      await clickAndFlush(document.querySelector('[aria-label="Suspend preview"]'))
      await clickAndFlush(document.querySelector('[data-resume-preview]'))
      assert.equal(jumps, 1)
      assert.equal(body.scrollTop, 321)
    },
  )))
})

test('HTML previews lose script authorization on suspension and cancel pending assets on page hide', async t => {
  const store = makeTestStore({ conversations: [conv(8, '/repo')] })
  t.onTestFinished(mockMatchMedia(query => query.includes('max-width')).restore)
  const assets: AbortSignal[] = []
  function PreviewWithCover() {
    const [open, setOpen] = React.useState(false)
    return <MobilePreviewProvider>
      <MobilePreviewBar />
      <PreviewShell target={{ kind: 'file', conversationId: 8, path: 'page.html' }} modal={{ onClose() {}, inline: true }} />
      <button type="button" onClick={() => setOpen(true)}>Cover reader</button>
      <ModalDialog open={open} title="Help" size="fullscreen" onClose={() => setOpen(false)} inline>Help</ModalDialog>
    </MobilePreviewProvider>
  }
  await withObjectUrlShim(() => withPreviewFetch(async (input, init) => {
    const path = new URL(String(input), 'http://test').searchParams.get('path')!
    const asset = path.endsWith('image.png')
    if (asset) {
      assets.push(init!.signal!)
      if (assets.length === 2) return new Promise((_, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('cancelled'))))
    }
    return new Response(asset ? 'image' : '<img src="image.png"><p>Preview</p>', { headers: {
      'content-type': asset ? 'image/png' : 'text/html', 'x-helmx-inside-cwd': '1',
      'x-helmx-workspace-path': encodeURIComponent(path), 'x-helmx-resolved-path': encodeURIComponent(`/repo/${path}`),
    } })
  }, () => withMountedRoot(
    <HostStoreProviders value={store}>
      <PreviewWithCover />
    </HostStoreProviders>, async () => {
      const run = () => document.querySelector<HTMLButtonElement>('button[aria-label="Run JavaScript"]')
      await waitForCondition(() => !!run() && !run()?.disabled)
      await actClick(run())
      assert.ok(document.querySelector('button[aria-label="Stop JavaScript"]'))
      await actClick(buttonByText(document.body, 'Cover reader'))
      assert.ok(!document.querySelector('button[aria-label="Stop JavaScript"]'))
      await actClick(document.querySelector('.helmx-modal-fullscreen button[aria-label="Close"]'))
      await actClick(run())
      assert.ok(document.querySelector('button[aria-label="Stop JavaScript"]'))
      await actClick(document.querySelector('[aria-label="Suspend preview"]'))
      assert.ok(!document.querySelector('.html-preview-stage iframe'))
      await actClick(document.querySelector('[data-resume-preview]'))
      await waitForCondition(() => assets.length === 2)
      assert.ok(run())
      await act(async () => { window.dispatchEvent(new Event('pagehide')) })
      assert.ok(assets[1]!.aborted)
      await act(async () => { window.dispatchEvent(new Event('pageshow')) })
      await waitForCondition(() => !!run() && !run()?.disabled)
      assert.ok(document.querySelector('.html-preview-stage iframe'))
    },
  )))
})
