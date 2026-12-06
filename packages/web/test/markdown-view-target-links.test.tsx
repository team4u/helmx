/**
 * Real host `MarkdownView` + `HelmxExternalStore` DOM tests for declarative navigation target links:
 * - Cross-vault / cross-node `screen:builtin:notes/library?...` links render as real `<a href="#/views/...?sp....">`
 *   chips carrying canonical Web location hashes (enabling native right-click copy / open in new tab) and never
 *   get stripped by `defaultUrlTransform`;
 * - Plain left-click opens the target in the unified right split stage (`rightOpen === true`, `rightTarget`),
 *   while `Mod+Click` (`metaKey` / `ctrlKey`) opens it in the primary workspace tab (`primaryTarget`);
 * - External `onLinkClick` (such as Notes Reader cross-vault links) runs before default `openTarget`, and
 *   `event.preventDefault()` cleanly takes over navigation;
 * - Zero plugin-ID hardcoding: icon comes dynamically from `uiContributions` (`ScreenSpec.workspaceTabs.itemIcon`
 *   / `ScreenSpec.icon`), and a disabled plugin's screen target honestly degrades to `aria-disabled="true"`;
 * - `conversation:<id>` remains clickable even when absent from the local `store.conversations` cache; dynamic
 *   `conversation:profile:*` renders a button without a bogus hash and navigates to the resident conversation;
 * - Malformed / unsafe URLs (`javascript:`, prototype keys, invalid percent-encoding, `file:`) stay rejected;
 * - Hash round-trip parity with `parseLocationHash` + `resolveTargetString`;
 * - Streaming stability: incremental text appends keep completed prefix blocks mounted without remounting.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import test, { afterEach, describe } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type { ConversationSummary, PluginSummary, PluginUiContribution } from '@helmx/protocol/browser'

;(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as Record<string, unknown>).React = React

const { MarkdownView } = await import('../src/conversation/MarkdownView.js')
const { parseLocationHash } = await import('../src/lib/url-hash-model.js')
const { resolveTargetString } = await import('../src/lib/types.js')
const { disposeTestStores, makeTestStore } = await import('./helpers/store.js')
const { HostStoreProviders } = await import('./helpers/host-store.js')

const e = React.createElement
const TIMEOUT = { timeout: 60_000 } as const

function resetBody(): void {
  for (const node of [...document.body.children]) {
    if (node.tagName === 'SCRIPT' || node.tagName === 'STYLE') continue
    node.remove()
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

function makeNotesEnabledCatalog(): {
  plugins: PluginSummary[]
  uiContributions: PluginUiContribution[]
} {
  const plugins: PluginSummary[] = [
    {
      id: 'builtin:notes',
      name: 'Notes',
      enabled: true,
      hooks: [],
      actions: [],
      tools: [],
    },
  ]
  const uiContributions: PluginUiContribution[] = [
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
  ]
  return { plugins, uiContributions }
}

describe('MarkdownView declarative navigation target links', TIMEOUT, () => {
  afterEach(() => {
    disposeTestStores()
    resetBody()
  }, { timeout: 60_000 })

  test('renders cross-node screen deep link as canonical hash <a>, routes left-click to split and Mod+Click to primary tab', TIMEOUT, () => {
    resetBody()
    const { plugins, uiContributions } = makeNotesEnabledCatalog()
    const store = makeTestStore({
      plugins,
      uiContributions,
      primaryTarget: { kind: 'conversation', conversationId: 7 },
    })

    const noteTarget = 'screen:builtin:notes/library?vault=archive&path=inbox%2F2026-12%2F%E9%80%9F%E8%AE%B0.md'
    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(MarkdownView, {
          text: `已记录到远端笔记库：[速记标题](${noteTarget})`,
          conversationId: 7,
        }),
      ),
    )

    try {
      const link = mounted.host.querySelector<HTMLAnchorElement>('a.helmx-target-link')
      assert.ok(link !== null, 'screen: deep link must render as a clickable <a>, not stripped to <span>')
      assert.equal(link.textContent, '速记标题')

      const href = link.getAttribute('href')
      assert.ok(href !== null && href.startsWith('#/views/builtin:notes/library?'), `expected canonical hash href, got ${href}`)
      const expectedTarget = resolveTargetString(noteTarget, [])
      assert.deepEqual(parseLocationHash(href).primaryTarget, expectedTarget)

      // Plain left-click opens in unified right split stage without leaving conversation #7
      act(() => {
        link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
      })
      const afterLeft = store.getSnapshot()
      assert.deepEqual(afterLeft.primaryTarget, { kind: 'conversation', conversationId: 7 })
      assert.equal(afterLeft.rightOpen, true)
      assert.deepEqual(afterLeft.rightTarget, expectedTarget)

      // Mod+Click (metaKey) opens directly in primary workspace tab
      act(() => {
        link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, metaKey: true }))
      })
      const afterMod = store.getSnapshot()
      assert.deepEqual(afterMod.primaryTarget, expectedTarget)

      // Reset to conversation #7 and verify Ctrl+Click also opens in primary workspace tab
      act(() => {
        store.actions.openTarget({ kind: 'conversation', conversationId: 7 })
      })
      act(() => {
        link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ctrlKey: true }))
      })
      assert.deepEqual(store.getSnapshot().primaryTarget, expectedTarget)
    } finally {
      mounted.unmount()
    }
  })

  test('invokes external onLinkClick before default openTarget so Notes Reader cross-vault links can take over cleanly', TIMEOUT, () => {
    resetBody()
    const interceptedHrefs: string[] = []
    const { plugins, uiContributions } = makeNotesEnabledCatalog()
    const store = makeTestStore({
      plugins,
      uiContributions,
      primaryTarget: { kind: 'conversation', conversationId: 1 },
    })

    const crossVaultTarget = 'screen:builtin:notes/library?vault=archive&path=topics%2Fspec.md'
    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(MarkdownView, {
          text: `See [Cross-Vault Spec](${crossVaultTarget})`,
          className: 'notes-markdown-body',
          onLinkClick: (href, event) => {
            interceptedHrefs.push(href)
            event.preventDefault()
          },
        }),
      ),
    )

    try {
      const link = mounted.host.querySelector<HTMLAnchorElement>('a.helmx-target-link')
      assert.ok(link !== null, 'cross-vault screen: link in Notes Reader must render as <a>')

      act(() => {
        link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
      })
      assert.deepEqual(interceptedHrefs, [crossVaultTarget])
      assert.equal(store.getSnapshot().rightOpen, false, 'host openTarget must not fire when onLinkClick called preventDefault()')
    } finally {
      mounted.unmount()
    }
  })

  test('honestly degrades screen targets of disabled or missing plugins once plugin catalog is loaded', TIMEOUT, () => {
    resetBody()
    const store = makeTestStore({
      plugins: [
        {
          id: 'builtin:notes',
          name: 'Notes',
          enabled: false,
          hooks: [],
          actions: [],
          tools: [],
        },
      ],
      uiContributions: [],
    })

    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(MarkdownView, {
          text: '[Disabled Note](screen:builtin:notes/library?path=inbox%2Fa.md)',
        }),
      ),
    )

    try {
      assert.ok(mounted.host.querySelector('a.helmx-target-link') === null, 'disabled plugin screen must not render clickable <a>')
      const unavailable = mounted.host.querySelector<HTMLSpanElement>('span.helmx-target-link--unavailable')
      assert.ok(unavailable !== null, 'disabled plugin screen renders unavailable indicator')
      assert.equal(unavailable.getAttribute('aria-disabled'), 'true')
      assert.equal(unavailable.textContent, 'Disabled Note')
    } finally {
      mounted.unmount()
    }
  })

  test('renders conversation:<id> and agent:<profileId> as clickable hash links and conversation:profile:* as button without bogus hash', TIMEOUT, () => {
    resetBody()
    const notesConv: ConversationSummary = {
      id: 42,
      profileId: 'notes',
      title: 'Notes Resident',
      nodeId: 'local',
      cwd: '/data/notes',
      model: 'openai/gpt-4o',
      thinkingLevel: '',
      tags: [],
      ownedBy: 'human',
      status: 'idle',
      stateChangeSeq: 1,
      completionSeq: 1,
      unread: false,
      pinned: false,
      pendingAskCount: 0,
      createdAt: 1,
      updatedAt: 1,
    }
    const store = makeTestStore({
      conversations: [notesConv],
      primaryTarget: { kind: 'conversation', conversationId: 1 },
    })

    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(MarkdownView, {
          text: [
            '- [Archived Conv](conversation:99)',
            '- [New Notes Topic](agent:notes)',
            '- [Notes Resident](conversation:profile:notes)',
          ].join('\n'),
        }),
      ),
    )

    try {
      const anchors = [...mounted.host.querySelectorAll<HTMLAnchorElement>('a.helmx-target-link')]
      assert.equal(anchors.length, 2)
      assert.equal(anchors[0]!.getAttribute('href'), '#/c/99')
      assert.equal(anchors[1]!.getAttribute('href'), '#/a/notes')

      const dynamicBtn = mounted.host.querySelector<HTMLButtonElement>('button.helmx-target-link')
      assert.ok(dynamicBtn !== null, 'dynamic conversation:profile:* renders as button without bogus hash')
      assert.equal(dynamicBtn.textContent, 'Notes Resident')

      act(() => {
        anchors[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }))
      })
      assert.deepEqual(store.getSnapshot().rightTarget, { kind: 'conversation', conversationId: 99 })

      act(() => {
        dynamicBtn.click()
      })
      assert.deepEqual(store.getSnapshot().rightTarget, { kind: 'conversation', conversationId: 42 })
    } finally {
      mounted.unmount()
    }
  })

  test('continues to reject unsafe protocols, malformed targets, and prototype-pollution query keys', TIMEOUT, () => {
    resetBody()
    const store = makeTestStore()
    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(MarkdownView, {
          text: [
            '[XSS](javascript:alert(1))',
            '[Proto](screen:builtin:notes/library?__proto__=x)',
            '[BadPct](screen:builtin:notes/library?path=%E0%A4%A)',
            '[LocalFile](file:///etc/passwd)',
          ].join(' '),
        }),
      ),
    )

    try {
      assert.equal(mounted.host.querySelectorAll('a').length, 0, 'none of the unsafe/malformed links may render as <a>')
      assert.equal(mounted.host.querySelectorAll('.helmx-target-link').length, 0)
      assert.match(mounted.host.textContent ?? '', /XSS/)
      assert.match(mounted.host.textContent ?? '', /Proto/)
      assert.match(mounted.host.textContent ?? '', /BadPct/)
      assert.match(mounted.host.textContent ?? '', /LocalFile/)
    } finally {
      mounted.unmount()
    }
  })

  test('keeps completed prefix blocks mounted across streaming updates with target links', TIMEOUT, () => {
    resetBody()
    const { plugins, uiContributions } = makeNotesEnabledCatalog()
    const store = makeTestStore({ plugins, uiContributions })

    const prefix = '第一段已保存：[笔记A](screen:builtin:notes/library?path=a.md)\n\n'
    const mounted = mount(
      e(
        HostStoreProviders,
        { value: store },
        e(MarkdownView, {
          text: `${prefix}第二段正在流式输出`,
          streaming: true,
        }),
      ),
    )

    try {
      const firstAnchorBefore = mounted.host.querySelector<HTMLAnchorElement>('a.helmx-target-link')
      assert.ok(firstAnchorBefore !== null)

      act(() => {
        mounted.root.render(
          e(
            HostStoreProviders,
            { value: store },
            e(MarkdownView, {
              text: `${prefix}第二段正在流式输出……继续补充`,
              streaming: true,
            }),
          ),
        )
      })

      const firstAnchorAfter = mounted.host.querySelector<HTMLAnchorElement>('a.helmx-target-link')
      assert.ok(firstAnchorAfter === firstAnchorBefore, 'prefix target link DOM node must stay mounted during streaming')
    } finally {
      mounted.unmount()
    }
  })
})
