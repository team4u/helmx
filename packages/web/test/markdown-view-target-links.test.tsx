/**
 * Real host `MarkdownView` + `HelmxExternalStore` DOM tests for declarative navigation target links.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import type { PluginSummary, PluginUiContribution } from '@helmx/protocol/browser'
import { actClick, withMountedRoot } from './helpers/dom-harness.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { disposeTestStores, makeTestStore } from './helpers/store.js'

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, React })
const { MarkdownView } = await import('../src/conversation/MarkdownView.js')
const { parseLocationHash } = await import('../src/lib/url-hash-model.js')
const { resolveTargetString } = await import('../src/lib/types.js')
const e = React.createElement

function makeNotesEnabledCatalog(): { plugins: PluginSummary[]; uiContributions: PluginUiContribution[] } {
  return {
    plugins: [makePlugin({ id: 'builtin:notes', name: 'Notes', enabled: true })],
    uiContributions: [
      {
        pluginId: 'builtin:notes',
        surface: 'sidebar.item',
        spec: {
          id: 'notes-library',
          label: 'Notes Library',
          icon: 'notebook-pen',
          target: 'screen:builtin:notes/library',
        },
      },
      {
        pluginId: 'builtin:notes',
        surface: 'screen',
        spec: {
          id: 'library',
          label: 'Notes Library',
          icon: 'notebook-pen',
          workspaceTabs: {
            keyParams: ['vault', 'path'],
            requiredKeyParams: ['path'],
            itemIcon: 'file-text',
            titleParam: 'path',
          },
        },
      },
    ],
  }
}

const mdEl = (store: ReturnType<typeof makeTestStore>, props: React.ComponentProps<typeof MarkdownView>) =>
  e(HostStoreProviders, { value: store }, e(MarkdownView, props))

describe('MarkdownView declarative navigation target links', () => {
  afterEach(() => {
    disposeTestStores()
  })

  test('renders cross-node screen deep link as canonical hash <a>, routes left-click to split and Mod+Click to primary tab', async () => {
    const store = makeTestStore({
      ...makeNotesEnabledCatalog(),
      primaryTarget: { kind: 'conversation', conversationId: 7 },
    })
    const noteTarget = 'screen:builtin:notes/library?vault=archive&path=inbox%2F2026-12%2F%E9%80%9F%E8%AE%B0.md'

    await withMountedRoot(
      mdEl(store, { text: `已记录到远端笔记库：[笔记标题](${noteTarget})`, conversationId: 7 }),
      async ({ host }) => {
        const link = host.querySelector<HTMLAnchorElement>('a.helmx-target-link')!
        assert.ok(link !== null && link.textContent === '笔记标题')
        const href = link.getAttribute('href')!
        assert.ok(href.startsWith('#/views/builtin:notes/library?'))
        const expectedTarget = resolveTargetString(noteTarget, [])
        assert.deepEqual(parseLocationHash(href).primaryTarget, expectedTarget)

        await actClick(link, { button: 0 })
        assert.deepEqual(store.getSnapshot().primaryTarget, { kind: 'conversation', conversationId: 7 })
        assert.equal(store.getSnapshot().rightOpen, true)
        assert.deepEqual(store.getSnapshot().rightTarget, expectedTarget)

        await actClick(link, { button: 0, metaKey: true })
        assert.deepEqual(store.getSnapshot().primaryTarget, expectedTarget)

        act(() => store.actions.openTarget({ kind: 'conversation', conversationId: 7 }))
        await actClick(link, { button: 0, ctrlKey: true })
        assert.deepEqual(store.getSnapshot().primaryTarget, expectedTarget)
      },
    )
  })

  test('invokes external onLinkClick before default openTarget so Notes Reader cross-vault links can take over cleanly', async () => {
    const intercepted: string[] = []
    const store = makeTestStore({
      ...makeNotesEnabledCatalog(),
      primaryTarget: { kind: 'conversation', conversationId: 1 },
    })
    const target = 'screen:builtin:notes/library?vault=archive&path=topics%2Fspec.md'

    await withMountedRoot(
      mdEl(store, {
        text: `See [Cross-Vault Spec](${target})`,
        className: 'notes-markdown-body',
        onLinkClick: (href, ev) => {
          intercepted.push(href)
          ev.preventDefault()
        },
      }),
      async ({ host }) => {
        const link = host.querySelector<HTMLAnchorElement>('a.helmx-target-link')!
        assert.ok(link !== null)
        await actClick(link, { button: 0 })
        assert.deepEqual(intercepted, [target])
        assert.equal(store.getSnapshot().rightOpen, false)
      },
    )
  })

  test('honestly degrades screen targets of disabled or missing plugins once plugin catalog is loaded', async () => {
    const store = makeTestStore({
      plugins: [makePlugin({ id: 'builtin:notes', name: 'Notes', enabled: false })],
      uiContributions: [],
    })
    await withMountedRoot(
      mdEl(store, { text: '[Disabled Note](screen:builtin:notes/library?path=inbox%2Fa.md)' }),
      ({ host }) => {
        assert.ok(host.querySelector('a.helmx-target-link') === null)
        const unavailable = host.querySelector<HTMLSpanElement>('span.helmx-target-link--unavailable')!
        assert.ok(unavailable !== null && unavailable.getAttribute('aria-disabled') === 'true')
        assert.equal(unavailable.textContent, 'Disabled Note')
      },
    )
  })

  test('screen target waits for the catalog, fails closed on empty or failed plugins, and activates on a matching contribution', async () => {
    const store = makeTestStore()
    const text = '[Notes](screen:builtin:notes/library)'
    const catalog = makeNotesEnabledCatalog()
    await withMountedRoot(mdEl(store, { text }), async ({ host }) => {
      assert.ok(host.querySelector('[aria-busy="true"][aria-disabled="true"]') !== null)
      assert.ok(host.querySelector('a') === null)
      await act(async () => store.setKernelBootId('boot-ready'))
      assert.ok(host.querySelector('[aria-busy="true"]') === null)
      assert.ok(host.querySelector('[aria-disabled="true"]') !== null)
      await act(async () => store.updateLive((state) => ({
        ...state, ...catalog, plugins: [{ ...catalog.plugins[0]!, status: 'failed' }],
      })))
      assert.ok(host.querySelector('a') === null, 'a retained contribution cannot activate a failed plugin')
      await act(async () => store.updateLive((state) => ({ ...state, ...catalog })))
      assert.ok(host.querySelector('a.helmx-target-link') !== null)
      await act(async () => store.updateLive((state) => ({ ...state, plugins: [], uiContributions: [] })))
      assert.ok(host.querySelector('a') === null)
      assert.ok(host.querySelector('[aria-disabled="true"]:not([aria-busy])') !== null)
    })
  })

  test('renders conversation:<id> and agent:<profileId> as clickable hash links and conversation:profile:* as button without bogus hash', async () => {
    const store = makeTestStore({
      conversations: [makeConversation(
        42,
        { profileId: 'notes', title: 'Notes Resident', cwd: '/data/notes', model: 'openai/gpt-4o', completionSeq: 1 },
      )],
      primaryTarget: { kind: 'conversation', conversationId: 1 },
    })
    await withMountedRoot(
      mdEl(store, {
        text: [
          '- [Archived Conv](conversation:99)',
          '- [New Notes Topic](agent:notes)',
          '- [Notes Resident](conversation:profile:notes)',
        ].join('\n'),
      }),
      async ({ host }) => {
        const anchors = [...host.querySelectorAll<HTMLAnchorElement>('a.helmx-target-link')]
        assert.equal(anchors.length, 2)
        assert.equal(anchors[0]!.getAttribute('href'), '#/c/99')
        assert.equal(anchors[1]!.getAttribute('href'), '#/a/notes')

        const dynamicBtn = host.querySelector<HTMLButtonElement>('button.helmx-target-link')!
        assert.ok(dynamicBtn !== null && dynamicBtn.textContent === 'Notes Resident')

        await actClick(anchors[0]!, { button: 0 })
        assert.deepEqual(store.getSnapshot().rightTarget, { kind: 'conversation', conversationId: 99 })
        await actClick(dynamicBtn)
        assert.deepEqual(store.getSnapshot().rightTarget, { kind: 'conversation', conversationId: 42 })
      },
    )
  })

  test('continues to reject unsafe protocols, malformed targets, and prototype-pollution query keys', async () => {
    await withMountedRoot(
      mdEl(makeTestStore(), {
        text: [
          '[XSS](javascript:alert(1))',
          '[Proto](screen:builtin:notes/library?__proto__=x)',
          '[BadPct](screen:builtin:notes/library?path=%E0%A4%A)',
          '[LocalFile](file:///etc/passwd)',
        ].join(' '),
      }),
      ({ host }) => {
        assert.equal(host.querySelectorAll('a').length, 0)
        assert.equal(host.querySelectorAll('.helmx-target-link').length, 0)
        for (const label of [/XSS/, /Proto/, /BadPct/, /LocalFile/]) assert.match(host.textContent ?? '', label)
      },
    )
  })

  test('keeps completed prefix blocks mounted across streaming updates with target links', async () => {
    const store = makeTestStore(makeNotesEnabledCatalog())
    const prefix = '第一段已保存：[笔记A](screen:builtin:notes/library?path=a.md)\n\n'
    await withMountedRoot(mdEl(store, { text: `${prefix}第二段正在流式输出`, streaming: true }), async ({ host, rerender }) => {
      const before = host.querySelector<HTMLAnchorElement>('a.helmx-target-link')!
      assert.ok(before !== null)
      await rerender(mdEl(store, { text: `${prefix}第二段正在流式输出……继续补充`, streaming: true }))
      assert.ok(host.querySelector<HTMLAnchorElement>('a.helmx-target-link') === before)
    })
  })
})
