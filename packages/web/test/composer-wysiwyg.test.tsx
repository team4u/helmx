/**
 * Phase 2C end-to-end tests for the WYSIWYG Composer integration (`<MarkdownEditor variant="composer" promptSafe />`):
 * - default WYSIWYG mode, SSR safety, persistent `helmx:composer-editor-mode` toggling, collapsible
 *   formatting bar toggle, and `15px / 1.55` typography parity inside `.composer-box`;
 * - block-aware `Enter` (continues lists & code blocks; only `Cmd/Ctrl+Enter` submits) in both
 *   `Composer` and `AgentStandbyPane`;
 * - `/` and `@` completions via `onCursorContextChange` + `replaceBeforeCursor` + `editorRootRef`
 *   dismiss guard;
 * - `ComposerController.setDraft` / `insertText` / `submit`, send-failure rollback, and `ArrowUp`
 *   recall in live WYSIWYG ProseMirror;
 * - non-image `.txt` file paste and OS file drag-and-drop capture inside `.composer-editor-host`.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import type { ComposerController, ComposerScopeProps, ConversationDetail, ConversationSummary } from '@helmx/protocol'
import { COMPOSER_DOCK_SLOT } from '@helmx/protocol'
import { ensureHappyDom, resetHappyDom, waitForCondition } from './helpers/dom-harness.js'
import { readHostStyles } from './helpers/host-styles.js'
import { makeTestStore } from './helpers/store.js'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import {
  COMPOSER_EDITOR_MODE_STORAGE_KEY,
  getComposerEditorMode,
  setComposerEditorMode,
} from '../src/conversation/composer-model.js'
import { resetStandbyDrafts, standbyDraftKey, updateStandbyDraft } from '../src/conversation/standby-model.js'

ensureHappyDom()
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { createRoot } = await import('react-dom/client')
const { renderToStaticMarkup } = await import('react-dom/server')
const { HostStoreProviders } = await import('./helpers/host-store.js')
const { conversationsApi } = await import('../src/lib/api.js')
const { Composer } = await import('../src/conversation/Composer.js')
const { AgentStandbyPane } = await import('../src/conversation/AgentStandbyPane.js')

const e = React.createElement

function makeConv(overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id: 101,
    title: 'WYSIWYG Composer Test',
    profileId: 'assistant',
    tags: [],
    cwd: '/tmp',
    model: 'faux/m1',
    thinkingLevel: 'off',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function dispatchPlainTextPaste(target: HTMLElement, text: string): void {
  const ev = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(ev, 'clipboardData', {
    value: {
      files: [],
      items: [],
      getData: (mime: string) => (mime === 'text/plain' || mime === 'text' ? text : ''),
    },
  })
  target.dispatchEvent(ev)
}

async function waitForWysiwyg(host: HTMLElement): Promise<HTMLElement> {
  await waitForCondition(
    () => host.querySelector('.helmx-md-prosemirror[data-composer-draft-managed="true"]') !== null,
  )
  const pm = host.querySelector<HTMLElement>('.helmx-md-prosemirror[data-composer-draft-managed="true"]')
  assert.ok(pm !== null, 'ProseMirror composer editor must mount')
  return pm
}

describe('Composer WYSIWYG integration (Phase 2C)', () => {
  const mountedRoots: Array<{ root: ReturnType<typeof createRoot>; host: HTMLElement }> = []
  const origSubmit = conversationsApi.submitInput
  const origUpload = conversationsApi.uploadArtifact
  const origCreate = conversationsApi.create

  afterEach(() => {
    while (mountedRoots.length > 0) {
      const item = mountedRoots.pop()!
      act(() => {
        item.root.unmount()
      })
      item.host.remove()
    }
    conversationsApi.submitInput = origSubmit
    conversationsApi.uploadArtifact = origUpload
    conversationsApi.create = origCreate
    resetPluginClientCache()
    resetStandbyDrafts()
    setComposerEditorMode('wysiwyg')
    resetHappyDom()
  }, { timeout: 60_000 })

  function mount(node: React.ReactNode): { host: HTMLElement; unmount: () => void } {
    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    act(() => {
      root.render(node)
    })
    mountedRoots.push({ root, host })
    return {
      host,
      unmount: () => {
        act(() => {
          root.unmount()
        })
        host.remove()
      },
    }
  }

  test('defaults to WYSIWYG, SSR renders cleanly, persists mode in localStorage, toggles format bar, and enforces 15px / 1.55 typography', { timeout: 60_000 }, async () => {
    const conv = makeConv()
    const store = makeTestStore({
      locale: 'en',
      conversations: [conv],
      profiles: [{ id: 'assistant', name: 'Assistant' }],
      models: [{ id: 'faux/m1', provider: 'faux', modelId: 'm1', available: true, thinkingLevels: ['off'] }],
    })

    const ssrHtml = renderToStaticMarkup(
      e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: null })),
    )
    assert.ok(ssrHtml.includes('helmx-md-root--composer'), 'SSR renders MarkdownEditor composer variant')
    assert.equal(ssrHtml.includes('helmx-md-toolbar'), false, 'formatting toolbar stays hidden by default')

    const styleEl = document.createElement('style')
    styleEl.textContent = readHostStyles()
    document.head.appendChild(styleEl)

    try {
      assert.equal(getComposerEditorMode(), 'wysiwyg')
      const { host, unmount } = mount(
        e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: null })),
      )
      const pm = await waitForWysiwyg(host)
      assert.equal(pm.getAttribute('contenteditable'), 'true')
      assert.equal(pm.getAttribute('enterkeyhint'), 'send')
      assert.ok(host.querySelector('.helmx-md-toolbar') === null, 'format bar is initially collapsed')

      const computed = window.getComputedStyle(pm)
      assert.equal(computed.fontSize, '15px', 'WYSIWYG composer enforces 15px font-size parity')
      assert.ok(
        computed.lineHeight === '1.55' || computed.lineHeight === '23.25px',
        `WYSIWYG composer enforces 1.55 line-height (got ${computed.lineHeight})`,
      )

      const formatBtn = host.querySelector<HTMLButtonElement>('button.composer-format-toggle')
      const modeBtn = host.querySelector<HTMLButtonElement>('button.composer-mode-toggle')
      assert.ok(formatBtn !== null && modeBtn !== null)
      assert.equal(formatBtn.getAttribute('aria-pressed'), 'false')
      assert.equal(formatBtn.disabled, false)

      await act(async () => {
        formatBtn.click()
      })
      assert.equal(formatBtn.getAttribute('aria-pressed'), 'true')
      assert.ok(host.querySelector('.composer-box .helmx-md-toolbar') !== null, 'toggles formatting bar open')

      await act(async () => {
        modeBtn.click()
      })
      assert.equal(localStorage.getItem(COMPOSER_EDITOR_MODE_STORAGE_KEY), 'source')
      assert.equal(getComposerEditorMode(), 'source')
      assert.ok(host.querySelector('.composer-box .helmx-md-toolbar') === null, 'source mode hides WYSIWYG format bar')
      assert.equal(formatBtn.disabled, true, 'format bar toggle disables in source mode')
      const sourceTa = host.querySelector<HTMLTextAreaElement>('textarea.helmx-md-source-textarea[data-composer-draft-managed="true"]')
      assert.ok(sourceTa !== null)
      const sourceComputed = window.getComputedStyle(sourceTa)
      assert.equal(sourceComputed.fontSize, '15px', 'Source composer enforces 15px font-size parity')

      // Unmount and remount verifies persisted 'source' mode survives across mounts (and StandbyComposer too).
      unmount()
      const standbyMounted = mount(
        e(HostStoreProviders, { value: store }, e(AgentStandbyPane, { profileId: 'assistant' })),
      )
      assert.ok(
        standbyMounted.host.querySelector('textarea.helmx-md-source-textarea[data-composer-draft-managed="true"]') !== null,
        'persisted source mode restores cleanly on remount',
      )

      await act(async () => {
        standbyMounted.host.querySelector<HTMLButtonElement>('button.composer-mode-toggle')!.click()
      })
      assert.equal(localStorage.getItem(COMPOSER_EDITOR_MODE_STORAGE_KEY), 'wysiwyg')
      await waitForWysiwyg(standbyMounted.host)
    } finally {
      styleEl.remove()
    }
  })

  test('block-aware Enter: plain Enter continues list / code block while Cmd/Ctrl+Enter submits in Composer and StandbyComposer', { timeout: 60_000 }, async () => {
    let controller!: ComposerController
    function ControllerProbe(props: ComposerScopeProps) {
      if (props.composer !== undefined) controller = props.composer
      return null
    }
    seedPluginClientModule('builtin:wysiwyg-probe', 'index.tsx', { ControllerProbe })

    const submits: Array<{ id: number; text: string }> = []
    conversationsApi.submitInput = (async (id, payload) => {
      submits.push({ id, text: payload.text })
      return { submissionId: `sub-${submits.length}` }
    }) as typeof conversationsApi.submitInput

    let createdCount = 0
    conversationsApi.create = (async () => {
      createdCount += 1
      return makeConv({ id: 300 + createdCount })
    }) as typeof conversationsApi.create

    const conv = makeConv({ id: 201 })
    const store = makeTestStore({
      locale: 'en',
      conversations: [conv],
      profiles: [{ id: 'assistant', name: 'Assistant' }],
      models: [{ id: 'faux/m1', provider: 'faux', modelId: 'm1', available: true, thinkingLevels: ['off'] }],
      plugins: [
        { id: 'builtin:wysiwyg-probe', name: 'probe', version: '1.0.0', enabled: true, status: 'active', hooks: [], actions: [], tools: [], clientHashes: { 'index.tsx': 'seeded' } },
      ],
      uiContributions: [
        {
          pluginId: 'builtin:wysiwyg-probe',
          surface: 'plugin.slot',
          spec: { id: 'ctrl-probe', target: COMPOSER_DOCK_SLOT, client: { module: 'index.tsx', export: 'ControllerProbe' } },
        },
      ],
    })

    const { host, unmount } = mount(
      e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: null })),
    )
    const pm = await waitForWysiwyg(host)

    // 1. Inside bullet list -> plain Enter must NOT submit; Cmd+Enter submits.
    await act(async () => {
      controller.setDraft('- item one')
    })
    assert.ok(pm.querySelector('ul li') !== null, 'bullet list rendered inside ProseMirror')
    await act(async () => {
      pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    assert.equal(submits.length, 0, 'plain Enter inside bullet list must not submit')

    await act(async () => {
      pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }))
    })
    assert.equal(submits.length, 1, 'Cmd+Enter inside bullet list submits')
    assert.ok(submits[0]!.text.includes('item one'))

    // 2. Inside fenced code block -> plain Enter must NOT submit; Ctrl+Enter submits.
    await act(async () => {
      controller.setDraft('```ts\nconst answer = 42\n```')
    })
    assert.ok(pm.querySelector('.helmx-md-codeblock, pre') !== null, 'code block rendered inside ProseMirror')
    await act(async () => {
      pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    assert.equal(submits.length, 1, 'plain Enter inside code block must not submit')

    await act(async () => {
      pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }))
    })
    assert.equal(submits.length, 2, 'Ctrl+Enter inside code block submits')
    assert.ok(submits[1]!.text.includes('const answer = 42'))

    // 3. Normal paragraph -> plain Enter submits immediately.
    await act(async () => {
      controller.setDraft('Plain message')
    })
    await act(async () => {
      pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    assert.equal(submits.length, 3)
    assert.equal(submits[2]!.text, 'Plain message')
    unmount()

    // 4. StandbyComposer in WYSIWYG mode obeys block-aware Enter too.
    const key = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
    updateStandbyDraft(key, { text: '- standby task' })
    const standby = mount(
      e(HostStoreProviders, { value: store }, e(AgentStandbyPane, { profileId: 'assistant' })),
    )
    const standbyPm = await waitForWysiwyg(standby.host)
    assert.ok(standbyPm.querySelector('ul li') !== null)
    await act(async () => {
      standbyPm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    assert.equal(createdCount, 0, 'plain Enter inside standby bullet list does not create conversation')

    await act(async () => {
      standbyPm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => submits.length === 4)
    assert.equal(createdCount, 1, 'Cmd+Enter inside standby bullet list sends')
    standby.unmount()

    // 5. Source mode block-aware Enter (list item & fenced code block).
    setComposerEditorMode('source')
    const sourceApp = mount(
      e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: null })),
    )
    const sourceTa = sourceApp.host.querySelector<HTMLTextAreaElement>('textarea.helmx-md-source-textarea')!
    assert.ok(sourceTa !== null)
    await act(async () => {
      controller.setDraft('- source item')
    })
    await act(async () => {
      sourceTa.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    assert.equal(submits.length, 4, 'plain Enter inside source list item does not submit')
    await act(async () => {
      sourceTa.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }))
    })
    assert.equal(submits.length, 5, 'Ctrl+Enter inside source list item submits')
    assert.equal(submits[4]!.text, '- source item')
  })

  test('WYSIWYG `/` and `@` completions replace trigger token via replaceBeforeCursor and keep popover open on editor focus', { timeout: 60_000 }, async () => {
    let controller!: ComposerController
    function ControllerProbe(props: ComposerScopeProps) {
      if (props.composer !== undefined) controller = props.composer
      return null
    }
    seedPluginClientModule('builtin:comp-probe', 'index.tsx', { ControllerProbe })

    const conv = makeConv({ id: 202 })
    const store = makeTestStore({
      locale: 'en',
      conversations: [conv],
      profiles: [{ id: 'assistant', name: 'Assistant' }],
      plugins: [
        { id: 'builtin:comp-probe', name: 'probe', version: '1.0.0', enabled: true, status: 'active', hooks: [], actions: [], tools: [], clientHashes: { 'index.tsx': 'seeded' } },
      ],
      uiContributions: [
        {
          pluginId: 'builtin:comp-probe',
          surface: 'plugin.slot',
          spec: { id: 'ctrl-probe', target: COMPOSER_DOCK_SLOT, client: { module: 'index.tsx', export: 'ControllerProbe' } },
        },
        {
          pluginId: 'p-mentions',
          surface: 'composer.completer',
          spec: { id: 'users', label: 'Agents', trigger: '@', source: { kind: 'doc', name: 'agents', itemsField: 'items' } },
        },
      ],
      pluginDocs: {
        'p-mentions/agents': { items: [{ id: 'alice', label: '@alice', insertText: '@alice ' }] },
      },
    })

    const { host } = mount(
      e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: null })),
    )
    const pm = await waitForWysiwyg(host)

    // 1. Seed formatted Markdown prefix and paste ` /cl` -> opens CommandPopover for `/clear`.
    await act(async () => {
      controller.setDraft('**bold** text')
    })
    await act(async () => {
      dispatchPlainTextPaste(pm, ' /cl')
    })
    await waitForCondition(() => host.querySelector('.composer-popover') !== null)
    const slashPopover = host.querySelector<HTMLElement>('.composer-popover')!
    assert.ok(slashPopover.textContent?.includes('/clear'))

    // Focusing/clicking inside the active editor host must never prematurely dismiss the popover.
    await act(async () => {
      pm.dispatchEvent(new Event('pointerdown', { bubbles: true }))
      pm.focus()
    })
    assert.ok(host.querySelector('.composer-popover') !== null, 'editorRootRef keeps popover open on editor interaction')

    await act(async () => {
      pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => host.querySelector('.composer-popover') === null)
    assert.equal(controller.draft, '**bold** text /clear', 'replaceBeforeCursor preserves formatting and replaces only /cl')
    // Ensure microtask queue never spuriously re-opens CommandPopover on `/clear`.
    await act(async () => {
      await Promise.resolve()
    })
    assert.ok(host.querySelector('.composer-popover') === null, 'CommandPopover remains closed after picking /clear')

    // 2. `@` completion via replaceBeforeCursor in WYSIWYG.
    await act(async () => {
      controller.setDraft('')
    })
    await act(async () => {
      dispatchPlainTextPaste(pm, 'Ask @al')
    })
    await waitForCondition(() => host.querySelector('.composer-completion-popover') !== null)
    assert.ok(host.querySelector('.composer-completion-popover')!.textContent?.includes('@alice'))

    await act(async () => {
      pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    await waitForCondition(() => host.querySelector('.composer-completion-popover') === null)
    assert.equal(controller.draft, 'Ask @alice ')
  })

  test('ComposerController.setDraft, insertText, send-failure rollback, and ArrowUp recall work seamlessly in WYSIWYG mode', { timeout: 60_000 }, async () => {
    let controller!: ComposerController
    function ControllerProbe(props: ComposerScopeProps) {
      if (props.composer !== undefined) controller = props.composer
      return null
    }
    seedPluginClientModule('builtin:ctrl-probe', 'index.tsx', { ControllerProbe })

    let shouldFailSend = true
    conversationsApi.submitInput = (async () => {
      if (shouldFailSend) throw new Error('network down')
      return { submissionId: 'ok-1' }
    }) as typeof conversationsApi.submitInput

    const conv = makeConv({ id: 203 })
    const detail: ConversationDetail = {
      ...conv,
      entries: [{ id: '1', kind: 'helmx.input', data: { text: '**Important** prompt', origin: 'human' } }],
    }
    const store = makeTestStore({
      locale: 'en',
      conversations: [conv],
      conversationDetails: { 203: detail },
      plugins: [
        { id: 'builtin:ctrl-probe', name: 'probe', version: '1.0.0', enabled: true, status: 'active', hooks: [], actions: [], tools: [], clientHashes: { 'index.tsx': 'seeded' } },
      ],
      uiContributions: [
        {
          pluginId: 'builtin:ctrl-probe',
          surface: 'plugin.slot',
          spec: { id: 'ctrl-probe', target: COMPOSER_DOCK_SLOT, client: { module: 'index.tsx', export: 'ControllerProbe' } },
        },
      ],
    })

    const { host } = mount(
      e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: null })),
    )
    const pm = await waitForWysiwyg(host)

    await act(async () => {
      controller.setDraft('**Hello** text')
      await new Promise((r) => setTimeout(r, 20))
    })
    assert.equal(controller.draft, '**Hello** text')
    assert.ok(pm.querySelector('strong')?.textContent === 'Hello')
    assert.ok(document.activeElement === pm, 'setDraft focuses WYSIWYG ProseMirror')

    await act(async () => {
      controller.insertText(' world')
    })
    assert.equal(controller.draft, '**Hello** text world')
    assert.ok(pm.textContent?.includes('Hello text world'))

    // Send fails -> rollback must restore exact string into BOTH controller.draft and ProseMirror DOM!
    await act(async () => {
      await controller.submit().catch(() => {})
    })
    assert.equal(controller.draft, '**Hello** text world')
    assert.ok(pm.textContent?.includes('Hello text world'), 'ProseMirror DOM restores rolled-back text after failed send')

    // Clear and submit cleanly, then ArrowUp recalls the historical human entry into WYSIWYG.
    shouldFailSend = false
    await act(async () => {
      await controller.submit()
    })
    assert.equal(controller.draft, '')
    assert.equal(pm.getAttribute('data-empty'), 'true')

    await act(async () => {
      pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
    })
    assert.equal(controller.draft, '**Important** prompt')
    assert.ok(pm.querySelector('strong')?.textContent === 'Important')
    assert.ok(host.querySelector('.composer-edit-banner') !== null)

    await act(async () => {
      pm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.equal(controller.draft, '')
    assert.ok(host.querySelector('.composer-edit-banner') === null)
  })

  test('non-image file paste and OS file drop inside WYSIWYG editor host upload attachments safely', { timeout: 60_000 }, async () => {
    const uploadedNames: string[] = []
    conversationsApi.uploadArtifact = (async (_id, file) => {
      uploadedNames.push(file.name)
      return {
        id: `art-${uploadedNames.length}`,
        name: file.name,
        mimeType: file.type,
        size: file.size,
        createdAt: Date.now(),
      }
    }) as typeof conversationsApi.uploadArtifact

    const conv = makeConv({ id: 204 })
    const store = makeTestStore({ locale: 'en', conversations: [conv] })
    const { host } = mount(
      e(HostStoreProviders, { value: store }, e(Composer, { conversation: conv, prefill: null })),
    )
    const pm = await waitForWysiwyg(host)

    const textFile = new File(['hello notes'], 'notes.txt', { type: 'text/plain' })
    await act(async () => {
      const ev = new Event('paste', { bubbles: true, cancelable: true })
      Object.defineProperty(ev, 'clipboardData', { value: { files: [textFile] } })
      pm.dispatchEvent(ev)
    })
    await waitForCondition(() => host.querySelectorAll('.attachment-chip').length === 1)
    assert.deepEqual(uploadedNames, ['notes.txt'])

    const editorHost = host.querySelector<HTMLElement>('.composer-editor-host')!
    const logFile = new File(['trace log'], 'build.log', { type: 'text/plain' })
    await act(async () => {
      const dropEv = new Event('drop', { bubbles: true, cancelable: true })
      Object.defineProperty(dropEv, 'dataTransfer', { value: { files: [logFile], types: ['Files'] } })
      editorHost.dispatchEvent(dropEv)
    })
    await waitForCondition(() => host.querySelectorAll('.attachment-chip').length === 2)
    assert.deepEqual(uploadedNames, ['notes.txt', 'build.log'])
  })
})
