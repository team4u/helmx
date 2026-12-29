/**
 * Real host `MarkdownView` + `HelmxExternalStore` DOM tests for declarative navigation target links.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { act, createElement as e } from 'react'
import type { PluginSummary, PluginUiContribution } from '@helmx/protocol/browser'
import { actClick, actKey, mockMatchMedia, waitForCondition } from './helpers/dom-harness.js'
import { makeAssistantEntry, makeConversation, makePlugin, makeUserEntry } from './helpers/fixtures.js'
import { withStoreRoot } from './helpers/host-store.js'
import { disposeTestStores, makeTestStore } from './helpers/store.js'

const { MarkdownView } = await import('../src/conversation/MarkdownView.js')
const { NoteMarkdownView } = await import('../../plugins/src/notes/client/NoteMarkdownView.js')
const { parseLocationHash } = await import('../src/lib/url-hash-model.js')
const { resolveTargetString } = await import('../src/lib/types.js')

const notesCatalog = (): { plugins: PluginSummary[]; uiContributions: PluginUiContribution[] } => ({
  plugins: [makePlugin({ id: 'builtin:notes', name: 'Notes', enabled: true })],
  uiContributions: [
    { pluginId: 'builtin:notes', surface: 'sidebar.item', spec: { id: 'notes-library', label: 'Notes Library', icon: 'notebook-pen', target: 'screen:builtin:notes/library' } },
    { pluginId: 'builtin:notes', surface: 'screen', spec: { id: 'library', label: 'Notes Library', icon: 'notebook-pen', workspaceTabs: { keyParams: ['vault', 'path'], requiredKeyParams: ['path'], itemIcon: 'file-text', titleParam: 'path' } } },
  ],
})

afterEach(() => disposeTestStores())

describe('MarkdownView declarative navigation target links', () => {
  test('inline chips fill missing spaces visually without editing the text or ordinary links', async () => {
    const link = '[会话](conversation:42)'
    const gaps = [['', ''], ['', ' '], [' ', ''], [' ', ' ']] as const
    const text = [
      ...gaps.map(([left, right]) => `给${left}${link}${right}处理`),
      `（${link}），[产物](artifact:report)。`,
      `${link}[文件](./readme.md)`,
      '看[外链](https://example.com)和[内链](agent:notes)结束',
    ].join('\n\n')
    const view = (streaming: boolean) => e(MarkdownView, { text, conversationId: 7, streaming, isInlineNavigationLink: href => href === 'agent:notes' })
    await withStoreRoot(makeTestStore(), view(false), async ({ host, rerender }) => {
      const check = () => {
        const rows = [...host.querySelectorAll('p')]
        for (const [i, [left, right]] of gaps.entries()) {
          const row = rows[i]!
          assert.equal(row.textContent, `给${left}会话${right}处理`)
          assert.equal(!!row.querySelector('[data-space-before]'), left === '')
          assert.equal(!!row.querySelector('[data-space-after]'), right === '')
        }
        assert.equal(rows[4]!.querySelectorAll('.attachment-chip').length, 2)
        assert.ok(!rows[4]!.querySelector('[data-space-before], [data-space-after]'))
        assert.equal(rows[5]!.textContent, '会话文件')
        assert.ok(rows[5]!.querySelector('[data-space-after]:not([data-space-before]) a.attachment-chip'))
        assert.ok(rows[5]!.querySelector('[data-space-before]:not([data-space-after]) button.attachment-chip'))
        assert.equal(rows[6]!.querySelectorAll('a.helmx-prose-link').length, 2)
        assert.ok(!rows[6]!.querySelector('[data-space-before], [data-space-after]'))
      }
      check()
      await rerender(view(true))
      check()
      await rerender(view(false))
      check()
    })
  })

  test('cross-node screen deep link routing (left-click split, Mod+Click primary), onLinkClick override & streaming stability', async () => {
    const store = makeTestStore({ ...notesCatalog(), primaryTarget: { kind: 'conversation', conversationId: 7 } })
    const noteTarget = 'screen:builtin:notes/library?vault=archive&path=inbox%2F2026-12%2F%E9%80%9F%E8%AE%B0.md'
    const expected = resolveTargetString(noteTarget, [])

    await withStoreRoot(store, e(MarkdownView, { text: `已记录到远端笔记库：[笔记标题](${noteTarget})`, conversationId: 7 }), async ({ host }) => {
      const link = host.querySelector<HTMLAnchorElement>('a.helmx-target-link')!
      assert.ok(link.textContent === '笔记标题' && link.getAttribute('href')!.startsWith('#/views/builtin:notes/library?'))
      assert.deepEqual(parseLocationHash(link.getAttribute('href')!).primaryTarget, expected)
      assert.ok(link.classList.contains('attachment-chip') && link.querySelector('svg') !== null)

      await actClick(link, { button: 0 })
      assert.deepEqual(store.getSnapshot().primaryTarget, { kind: 'conversation', conversationId: 7 })
      assert.ok(store.getSnapshot().rightOpen)
      assert.deepEqual(store.getSnapshot().rightTarget, expected)

      await actClick(link, { button: 0, metaKey: true })
      assert.deepEqual(store.getSnapshot().primaryTarget, expected)
      act(() => store.actions.openTarget({ kind: 'conversation', conversationId: 7 }))
      await actClick(link, { button: 0, ctrlKey: true })
      assert.deepEqual(store.getSnapshot().primaryTarget, expected)
    })

    // External onLinkClick intercepts before default openTarget
    const intercepted: string[] = []
    const store2 = makeTestStore({ ...notesCatalog(), primaryTarget: { kind: 'conversation', conversationId: 1 } })
    const target2 = 'screen:builtin:notes/library?vault=archive&path=topics%2Fspec.md'
    await withStoreRoot(store2, e(NoteMarkdownView, {
      text: `See [Cross-Vault Spec](${target2}), [Local Spec](spec.md), [External Spec](https://example.com), and [Conversation](conversation:7).`,
      onLinkClick: (href, ev) => { intercepted.push(href); ev.preventDefault() },
    }), async ({ host }) => {
      const proseLinks = [...host.querySelectorAll('a.helmx-prose-link')]
      assert.deepEqual(proseLinks.map((link) => link.textContent), ['Cross-Vault Spec', 'Local Spec', 'External Spec'])
      const crossVaultLink = host.querySelector<HTMLAnchorElement>('a[data-helmx-link-target]')!
      assert.ok(!crossVaultLink.classList.contains('attachment-chip') && crossVaultLink.querySelector('svg') === null)
      assert.equal(crossVaultLink.dataset['helmxLinkTarget'], target2)
      assert.equal(host.querySelector('a.attachment-chip')?.textContent, 'Conversation')
      await actClick(crossVaultLink, { button: 0 })
      assert.deepEqual(intercepted, [target2])
      assert.equal(store2.getSnapshot().rightOpen, false)
    })

    // Streaming completed prefix block keeps anchor mounted
    const prefix = '第一段已保存：[笔记A](screen:builtin:notes/library?path=a.md)\n\n'
    await withStoreRoot(makeTestStore(notesCatalog()), e(MarkdownView, { text: `${prefix}第二段正在流式输出`, streaming: true }), async ({ host, rerender }) => {
      const before = host.querySelector<HTMLAnchorElement>('a.helmx-target-link')!
      await rerender(e(MarkdownView, { text: `${prefix}第二段正在流式输出……继续补充`, streaming: true }))
      assert.ok(host.querySelector<HTMLAnchorElement>('a.helmx-target-link') === before)
    })
  })

  test('document source positions use original Markdown lines and heading IDs, including duplicate and setext headings', async () => {
    const text = '---\nowner: notes\n---\n\n复核\n====\n\n## 复核\n\n- 父项目\n  - 子项目\n\n```sh\necho hello\n```'
    await withStoreRoot(makeTestStore(), e(MarkdownView, { text, sourcePositions: true }), ({ host }) => {
      const span = (selector: string) => {
        const block = host.querySelector<HTMLElement>(selector)
        return [block?.getAttribute('data-md-start-line'), block?.getAttribute('data-md-end-line')]
      }
      assert.deepEqual(span('h1#复核'), ['5', '6'])
      assert.deepEqual(span('h2#复核-1'), ['8', '8'])
      assert.deepEqual(span('li:has(ul)'), ['10', '11'])
      assert.deepEqual(span('li li'), ['11', '11'])
      assert.deepEqual(span('[data-md-start-line="13"]'), ['13', '15'])
    })
  })

  test('catalog gating (loading/disabled/failed/active), conversation/agent/profile targets & unsafe protocol rejection', async () => {
    await withStoreRoot(
      makeTestStore({ plugins: [makePlugin({ id: 'builtin:notes', name: 'Notes', enabled: false })], uiContributions: [] }),
      e(MarkdownView, { text: '[Disabled Note](screen:builtin:notes/library?path=inbox%2Fa.md)' }),
      ({ host }) => {
        const unavail = host.querySelector<HTMLSpanElement>('span.helmx-target-link--unavailable')!
        assert.ok(!host.querySelector('a.helmx-target-link') && unavail.getAttribute('aria-disabled') === 'true' && unavail.textContent === 'Disabled Note')
      },
    )

    const catStore = makeTestStore()
    const catalog = notesCatalog()
    await withStoreRoot(catStore, e(MarkdownView, { text: '[Notes](screen:builtin:notes/library)' }), async ({ host }) => {
      assert.ok(host.querySelector('[aria-busy="true"][aria-disabled="true"]') && !host.querySelector('a'))
      await act(async () => catStore.setKernelBootId('boot-ready'))
      assert.ok(!host.querySelector('[aria-busy="true"]') && host.querySelector('[aria-disabled="true"]'))
      await act(async () => catStore.updateLive((s) => ({ ...s, ...catalog, plugins: [{ ...catalog.plugins[0]!, status: 'failed' }] })))
      assert.ok(!host.querySelector('a'))
      await act(async () => catStore.updateLive((s) => ({ ...s, ...catalog })))
      assert.ok(host.querySelector('a.helmx-target-link') !== null)
      await act(async () => catStore.updateLive((s) => ({ ...s, plugins: [], uiContributions: [] })))
      assert.ok(!host.querySelector('a') && host.querySelector('[aria-disabled="true"]:not([aria-busy])'))
    })

    const navStore = makeTestStore({
      loadErrors: { 'conversation:99': '404 not found' }, actionOverrides: { loadConversationDetail: async () => undefined },
      conversations: [makeConversation(42, { profileId: 'notes', title: 'Notes Resident', cwd: '/data/notes', model: 'openai/gpt-4o', completionSeq: 1 })],
      primaryTarget: { kind: 'conversation', conversationId: 1 },
    })
    await withStoreRoot(navStore, e(MarkdownView, {
      text: '- [Archived Conv](conversation:99)\n- [New Notes Topic](agent:notes)\n- [Notes Resident](conversation:profile:notes)',
    }), async ({ host }) => {
      const anchors = [...host.querySelectorAll<HTMLAnchorElement>('a.helmx-target-link')]
      assert.deepEqual(anchors.map((a) => a.getAttribute('href')), ['#/c/99', '#/a/notes'])
      const btn = host.querySelector<HTMLButtonElement>('button.helmx-target-link')!
      assert.equal(btn.textContent, 'Notes Resident')
      await actClick(anchors[0]!, { button: 0 })
      assert.ok(document.querySelector('.conversation-preview [role=alert]')?.textContent?.includes('404'))
      assert.ok(!document.querySelector('.conversation-preview .helmx-modal-header-tools'))
      assert.equal(navStore.getSnapshot().rightOpen, false)
      await actKey(document.querySelector('.conversation-preview')!, 'Escape')
      await actClick(btn)
      assert.ok(document.querySelector('.conversation-preview')?.textContent?.includes('Notes Resident'))
      assert.equal(navStore.getSnapshot().rightOpen, false)
    })

    await withStoreRoot(makeTestStore(), e(MarkdownView, {
      text: '[XSS](javascript:alert(1)) [Proto](screen:builtin:notes/library?__proto__=x) [BadPct](screen:builtin:notes/library?path=%E0%A4%A) [LocalFile](file:///etc/passwd)',
    }), ({ host }) => {
      assert.ok(host.querySelectorAll('a').length === 0 && host.querySelectorAll('.helmx-target-link').length === 0)
      for (const re of [/XSS/, /Proto/, /BadPct/, /LocalFile/]) assert.match(host.textContent ?? '', re)
    })
  })
})

test('mobile conversation links retain the workbench and source, and reuse one reader for nested links and anchors', async () => {
  const media = mockMatchMedia(q => q.includes('max-width'), { innerWidth: 390 })
  const [source, peer, next, comparison] = [1, 2, 3, 4].map(id => makeConversation(id, { title: `Topic ${id}` }))
  const primary = { kind: 'conversation', conversationId: 1 } as const
  const store = makeTestStore({ locale: 'en', conversations: [source!, peer!, next!, comparison!], primaryTarget: primary,
    conversationDetails: {
      2: { ...peer!, entries: [makeUserEntry('Original', { id: 7 }), makeAssistantEntry('[Another](conversation:3?entry=9)', { id: 8 })] },
      3: { ...next!, entries: [makeUserEntry('Newest', { id: 9 })] },
    },
  })
  const release = [2, 3].map(id => store.retainConversationDetail(id))
  store.actions.openRightConversation(4)
  const right = store.getNavSlice().rightStage
  const reader = () => document.querySelector<HTMLElement>('.conversation-preview[role="dialog"]')
  try {
    await withStoreRoot(store, e(MarkdownView, { text: '[Inspect](conversation:2?entry=7)' }), async ({ host }) => {
      const link = host.querySelector<HTMLAnchorElement>('a.helmx-target-link')!
      assert.equal(link.getAttribute('href'), '#/c/2?entry=7')
      link.focus()
      await actClick(link)
      assert.ok(reader()?.classList.contains('helmx-mobile-sheet'))
      await waitForCondition(() => !!reader()?.querySelector('[data-entry-id="7"].entry-highlighted'))
      await actKey(reader()!, 'Escape')
      await waitForCondition(() => !reader() && document.activeElement === link)
      await actClick(link)
      assert.ok(reader()?.querySelector('a.helmx-target-link'), reader()?.textContent ?? 'missing dialog')
      await actClick(reader()!.querySelector('a.helmx-target-link')!)
      await waitForCondition(() => !!reader()?.querySelector('[data-entry-id="9"].entry-highlighted'))
      assert.equal(document.querySelectorAll('.conversation-preview').length, 1)
      assert.deepEqual(store.getNavSlice().primaryTarget, primary)
      assert.deepEqual(store.getNavSlice().rightStage, right)
      await actClick(reader()!.querySelector('[aria-label="Open conversation"]')!)
      assert.ok(!reader())
      assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'conversation', conversationId: 3, entryId: 9 })
    })
  } finally { release.forEach(fn => fn()); media.restore() }
})

test('deleting the visible conversation steps back to the surviving reader and closes a deleted root', async () => {
  const peer = makeConversation(2)
  const child = makeConversation(3)
  const store = makeTestStore({ conversations: [peer, child], primaryTarget: { kind: 'conversation', conversationId: 1 },
    conversationDetails: {
      2: { ...peer, entries: [makeUserEntry('Context'), makeAssistantEntry('[Child](conversation:3)', { id: 2 })] },
      3: { ...child, entries: [makeUserEntry('Nested')] },
    },
  })
  await withStoreRoot(store, e(MarkdownView, { text: '[Peer](conversation:2)' }), async ({ host }) => {
    await actClick(host.querySelector('a'))
    const dialog = document.querySelector('.conversation-preview')!
    const link = dialog.querySelector('a.helmx-target-link')!
    await actClick(link)
    assert.match(dialog.textContent!, /Nested/)
    await act(async () => store.observeConversationDeletion(3, 5))
    assert.ok(dialog.isConnected && !dialog.textContent?.includes('Nested') && document.activeElement === link)
    await act(async () => store.observeConversationDeletion(2, 6))
    assert.ok(!dialog.isConnected)
    assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'conversation', conversationId: 1 })
  })
})

test('conversation links locate the current pane, honor consumer interception and keep modifier navigation', async () => {
  const store = makeTestStore({ primaryTarget: { kind: 'conversation', conversationId: 1 } })
  const text = '[Local](conversation:1?entry=5) [Peer](conversation:2?entry=7)'
  await withStoreRoot(store, e(MarkdownView, { text }), async ({ host, rerender }) => {
    const links = () => host.querySelectorAll('a.helmx-target-link')
    await actClick(links()[0]!)
    assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'conversation', conversationId: 1, entryId: 5 })
    assert.equal(store.getNavSlice().rightOpen, false)
    await actClick(links()[1]!, { ctrlKey: true })
    assert.deepEqual(store.getNavSlice().primaryTarget, { kind: 'conversation', conversationId: 2, entryId: 7 })
    await rerender(e(MarkdownView, { text, onLinkClick: (_, ev) => ev.preventDefault() }))
    await actClick(links()[0]!)
    assert.equal(store.getNavSlice().rightOpen, false)
    assert.ok(!document.querySelector('.conversation-preview'))
  })
})

test('conversation inspection over a file returns to it on close and dismisses it on explicit navigation', async () => {
  const file = { kind: 'file', conversationId: 1, path: 'report.md' } as const
  const peer = makeConversation(2)
  const store = makeTestStore({ locale: 'en', primaryTarget: { kind: 'conversation', conversationId: 1 }, activeModal: file,
    conversations: [peer], conversationDetails: { 2: { ...peer, entries: [] } }, actionOverrides: { loadConversationDetail: async () => undefined } })
  await withStoreRoot(store, e(MarkdownView, { text: '[Inspect](conversation:2)' }), async ({ host }) => {
    const link = host.querySelector('a')!
    await actClick(link)
    await actKey(document.querySelector('.conversation-preview')!, 'Escape')
    assert.deepEqual(store.getActiveModal(), file)
    await actClick(link)
    await actClick(document.querySelector('.conversation-preview [aria-label="Open in workbench"]')!)
    assert.equal(store.getActiveModal(), null)
    assert.deepEqual(store.getNavSlice().rightTarget, { kind: 'conversation', conversationId: 2 })
  })
})
