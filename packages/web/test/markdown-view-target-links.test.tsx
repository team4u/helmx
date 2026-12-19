/**
 * Real host `MarkdownView` + `HelmxExternalStore` DOM tests for declarative navigation target links.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { PluginSummary, PluginUiContribution } from '@helmx/protocol/browser'
import { actClick } from './helpers/dom-harness.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'
import { withStoreRoot } from './helpers/host-store.js'
import { disposeTestStores, makeTestStore } from './helpers/store.js'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, React })
const { MarkdownView } = await import('../src/conversation/MarkdownView.js')
const { NoteMarkdownView } = await import('../../plugins/src/notes/client/NoteMarkdownView.js')
const { parseLocationHash } = await import('../src/lib/url-hash-model.js')
const { resolveTargetString } = await import('../src/lib/types.js')
const e = React.createElement

const notesCatalog = (): { plugins: PluginSummary[]; uiContributions: PluginUiContribution[] } => ({
  plugins: [makePlugin({ id: 'builtin:notes', name: 'Notes', enabled: true })],
  uiContributions: [
    { pluginId: 'builtin:notes', surface: 'sidebar.item', spec: { id: 'notes-library', label: 'Notes Library', icon: 'notebook-pen', target: 'screen:builtin:notes/library' } },
    { pluginId: 'builtin:notes', surface: 'screen', spec: { id: 'library', label: 'Notes Library', icon: 'notebook-pen', workspaceTabs: { keyParams: ['vault', 'path'], requiredKeyParams: ['path'], itemIcon: 'file-text', titleParam: 'path' } } },
  ],
})

describe('MarkdownView declarative navigation target links', () => {
  afterEach(() => disposeTestStores())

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
      assert.deepEqual(navStore.getSnapshot().rightTarget, { kind: 'conversation', conversationId: 99 })
      await actClick(btn)
      assert.deepEqual(navStore.getSnapshot().rightTarget, { kind: 'conversation', conversationId: 42 })
    })

    await withStoreRoot(makeTestStore(), e(MarkdownView, {
      text: '[XSS](javascript:alert(1)) [Proto](screen:builtin:notes/library?__proto__=x) [BadPct](screen:builtin:notes/library?path=%E0%A4%A) [LocalFile](file:///etc/passwd)',
    }), ({ host }) => {
      assert.ok(host.querySelectorAll('a').length === 0 && host.querySelectorAll('.helmx-target-link').length === 0)
      for (const re of [/XSS/, /Proto/, /BadPct/, /LocalFile/]) assert.match(host.textContent ?? '', re)
    })
  })
})
