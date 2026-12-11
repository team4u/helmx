/**
 * DOM & integration tests for context-aware OmniboxModal and useSearchFocusAnchor:
 * - Scope tabs (`All`, `Pages & Settings`, `Commands`, `Conversations`) + `Tab`/`Shift+Tab` cycling + `View all N · Tab`
 * - Primary `Enter`, split `Mod+Enter`, secondary `Alt+Enter` & inline secondary action button
 * - Context Pill UI (`In <Label> ×`), toggle via scope bar or inline section button, Backspace/Esc layering, `>`/`#` suspension
 * - First-Paint Anchor anti-race when async `surface-context` hits insert above painted sync rows
 * - 0ms SWR empty-state `/api/omnibox/suggest` caching + stale-while-revalidate refresh + honest failure notices
 * - Surface-specific scenarios: plugin screen, models center, and conversation surface
 * - Single debounced `/api/omnibox/search` call with surface & `contextOnly` query params, AbortController, safe `<mark>` highlights
 * - `useSearchFocusAnchor` landing highlight never serialized to URL hash
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'vitest'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import type {
  ConversationSummary,
  OmniboxSearchResponse,
  OmniboxSuggestResponse,
  PluginConfigCatalogEntry,
  PluginSummary,
  PluginUiContribution,
} from '@helmx/protocol/browser'
import { ensureHappyDom, resetHappyDom, typeIntoControl } from './helpers/dom-harness.js'
import { makeTestStore } from './helpers/store.js'

ensureHappyDom()

const { HostStoreProviders } = await import('./helpers/host-store.js')
const { readHostStyles } = await import('./helpers/host-styles.js')
const { OmniboxModal } = await import('../src/omnibox/OmniboxModal.js')
const { clearOmniboxSuggestCache } = await import('../src/omnibox/use-omnibox-search.js')
const { clearOmniboxQueryHistory } = await import('../src/omnibox/query-history.js')
const { useSearchFocusAnchor, SEARCH_FOCUS_HIGHLIGHT_CLASS } = await import('../src/lib/use-search-focus-anchor.js')
const { formatLocationHash } = await import('../src/lib/url-hash-model.js')
const { OMNIBOX_FRECENCY_STORAGE_KEY } = await import('../src/omnibox/frecency.js')

function makeConversation(id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id,
    title: `Topic ${id}`,
    profileId: 'coder',
    tags: [],
    ownedBy: 'human',
    nodeId: 'local',
    cwd: '/work',
    model: 'faux/model',
    thinkingLevel: '',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 0,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: id * 1000,
    updatedAt: id * 1000,
    ...overrides,
  }
}

function makePlugin(id: string, name: string, enabled = true): PluginSummary {
  return {
    id,
    name: { en: name, 'zh-CN': name },
    version: '1.0.0',
    enabled,
    hooks: [],
    actions: [],
    tools: [],
  }
}

async function settle(ms = 0): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

function getInput(): HTMLInputElement {
  const el = document.querySelector<HTMLInputElement>('.palette-header input')
  assert.ok(el !== null, 'omnibox search input should be rendered')
  return el
}

function getRows(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('.palette-listbox [data-idx].nav-item')]
}

describe('omnibox-modal', () => {
  let host: HTMLDivElement
  let root: Root
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    resetHappyDom()
    clearOmniboxSuggestCache()
    clearOmniboxQueryHistory()
    window.localStorage.removeItem(OMNIBOX_FRECENCY_STORAGE_KEY)
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
  })

  afterEach(async () => {
    globalThis.fetch = originalFetch
    clearOmniboxSuggestCache()
    clearOmniboxQueryHistory()
    await act(async () => {
      root.unmount()
    })
    host.remove()
  })

  test('scope tabs cycle on Tab/Shift+Tab without leaving input and View all jumps to dedicated scope', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ query: 'skill', messages: [], pluginItems: [] } satisfies OmniboxSearchResponse), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch

    const skills = Array.from({ length: 8 }, (_, idx) => ({
      id: `skill-${idx}`,
      name: `Skill Alpha ${idx}`,
      description: 'Reusable automation skill',
      source: 'data' as const,
      references: [],
    }))

    const store = makeTestStore({
      activeModal: { kind: 'command-palette' },
      skills,
      conversations: [makeConversation(1, { title: 'Skill planning' })],
    })

    await act(async () => {
      root.render(
        <HostStoreProviders value={store}>
          <OmniboxModal onClose={() => {}} searchDebounceMs={20} />
        </HostStoreProviders>,
      )
    })
    await settle()

    const input = getInput()
    // Empty state on conversation surface hides the 8 skills
    assert.equal(getRows().some((row) => row.textContent?.includes('Skill Alpha 0')), false)

    // Type query -> All scope caps pages at 5 and shows "View all N · Tab" button
    await act(async () => {
      typeIntoControl(input, 'Skill Alpha')
    })
    await settle(40)

    const viewAllBtn = document.querySelector<HTMLButtonElement>('.omnibox-view-all-btn')
    assert.ok(viewAllBtn !== null, 'truncated section should render View all button')
    assert.ok(viewAllBtn.textContent?.includes('View all 8'))

    // Tab cycles All -> Tabs -> Conversations -> Pages & Settings without leaving input
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    })
    const tabsTab = document.querySelector<HTMLElement>('[data-omnibox-scope="tabs"][data-state="active"], [data-omnibox-scope="tabs"].is-active')
    assert.ok(tabsTab !== null, 'first Tab should switch active scope to tabs')
    assert.ok(document.activeElement === input, 'focus must stay on the search input after Tab')

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    })
    const convTab = document.querySelector<HTMLElement>('[data-omnibox-scope="conversations"][data-state="active"], [data-omnibox-scope="conversations"].is-active')
    assert.ok(convTab !== null, 'second Tab should switch active scope to conversations')

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    })
    const activeTab = document.querySelector<HTMLElement>('[data-omnibox-scope="pages"][data-state="active"], [data-omnibox-scope="pages"].is-active')
    assert.ok(activeTab !== null, 'third Tab should switch active scope to pages')
    assert.ok(document.activeElement === input, 'focus must stay on the search input after Tab')
    assert.equal(
      getRows().filter((row) => row.textContent?.includes('Skill Alpha')).length,
      8,
      'dedicated Pages scope should display all 8 matched skills',
    )

    // Shift+Tab cycles backwards Pages -> Conversations -> Tabs -> All
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }))
    })
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }))
    })
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }))
    })
    const allTab = document.querySelector<HTMLElement>('[data-omnibox-scope="all"][data-state="active"], [data-omnibox-scope="all"].is-active')
    assert.ok(allTab !== null, 'Shift+Tab should cycle back to all')

    // Clicking "View all" jumps directly to Pages scope
    const jumpBtn = document.querySelector<HTMLButtonElement>('.omnibox-view-all-btn')
    assert.ok(jumpBtn !== null)
    await act(async () => {
      jumpBtn.click()
    })
    assert.equal(
      getRows().filter((row) => row.textContent?.includes('Skill Alpha')).length,
      8,
    )
  })

  test('primary Enter, split Mod+Enter, and Alt+Enter / button secondary action on single-entity dedup rows', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ query: 'coder', messages: [], pluginItems: [] } satisfies OmniboxSearchResponse), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch

    const opened: Array<{ target: unknown; opts: unknown }> = []
    let closedCount = 0
    const store = makeTestStore({
      activeModal: { kind: 'command-palette' },
      profiles: [{ id: 'coder', name: 'Coder' }],
      primaryTarget: { kind: 'overview' },
    })
    const origOpen = store.actions.openTarget
    ;(store.actions as unknown as { openTarget: (t: unknown, o?: unknown) => void }).openTarget = (target, opts) => {
      opened.push({ target, opts })
      origOpen(target as never, opts as never)
    }

    const renderModal = async () => {
      await act(async () => {
        root.render(
          <HostStoreProviders value={store}>
            <OmniboxModal onClose={() => { closedCount += 1 }} searchDebounceMs={20} />
          </HostStoreProviders>,
        )
      })
      await settle()
    }

    // 1) Alt+Enter triggers secondary action: Configure Profile -> #/settings/profiles/coder
    await renderModal()
    let input = getInput()
    await act(async () => {
      typeIntoControl(input, 'coder')
    })
    await settle()

    const coderRow = getRows().find((r) => r.dataset.omniboxId === 'profile:coder')
    assert.ok(coderRow !== undefined)
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', altKey: true, bubbles: true }))
    })
    assert.equal(closedCount, 1)
    assert.deepEqual(opened[0]?.target, { kind: 'profiles', profileId: 'coder' })

    // 2) Clicking inline secondary action button also configures profile cleanly
    await act(async () => {
      root.unmount()
    })
    root = createRoot(host)
    await renderModal()
    input = getInput()
    await act(async () => {
      typeIntoControl(input, 'coder')
    })
    await settle()
    const secondaryBtn = document.querySelector<HTMLButtonElement>('[data-omnibox-id="profile:coder"] .omnibox-secondary-btn')
    assert.ok(secondaryBtn !== null)
    await act(async () => {
      secondaryBtn.click()
    })
    assert.equal(closedCount, 2)
    assert.deepEqual(opened[1]?.target, { kind: 'profiles', profileId: 'coder' })

    // 3) Ctrl+Enter opens primary target in right split
    await act(async () => {
      root.unmount()
    })
    root = createRoot(host)
    await renderModal()
    input = getInput()
    await act(async () => {
      typeIntoControl(input, 'coder')
    })
    await settle()
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }))
    })
    assert.equal(closedCount, 3)
    assert.deepEqual(opened[2]?.target, { kind: 'agent', profileId: 'coder' })
    assert.deepEqual(opened[2]?.opts, { split: true })
  })

  test('async /api/omnibox/search: Sync-Upper selection pinning, surface params serialization, AbortController, safe <mark> highlights, and honest degraded notices', async () => {
    const requests: Array<{ url: string; signal: AbortSignal | undefined; resolve: (res: Response) => void }> = []
    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
      const urlStr = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url
      return new Promise<Response>((resolve) => {
        requests.push({ url: urlStr, signal: init?.signal ?? undefined, resolve })
      })
    }) as typeof fetch

    const store = makeTestStore({
      activeModal: { kind: 'command-palette' },
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [
        makeConversation(1, { title: 'Active thread', profileId: 'coder' }),
        makeConversation(11, { title: 'Deploy notes', profileId: 'coder' }),
      ],
      skills: [
        { id: 'deploy-one', name: 'Deploy One', description: 'First deploy skill', source: 'data', references: [] },
        { id: 'deploy-two', name: 'Deploy Two', description: 'Second deploy skill', source: 'data', references: [] },
      ],
    })

    await act(async () => {
      root.render(
        <HostStoreProviders value={store}>
          <OmniboxModal onClose={() => {}} searchDebounceMs={25} />
        </HostStoreProviders>,
      )
    })
    await settle()
    // Conversation surface must NOT fire `/api/omnibox/suggest`
    assert.equal(requests.length, 0)

    const input = getInput()
    await act(async () => {
      typeIntoControl(input, 'dep')
    })
    await settle(40)
    assert.equal(requests.length, 1)
    assert.ok(requests[0]!.url.includes('/api/omnibox/search'))
    assert.ok(requests[0]!.url.includes('surface=conversation'))
    assert.ok(requests[0]!.url.includes('conversationId=1'))
    assert.ok(requests[0]!.url.includes('profileId=coder'))

    // Typing continuation aborts first in-flight request
    await act(async () => {
      typeIntoControl(input, 'deploy')
    })
    assert.equal(requests[0]!.signal?.aborted, true, 'superseding query must abort prior request')

    // On conversation surface, `conversations` precedes `pages`: rows are [conv:11, skill:deploy-one, skill:deploy-two]
    // User navigates down to `skill:deploy-one` BEFORE async results arrive
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    const activeBefore = document.querySelector<HTMLElement>('.palette-listbox [aria-selected="true"]')
    assert.equal(activeBefore?.dataset.omniboxId, 'skill:deploy-one')

    await settle(40)
    assert.equal(requests.length, 2)

    // Async payload arrives with plugin hit, FTS message with HTML & highlights, AND degraded warnings
    const payload: OmniboxSearchResponse = {
      query: 'deploy',
      messages: [
        {
          conversationId: 99,
          entryId: 101,
          title: '<b>Release</b>',
          snippet: 'run <script>deploy</script> now',
          highlights: [{ start: 12, end: 18 }],
        },
      ],
      pluginItems: [
        {
          id: 'builtin:workflow/wf-1',
          pluginId: 'builtin:workflow',
          itemId: 'wf-1',
          kind: 'resource',
          title: { en: 'Deploy Pipeline #1', 'zh-CN': '部署流水线 #1' },
          target: 'screen:builtin:workflow/runs?runId=wf-1',
          score: 95,
        },
      ],
      messagesUnavailable: false,
      failedPlugins: ['ext:slow'],
    }

    await act(async () => {
      requests[1]!.resolve(
        new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } }),
      )
      await Promise.resolve()
    })
    await settle()

    // Pinned selection NEVER jumps when async lower-zone results arrive!
    const activeAfter = document.querySelector<HTMLElement>('.palette-listbox [aria-selected="true"]')
    assert.equal(activeAfter?.dataset.omniboxId, 'skill:deploy-one')

    // Async divider separates upper sync rows from lower async rows
    assert.ok(document.querySelector('.omnibox-zone-divider') !== null)
    // Safe React <mark> escapes HTML tags (zero injected <script> elements)
    assert.equal(document.querySelectorAll('.palette-listbox script').length, 0)
    const msgMarks = [...document.querySelectorAll('.palette-hit-snippet mark.palette-highlight')].map((m) => m.textContent)
    assert.deepEqual(msgMarks, ['deploy'])

    // Honest degraded callout displays failed plugin ID
    const notice = document.querySelector('.palette-status-notice')
    assert.ok(notice !== null)
    assert.ok(notice.textContent?.includes('ext:slow'))

    // Clicking an async plugin resource hit must NOT pollute localStorage frecency LRU
    const pluginHitRow = getRows().find((r) => r.dataset.omniboxId === 'plugin-hit:builtin:workflow/wf-1')
    assert.ok(pluginHitRow !== undefined)
    await act(async () => {
      pluginHitRow.click()
    })
    assert.equal(window.localStorage.getItem(OMNIBOX_FRECENCY_STORAGE_KEY), null)

    // Strict `#999` pin skips remote `/api/omnibox/search` and shows "No matching results"
    const prevRequestCount = requests.length
    await act(async () => {
      typeIntoControl(input, '#999')
    })
    await settle(40)
    assert.equal(requests.length, prevRequestCount, 'exact #id pin must not trigger remote search')
    const emptyStatus = document.querySelector('.palette-empty')
    assert.ok(emptyStatus !== null)
    assert.ok(emptyStatus.textContent?.includes('No matching results'))
  })

  test('plugin screen: 0ms SWR empty-state suggest, First-Paint Anchor anti-race, Context Pill UI, and Backspace / Esc layering', async () => {
    const fetchLog: string[] = []
    let pendingSearchResolve: ((res: Response) => void) | undefined
    let pendingSuggestResolve: ((res: Response) => void) | undefined
    let deferNextSuggest = false
    let suggestCount = 0
    let fakeNow = 10_000

    globalThis.fetch = ((url: string | URL | Request) => {
      const urlStr = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url
      fetchLog.push(urlStr)
      if (urlStr.includes('/api/omnibox/suggest')) {
        suggestCount += 1
        const seq = suggestCount
        const makeRes = () => {
          const payload: OmniboxSuggestResponse = {
            surface: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library', params: { folder: 'work' } },
            items: [
              {
                id: `ext:notes/recent-${seq}`,
                pluginId: 'ext:notes',
                itemId: `recent-${seq}`,
                kind: 'resource',
                title: { en: `Recent Note #${seq}`, 'zh-CN': `最近笔记 #${seq}` },
                target: `screen:ext:notes/library?note=recent-${seq}`,
                score: 90,
                contextMatch: 'primary',
              },
            ],
          }
          return new Response(JSON.stringify(payload), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        if (deferNextSuggest) {
          deferNextSuggest = false
          return new Promise<Response>((resolve) => {
            pendingSuggestResolve = () => resolve(makeRes())
          })
        }
        return Promise.resolve(makeRes())
      }
      if (urlStr.includes('/api/omnibox/search')) {
        return new Promise<Response>((resolve) => {
          pendingSearchResolve = resolve
        })
      }
      return Promise.resolve(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }))
    }) as typeof fetch

    const plugin = makePlugin('ext:notes', 'Notes')
    const uiContributions: PluginUiContribution[] = [
      {
        pluginId: 'ext:notes',
        surface: 'screen',
        spec: {
          id: 'library',
          label: { en: 'Notes Library', 'zh-CN': '笔记库' },
          icon: 'book-open',
        },
      },
    ]

    let closed = false
    const store = makeTestStore({
      activeModal: { kind: 'command-palette' },
      primaryTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library', params: { folder: 'work' } },
      plugins: [plugin],
      uiContributions,
      skills: [
        { id: 'deploy-skill', name: 'Deploy Skill', description: 'Global deploy skill', source: 'data', references: [] },
      ],
    })

    // 1) Mount on plugin screen -> 0ms `/api/omnibox/suggest` fires immediately & populates `surface-context`
    await act(async () => {
      root.render(
        <HostStoreProviders value={store}>
          <OmniboxModal onClose={() => { closed = true }} searchDebounceMs={20} suggestNow={() => fakeNow} />
        </HostStoreProviders>,
      )
    })
    await settle()

    assert.equal(suggestCount, 1)
    assert.ok(fetchLog[0]!.includes('/api/omnibox/suggest'))
    assert.ok(fetchLog[0]!.includes('surface=screen'))
    assert.ok(fetchLog[0]!.includes('pluginId=ext%3Anotes'))
    assert.ok(fetchLog[0]!.includes('screenId=library'))
    assert.ok(fetchLog[0]!.includes('surfaceParams='))

    const surfaceHeader = document.querySelector<HTMLElement>('[data-omnibox-section="surface-context"]')
    assert.ok(surfaceHeader !== null)
    assert.ok(surfaceHeader.textContent?.includes('In Notes Library'))
    assert.ok(getRows().some((r) => r.dataset.omniboxId === 'plugin-hit:ext:notes/recent-1'))

    // 2) Re-open within 30s TTL -> serves cached item immediately with ZERO extra `/api/omnibox/suggest` requests
    fakeNow += 10_000
    await act(async () => {
      root.unmount()
    })
    root = createRoot(host)
    await act(async () => {
      root.render(
        <HostStoreProviders value={store}>
          <OmniboxModal onClose={() => { closed = true }} searchDebounceMs={20} suggestNow={() => fakeNow} />
        </HostStoreProviders>,
      )
    })
    await settle()
    assert.equal(suggestCount, 1, 'fresh SWR cache hit must not refetch')
    assert.ok(getRows().some((r) => r.dataset.omniboxId === 'plugin-hit:ext:notes/recent-1'))

    // 3) Advance clock past 30s TTL and re-open -> stale-while-revalidate paints `#1` immediately while revalidating `#2`
    fakeNow += 35_000
    deferNextSuggest = true
    await act(async () => {
      root.unmount()
    })
    root = createRoot(host)
    await act(async () => {
      root.render(
        <HostStoreProviders value={store}>
          <OmniboxModal onClose={() => { closed = true }} searchDebounceMs={20} suggestNow={() => fakeNow} />
        </HostStoreProviders>,
      )
    })
    await settle()
    assert.equal(suggestCount, 2, 'expired SWR entry should trigger background revalidation')
    assert.ok(getRows().some((r) => r.dataset.omniboxId === 'plugin-hit:ext:notes/recent-1'), 'stale cached item renders immediately while revalidating')
    assert.ok(pendingSuggestResolve !== undefined)

    await act(async () => {
      pendingSuggestResolve!(new Response('{}'))
      await Promise.resolve()
    })
    await settle()
    assert.ok(getRows().some((r) => r.dataset.omniboxId === 'plugin-hit:ext:notes/recent-2'), 'fresh revalidated item replaces stale entry')

    // 4) First-Paint Anchor anti-race: type "deploy" -> sync row `skill:deploy-skill` paints at 0ms ->
    //    late async `surface-context` note inserts ABOVE it -> selection stays anchored on `skill:deploy-skill`!
    const input = getInput()
    await act(async () => {
      typeIntoControl(input, 'deploy')
    })
    await settle(35)
    assert.ok(pendingSearchResolve !== undefined)
    assert.equal(getRows()[0]?.dataset.omniboxId, 'skill:deploy-skill')
    assert.equal(
      document.querySelector<HTMLElement>('.palette-listbox [aria-selected="true"]')?.dataset.omniboxId,
      'skill:deploy-skill',
    )

    const asyncNotesPayload: OmniboxSearchResponse = {
      query: 'deploy',
      messages: [],
      pluginItems: [
        {
          id: 'ext:notes/deploy-doc',
          pluginId: 'ext:notes',
          itemId: 'deploy-doc',
          kind: 'resource',
          title: 'Deploy Architecture Note',
          target: 'screen:ext:notes/library?note=deploy-doc',
          score: 96,
          contextMatch: 'primary',
        },
      ],
    }
    await act(async () => {
      pendingSearchResolve!(
        new Response(JSON.stringify(asyncNotesPayload), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      await Promise.resolve()
    })
    await settle()

    // Async primary note inserted at rows[0] ABOVE `skill:deploy-skill` (rows[1]),
    // yet First-Paint Anchor keeps active selection pinned on `skill:deploy-skill`!
    const rowsAfterAsync = getRows()
    assert.equal(rowsAfterAsync[0]?.dataset.omniboxId, 'plugin-hit:ext:notes/deploy-doc')
    assert.equal(rowsAfterAsync[1]?.dataset.omniboxId, 'skill:deploy-skill')
    assert.equal(
      document.querySelector<HTMLElement>('.palette-listbox [aria-selected="true"]')?.dataset.omniboxId,
      'skill:deploy-skill',
      'First-Paint Anchor must prevent late async above-insertion from hijacking blind Enter',
    )

    // ArrowUp smoothly reaches the newly arrived primary note hit at rows[0]
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }))
    })
    assert.equal(
      document.querySelector<HTMLElement>('.palette-listbox [aria-selected="true"]')?.dataset.omniboxId,
      'plugin-hit:ext:notes/deploy-doc',
    )

    // 5) Click inline "Filter to Notes Library" section button -> activates Context Pill inside header & passes `contextOnly=true`!
    const sectionFilterBtn = document.querySelector<HTMLButtonElement>('[data-omnibox-section-filter="true"]')
    assert.ok(sectionFilterBtn !== null)
    pendingSearchResolve = undefined
    await act(async () => {
      sectionFilterBtn.click()
    })
    await settle(35)

    const pill = document.querySelector<HTMLElement>('[data-omnibox-context-pill="active"]')
    assert.ok(pill !== null, 'Context Pill must render inside header when contextOnly is active')
    assert.ok(pill.textContent?.includes('In Notes Library'))
    assert.ok(fetchLog[fetchLog.length - 1]!.includes('contextOnly=true'))
    // Global skill is filtered out under Context Pill
    assert.equal(getRows().some((r) => r.dataset.omniboxId === 'skill:deploy-skill'), false)

    // Leading `>` suspends Context Pill cleanly
    await act(async () => {
      typeIntoControl(input, '> theme')
    })
    assert.equal(
      document.querySelector<HTMLElement>('[data-omnibox-context-pill="active"]')?.dataset.suspended,
      'true',
    )
    assert.ok(getRows().some((r) => r.dataset.omniboxId === 'builtin:toggle-theme'))

    // Clear query, then Backspace on empty query removes Context Pill cleanly
    await act(async () => {
      typeIntoControl(input, '')
    })
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true }))
    })
    assert.ok(document.querySelector('[data-omnibox-context-pill="active"]') === null)

    // Re-enable Context Pill via scope-bar toggle button, switch scope to `pages`, and verify layered Esc:
    // Esc 1 (clear-context-only) -> Esc 2 (reset-scope) -> Esc 3 (close-modal)
    const toggleBtn = document.querySelector<HTMLButtonElement>('[data-omnibox-context-toggle="true"]')
    assert.ok(toggleBtn !== null)
    await act(async () => {
      toggleBtn.click()
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    })
    assert.ok(document.querySelector('[data-omnibox-context-pill="active"]') !== null)

    // Esc 1 clears Context Pill (keeps scope & modal open)
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.ok(document.querySelector('[data-omnibox-context-pill="active"]') === null)
    assert.equal(closed, false)

    // Esc 2 resets scope to All
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.equal(closed, false)

    // Esc 3 closes modal
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.equal(closed, true)
  })

  test('models center empty state shows gateway context command, defaults, configured providers, and honest suggest failure notice', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'backend unavailable' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch

    const store = makeTestStore({
      activeModal: { kind: 'command-palette' },
      primaryTarget: { kind: 'models' },
      providers: [
        {
          id: 'acme-gw',
          label: 'Acme Gateway',
          baseUrl: 'https://acme.example.com/v1',
          protocol: 'openai',
          models: ['gpt-5'],
          enabled: true,
        },
      ],
      credentials: [{ id: 'acme-gw', configured: true }],
    })

    await act(async () => {
      root.render(
        <HostStoreProviders value={store}>
          <OmniboxModal onClose={() => {}} searchDebounceMs={20} />
        </HostStoreProviders>,
      )
    })
    await settle(20)

    const rowIds = getRows().map((r) => r.dataset.omniboxId)
    assert.ok(rowIds.includes('builtin:create-model-gateway'), 'models center promotes create-model-gateway')
    assert.ok(rowIds.includes('builtin:open-models-defaults'), 'models center curates global defaults')
    assert.ok(rowIds.includes('provider:acme-gw'), 'models center curates configured providers')

    const notice = document.querySelector('.palette-status-notice')
    assert.ok(notice !== null, 'failed suggest call renders honest degraded notice')
    assert.ok(notice.textContent?.includes('Contextual suggestions are temporarily unavailable'))
  })

  test('regressions: non-prefix edit First-Paint Anchor, plugin-disable SWR invalidation, partial-failure SWR retry, and zero surface-switch flash', async () => {
    let fakeNow = 20_000
    let pendingSearchResolve: ((res: Response) => void) | undefined
    let pendingSuggestResolve: ((res: Response) => void) | undefined
    let deferNextSuggest = false
    let tiersSuggestCalls = 0
    let partialSuggestCalls = 0
    let tiersEnabledOnServer = true

    globalThis.fetch = ((url: string | URL | Request) => {
      const urlStr = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url
      if (urlStr.includes('/api/omnibox/suggest')) {
        if (urlStr.includes('surface=models')) {
          tiersSuggestCalls += 1
          const payload: OmniboxSuggestResponse = {
            surface: { kind: 'models' },
            items: tiersEnabledOnServer
              ? [
                  {
                    id: 'builtin:tiers/fast',
                    pluginId: 'builtin:tiers',
                    itemId: 'fast',
                    kind: 'resource',
                    title: 'Fast Tier',
                    target: 'models',
                    score: 90,
                    contextMatch: 'domain',
                  },
                ]
              : [],
          }
          return Promise.resolve(
            new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } }),
          )
        }
        if (urlStr.includes('pluginId=ext%3Aother')) {
          const makeOther = () =>
            new Response(
              JSON.stringify({
                surface: { kind: 'screen', pluginId: 'ext:other', screenId: 'board' },
                items: [
                  {
                    id: 'ext:other/board-1',
                    pluginId: 'ext:other',
                    itemId: 'board-1',
                    kind: 'resource',
                    title: 'Other Board Item',
                    target: 'screen:ext:other/board',
                    score: 90,
                    contextMatch: 'primary',
                  },
                ],
              } satisfies OmniboxSuggestResponse),
              { status: 200, headers: { 'content-type': 'application/json' } },
            )
          if (deferNextSuggest) {
            deferNextSuggest = false
            return new Promise<Response>((resolve) => {
              pendingSuggestResolve = () => resolve(makeOther())
            })
          }
          return Promise.resolve(makeOther())
        }
        // ext:notes screen: 1st call returns partial failure, 2nd call recovers cleanly
        partialSuggestCalls += 1
        const payload: OmniboxSuggestResponse =
          partialSuggestCalls === 1
            ? {
                surface: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library' },
                items: [
                  {
                    id: 'ext:notes/partial-1',
                    pluginId: 'ext:notes',
                    itemId: 'partial-1',
                    kind: 'resource',
                    title: 'Partial Note',
                    target: 'screen:ext:notes/library',
                    score: 80,
                    contextMatch: 'primary',
                  },
                ],
                failedPlugins: ['ext:slow'],
              }
            : {
                surface: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library' },
                items: [
                  {
                    id: 'ext:notes/recovered-2',
                    pluginId: 'ext:notes',
                    itemId: 'recovered-2',
                    kind: 'resource',
                    title: 'Recovered Note',
                    target: 'screen:ext:notes/library',
                    score: 95,
                    contextMatch: 'primary',
                  },
                ],
              }
        return Promise.resolve(
          new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } }),
        )
      }
      if (urlStr.includes('/api/omnibox/search')) {
        return new Promise<Response>((resolve) => {
          pendingSearchResolve = resolve
        })
      }
      return Promise.resolve(new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }))
    }) as typeof fetch

    // (1) Non-prefix query edit (`"alpha"` settled -> replace with `"beta"`) must NOT flash stale `"alpha"` note
    //     and MUST still protect `"beta"`'s First-Paint Anchor when `"beta"`'s primary note arrives above `skill:beta-skill`!
    const notesStore = makeTestStore({
      activeModal: { kind: 'command-palette' },
      primaryTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library' },
      plugins: [makePlugin('ext:notes', 'Notes'), makePlugin('ext:other', 'Other')],
      uiContributions: [
        { pluginId: 'ext:notes', surface: 'screen', spec: { id: 'library', label: 'Notes Library' } },
        { pluginId: 'ext:other', surface: 'screen', spec: { id: 'board', label: 'Other Board' } },
      ],
      skills: [
        { id: 'alpha-skill', name: 'Alpha Skill', description: 'Alpha helper', source: 'data', references: [] },
        { id: 'beta-skill', name: 'Beta Skill', description: 'Beta helper', source: 'data', references: [] },
      ],
    })

    await act(async () => {
      root.render(
        <HostStoreProviders value={notesStore}>
          <OmniboxModal onClose={() => {}} searchDebounceMs={20} suggestNow={() => fakeNow} />
        </HostStoreProviders>,
      )
    })
    await settle()

    // Partial failure suggest from call 1 rendered AND will NOT stay frozen for 30s on reopen
    assert.equal(partialSuggestCalls, 1)
    assert.ok(getRows().some((r) => r.dataset.omniboxId === 'plugin-hit:ext:notes/partial-1'))

    const input = getInput()
    // Settle search for "alpha"
    await act(async () => {
      typeIntoControl(input, 'alpha')
    })
    await settle(35)
    assert.ok(pendingSearchResolve !== undefined)
    await act(async () => {
      pendingSearchResolve!(
        new Response(
          JSON.stringify({
            query: 'alpha',
            messages: [],
            pluginItems: [
              {
                id: 'ext:notes/note-alpha',
                pluginId: 'ext:notes',
                itemId: 'note-alpha',
                kind: 'resource',
                title: 'Alpha Note',
                target: 'screen:ext:notes/library?note=alpha',
                score: 95,
                contextMatch: 'primary',
              },
            ],
          } satisfies OmniboxSearchResponse),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      await Promise.resolve()
    })
    await settle()
    assert.equal(getRows()[0]?.dataset.omniboxId, 'plugin-hit:ext:notes/note-alpha')

    // Non-prefix edit to "beta": synchronous render gating drops stale `note-alpha` immediately
    // and First-Paint Anchor pins `skill:beta-skill`!
    pendingSearchResolve = undefined
    await act(async () => {
      typeIntoControl(input, 'beta')
    })
    assert.equal(
      getRows().some((r) => r.dataset.omniboxId === 'plugin-hit:ext:notes/note-alpha'),
      false,
      'stale alpha async item must not flash on non-prefix edit to beta',
    )
    assert.equal(getRows()[0]?.dataset.omniboxId, 'skill:beta-skill')
    assert.equal(
      document.querySelector<HTMLElement>('.palette-listbox [aria-selected="true"]')?.dataset.omniboxId,
      'skill:beta-skill',
    )

    await settle(35)
    assert.ok(pendingSearchResolve !== undefined)
    await act(async () => {
      pendingSearchResolve!(
        new Response(
          JSON.stringify({
            query: 'beta',
            messages: [],
            pluginItems: [
              {
                id: 'ext:notes/note-beta',
                pluginId: 'ext:notes',
                itemId: 'note-beta',
                kind: 'resource',
                title: 'Beta Note',
                target: 'screen:ext:notes/library?note=beta',
                score: 96,
                contextMatch: 'primary',
              },
            ],
          } satisfies OmniboxSearchResponse),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      await Promise.resolve()
    })
    await settle()

    // `note-beta` inserted at rows[0] above `skill:beta-skill`, yet selection stays anchored on `skill:beta-skill`!
    assert.equal(getRows()[0]?.dataset.omniboxId, 'plugin-hit:ext:notes/note-beta')
    assert.equal(getRows()[1]?.dataset.omniboxId, 'skill:beta-skill')
    assert.equal(
      document.querySelector<HTMLElement>('.palette-listbox [aria-selected="true"]')?.dataset.omniboxId,
      'skill:beta-skill',
      'First-Paint Anchor must remain pinned on beta-skill after non-prefix edit',
    )

    // (2) Re-open `ext:notes/library` within 30s -> partial failure cache entry MUST revalidate immediately (not frozen!)
    fakeNow += 1_000
    await act(async () => {
      root.unmount()
    })
    root = createRoot(host)
    await act(async () => {
      root.render(
        <HostStoreProviders value={notesStore}>
          <OmniboxModal onClose={() => {}} searchDebounceMs={20} suggestNow={() => fakeNow} />
        </HostStoreProviders>,
      )
    })
    await settle()
    assert.equal(partialSuggestCalls, 2, 'cached partial-failure suggest must revalidate on reopen')
    assert.ok(getRows().some((r) => r.dataset.omniboxId === 'plugin-hit:ext:notes/recovered-2'))

    // (3) Switching surface to `ext:other/board` while suggest is pending must NOT flash `ext:notes`'s item!
    deferNextSuggest = true
    await act(async () => {
      notesStore.navActions.applyPrimaryTarget({ kind: 'screen', pluginId: 'ext:other', screenId: 'board' })
    })
    assert.equal(
      getRows().some((r) => r.dataset.omniboxId === 'plugin-hit:ext:notes/recovered-2'),
      false,
      'switching surface must never flash the previous surface suggestions',
    )
    assert.ok(pendingSuggestResolve !== undefined)
    await act(async () => {
      pendingSuggestResolve!(new Response('{}'))
      await Promise.resolve()
    })
    await settle()
    assert.ok(getRows().some((r) => r.dataset.omniboxId === 'plugin-hit:ext:other/board-1'))

    // (4) Plugin-disable invalidates SWR suggest cache immediately (zero ghost suggestions from disabled plugin)
    const modelsStoreEnabled = makeTestStore({
      activeModal: { kind: 'command-palette' },
      primaryTarget: { kind: 'models' },
      plugins: [makePlugin('builtin:tiers', 'Model Tiers', true)],
    })
    await act(async () => {
      root.unmount()
    })
    root = createRoot(host)
    await act(async () => {
      root.render(
        <HostStoreProviders value={modelsStoreEnabled}>
          <OmniboxModal onClose={() => {}} searchDebounceMs={20} suggestNow={() => fakeNow} />
        </HostStoreProviders>,
      )
    })
    await settle()
    assert.equal(tiersSuggestCalls, 1)
    assert.ok(getRows().some((r) => r.dataset.omniboxId === 'plugin-hit:builtin:tiers/fast'))

    // Disable `builtin:tiers` and reopen within 30s TTL -> must invalidate SWR cache and drop disabled plugin hits
    fakeNow += 5_000
    tiersEnabledOnServer = false
    const modelsStoreDisabled = makeTestStore({
      activeModal: { kind: 'command-palette' },
      primaryTarget: { kind: 'models' },
      plugins: [makePlugin('builtin:tiers', 'Model Tiers', false)],
    })
    await act(async () => {
      root.unmount()
    })
    root = createRoot(host)
    await act(async () => {
      root.render(
        <HostStoreProviders value={modelsStoreDisabled}>
          <OmniboxModal onClose={() => {}} searchDebounceMs={20} suggestNow={() => fakeNow} />
        </HostStoreProviders>,
      )
    })
    await settle()
    assert.equal(tiersSuggestCalls, 2, 'disabling a plugin must invalidate cached SWR suggestions immediately')
    assert.equal(
      getRows().some((r) => r.dataset.omniboxId === 'plugin-hit:builtin:tiers/fast'),
      false,
      'disabled plugin ghost items must never appear',
    )
  })

  test('IME guard, layered Esc (IME -> preview -> query -> scope -> close), and plugin command preview / target', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ query: 'x', messages: [], pluginItems: [] } satisfies OmniboxSearchResponse), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch

    const plugin = makePlugin('demo:tools', 'Demo Tools')
    const uiContributions: PluginUiContribution[] = [
      {
        pluginId: 'demo:tools',
        surface: 'commandPalette',
        spec: {
          id: 'inspect',
          title: { en: 'Inspect Tool', 'zh-CN': '检查工具' },
          actionId: 'runInspect',
          client: { module: 'client.js', export: 'InspectView' },
        },
      },
      {
        pluginId: 'demo:tools',
        surface: 'commandPalette',
        spec: {
          id: 'go-archive',
          title: { en: 'Open Archived Overview', 'zh-CN': '打开已归档总览' },
          target: 'overview?bucket=archived',
        },
      },
    ]

    let closed = false
    const store = makeTestStore({
      activeModal: { kind: 'command-palette' },
      plugins: [plugin],
      uiContributions,
    })

    await act(async () => {
      root.render(
        <HostStoreProviders value={store}>
          <OmniboxModal onClose={() => { closed = true }} searchDebounceMs={25} />
        </HostStoreProviders>,
      )
    })
    await settle()

    const input = getInput()
    const previewRow = getRows().find((r) => r.dataset.omniboxId === 'plugin:demo:tools/inspect')
    assert.ok(previewRow !== undefined)
    await act(async () => {
      previewRow.click()
    })
    assert.ok(document.querySelector('.palette-preview') !== null)
    assert.equal(closed, false)

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
      typeIntoControl(input, 'inspect')
    })

    // 1) During IME composition, Escape is ignored
    await act(async () => {
      input.dispatchEvent(new Event('compositionstart'))
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.ok(document.querySelector('.palette-preview') !== null)
    assert.equal(input.value, 'inspect')
    assert.equal(closed, false)

    await act(async () => {
      input.dispatchEvent(new Event('compositionend'))
    })

    // 2) First Esc closes preview
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.ok(document.querySelector('.palette-preview') === null)
    assert.equal(input.value, 'inspect')
    assert.equal(closed, false)

    // 3) Second Esc clears query
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.equal(input.value, '')
    assert.equal(closed, false)

    // 4) Third Esc resets scope back to All
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.equal(closed, false)

    // 5) Fourth Esc closes modal
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.equal(closed, true)

    // 6) Declarative `CommandSpec.target` navigates directly to `overview?bucket=archived`
    closed = false
    await act(async () => {
      root.unmount()
    })
    root = createRoot(host)
    await act(async () => {
      root.render(
        <HostStoreProviders value={store}>
          <OmniboxModal onClose={() => { closed = true }} searchDebounceMs={25} />
        </HostStoreProviders>,
      )
    })
    await settle()
    const targetCmdRow = getRows().find((r) => r.dataset.omniboxId === 'plugin:demo:tools/go-archive')
    assert.ok(targetCmdRow !== undefined)
    await act(async () => {
      targetCmdRow.click()
    })
    assert.equal(closed, true)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { bucket: 'archived' } })
  })

  test('selecting pluginConfigCatalog field triggers transient searchFocusAnchor highlight and never leaks into URL hash', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ query: 'retention', messages: [], pluginItems: [] } satisfies OmniboxSearchResponse), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch

    const catalog: PluginConfigCatalogEntry[] = [
      {
        pluginId: 'builtin:memory',
        pluginName: { en: 'Memory', 'zh-CN': '记忆' },
        enabled: true,
        fields: [
          {
            key: 'retentionDays',
            type: 'number',
            secret: false,
            required: false,
            label: { en: 'Retention Days', 'zh-CN': '保留天数' },
          },
        ],
      },
    ]

    const store = makeTestStore({
      activeModal: { kind: 'command-palette' },
      plugins: [makePlugin('builtin:memory', 'Memory')],
      pluginConfigCatalog: catalog,
    })

    let modalOpen = true
    let scrolled = false
    function LandingView({ showAnchor }: { showAnchor: boolean }) {
      useSearchFocusAnchor()
      return (
        <div>
          {modalOpen && <OmniboxModal onClose={() => { modalOpen = false }} searchDebounceMs={25} />}
          {showAnchor && (
            <div
              data-search-anchor="config:builtin:memory/retentionDays"
              ref={(el) => {
                if (el) {
                  el.scrollIntoView = () => {
                    scrolled = true
                  }
                }
              }}
            >
              Retention field
            </div>
          )}
        </div>
      )
    }

    await act(async () => {
      root.render(
        <HostStoreProviders value={store}>
          <LandingView showAnchor={false} />
        </HostStoreProviders>,
      )
    })
    await settle()

    const input = getInput()
    await act(async () => {
      typeIntoControl(input, 'retentionDays')
    })
    await settle()

    const cfgRow = getRows().find((r) => r.dataset.omniboxId === 'plugin-config:builtin:memory/retentionDays')
    assert.ok(cfgRow !== undefined, 'pluginConfigCatalog field should appear in Omnibox at 0ms')

    await act(async () => {
      cfgRow.click()
    })

    assert.deepEqual(store.getPrimaryTarget(), { kind: 'plugins', pluginId: 'builtin:memory' })
    assert.equal(store.getNavSlice().searchFocusAnchor?.anchorId, 'config:builtin:memory/retentionDays')
    const hash = formatLocationHash({
      primaryTarget: store.getPrimaryTarget(),
      rightFrame: null,
      activeModal: null,
    })
    assert.equal(hash, '#/settings/plugins/builtin:memory')

    await act(async () => {
      root.render(
        <HostStoreProviders value={store}>
          <LandingView showAnchor={true} />
        </HostStoreProviders>,
      )
    })
    await settle(30)

    const anchorEl = document.querySelector<HTMLElement>('[data-search-anchor="config:builtin:memory/retentionDays"]')
    assert.ok(anchorEl !== null)
    assert.equal(scrolled, true)
    assert.equal(anchorEl.classList.contains(SEARCH_FOCUS_HIGHLIGHT_CLASS), true)
  })

  test('P2-2：OmniboxRow 标题行附加 title 提示并优先收缩次级面包屑而非核心标题', async () => {
    const style = document.createElement('style')
    style.textContent = readHostStyles()
    document.head.appendChild(style)
    try {
      const store = makeTestStore({
        conversations: [makeConversation(1, { title: 'Core Action Title' })],
      })
      const longActionTitle = 'Enable Advanced Telemetry Diagnostics Mode'
      const longBreadcrumb = ['Settings', 'Plugins', 'Built-in Telemetry Extension Group', 'Nested Path']
      const { OmniboxRow } = await import('../src/omnibox/OmniboxRow.js')
      const { createWebTranslator } = await import('../src/i18n/catalog.js')
      await act(async () => {
        root.render(
          <HostStoreProviders value={store}>
            <div style={{ width: '280px' }}>
              <OmniboxRow
                item={{
                  id: 'plugin-config:demo/telemetry',
                  kind: 'setting',
                  scope: 'pages',
                  group: 'pages',
                  title: longActionTitle,
                  breadcrumb: longBreadcrumb,
                  icon: 'sliders',
                  searchTerms: { primary: [longActionTitle] },
                  intent: { type: 'navigate', target: { kind: 'plugins', pluginId: 'demo' } },
                }}
                idx={0}
                isSelected={false}
                optionId="opt-0"
                searchText=""
                navRowTitle="Open"
                background={new Map()}
                t={createWebTranslator('en')}
                onExecute={() => {}}
                onHover={() => {}}
              />
            </div>
          </HostStoreProviders>,
        )
      })
      const label = document.querySelector<HTMLElement>('.omnibox-row-title-line .nav-item-label')
      const breadcrumb = document.querySelector<HTMLElement>('.omnibox-row-title-line .omnibox-breadcrumb')
      assert.ok(label !== null && breadcrumb !== null)
      assert.equal(label.getAttribute('title'), longActionTitle)
      assert.equal(breadcrumb.textContent, longBreadcrumb.join(' / '))
      const labelStyle = getComputedStyle(label)
      const breadcrumbStyle = getComputedStyle(breadcrumb)
      assert.equal(labelStyle.flexGrow, '0')
      assert.equal(labelStyle.flexShrink, '1')
      assert.equal(breadcrumbStyle.flexGrow, '1')
      assert.ok(breadcrumbStyle.flexBasis === '0%' || breadcrumbStyle.flexBasis === '0')
      assert.ok(breadcrumbStyle.minWidth === '0px' || breadcrumbStyle.minWidth === '0')
      assert.equal(breadcrumbStyle.textOverflow, 'ellipsis')
    } finally {
      style.remove()
    }
  })

  test('keyboard tabs workflow: empty-state MRU Enter bounce (even from split focus), Alt+W batch close with neighbor clamp & dirty-guard dismiss, and specific closed tab reopen', async () => {
    const store = makeTestStore({
      activeModal: { kind: 'command-palette' },
      conversations: [
        makeConversation(1, { title: 'Alpha thread' }),
        makeConversation(2, { title: 'Beta thread' }),
        makeConversation(3, { title: 'Gamma thread' }),
      ],
      profiles: [{ id: 'coder', name: 'Coder' }],
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      rightTarget: { kind: 'conversation', conversationId: 3 },
      focusedPanel: 'split',
    })
    // Open c/2 and overview so we have multiple primary tabs: [c/1, c/2, overview] with active = overview, prev MRU = c/2
    store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
    store.actions.openTarget({ kind: 'overview' })
    // Close c/1 then reopen? No, close c/3? Open c/3 then close c/3 and c/1? Let's open c/3, close it so it lands in recentlyClosed, keep [c/1, c/2, overview] open.
    store.actions.openTarget({ kind: 'conversation', conversationId: 3 })
    store.actions.closeWorkspaceTab('c/3')
    store.actions.openTarget({ kind: 'overview' })
    store.actions.setFocusedPanel('split')

    let closeCount = 0
    await act(async () => {
      root.render(
        <HostStoreProviders value={store}>
          <OmniboxModal onClose={() => { closeCount += 1 }} searchDebounceMs={20} />
        </HostStoreProviders>,
      )
    })
    await settle()

    const input = getInput()
    // 1) In `all` empty state, row 0 is the previous MRU open tab (`c/2`), NOT current `overview`.
    const initialRows = getRows()
    assert.equal(initialRows[0]?.getAttribute('data-workspace-tab-key'), 'c/2')

    // Pressing Enter activates primary workspace tab `c/2` directly (does NOT hijack right split pane even though focusedPanel === 'split'!)
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    assert.equal(closeCount, 1)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 2 })

    // Re-open modal and switch to `tabs` scope via Tab
    closeCount = 0
    await act(async () => {
      root.render(
        <HostStoreProviders value={store}>
          <OmniboxModal onClose={() => { closeCount += 1 }} searchDebounceMs={20} />
        </HostStoreProviders>,
      )
    })
    await settle()
    const input2 = getInput()
    await act(async () => {
      input2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }))
    })
    const tabRows = getRows()
    // 3 open tabs in stable strip.tabs order + 1 recently closed tab (`c/3`)
    assert.deepEqual(
      tabRows.map((r) => r.getAttribute('data-workspace-tab-key')),
      ['c/1', 'c/2', 'overview', 'c/3'],
    )

    // Move down to row 2 (`overview`, background tab) and press macOS Option+W (`key: '∑', code: 'KeyW', altKey: true`)
    await act(async () => {
      input2.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    await act(async () => {
      input2.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    const targetKey = getRows()[2]?.getAttribute('data-workspace-tab-key')
    assert.equal(targetKey, 'overview')
    const optionW = new KeyboardEvent('keydown', {
      key: '∑',
      code: 'KeyW',
      altKey: true,
      bubbles: true,
      cancelable: true,
    })
    await act(async () => {
      input2.dispatchEvent(optionW)
    })
    assert.equal(optionW.defaultPrevented, true, 'Option+W must preventDefault to block ∑ input injection')
    assert.equal(closeCount, 0, 'closing a clean tab via Alt+W must keep Omnibox open')
    assert.equal(
      store.getWorkspaceTabs().strip.tabs.some((t) => t.key === targetKey),
      false,
      'clean open tab should be closed in place',
    )
    // Selection stays clamped at row 2 (neighbor) instead of jumping back to row 0!
    assert.equal(getRows()[2]?.getAttribute('aria-selected'), 'true')

    // Clicking a specific `Recently closed` row (`c/3`) reopens it pinned and closes Omnibox
    const closedRow = getRows().find((r) => r.getAttribute('data-omnibox-id') === 'closed-tab:c/3')
    assert.ok(closedRow !== undefined, 'recently closed tab row should be rendered in tabs scope')
    await act(async () => {
      closedRow.click()
    })
    assert.equal(closeCount, 1)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 3 })

    // Dirty-tab close guard veto auto-dismisses Omnibox so its ConfirmDialog renders unobstructed
    closeCount = 0
    await act(async () => {
      root.render(null)
    })
    store.actions.openTarget({ kind: 'overview' })
    store.registerWorkspaceTabCloseGuard('c/3', async () => false)
    store.setWorkspaceTabDynamicMeta('c/3', { dirty: true })
    try {
      await act(async () => {
        root.render(
          <HostStoreProviders value={store}>
            <OmniboxModal onClose={() => { closeCount += 1 }} searchDebounceMs={20} />
          </HostStoreProviders>,
        )
      })
      await settle()
      const input3 = getInput()
      // Row 0 in `all` empty state is background MRU tab `c/3` (which has a veto close guard)
      assert.equal(getRows()[0]?.getAttribute('data-workspace-tab-key'), 'c/3')
      await act(async () => {
        input3.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', code: 'KeyW', altKey: true, bubbles: true }))
      })
      await settle(20)
      assert.equal(closeCount, 1, 'vetoed dirty-tab close guard must auto-dismiss Omnibox')
      assert.equal(store.getWorkspaceTabs().strip.activeKey, 'c/3')
    } finally {
      store.registerWorkspaceTabCloseGuard('c/3', null)
    }
  })

  test('ArrowLeft/ArrowRight switches scope when search box is empty and preserves text-caret editing when non-empty', async () => {
    const store = makeTestStore({
      activeModal: { kind: 'command-palette' },
      conversations: [makeConversation(1, { title: 'Alpha thread' })],
      profiles: [{ id: 'coder', name: 'Coder' }],
      primaryTarget: { kind: 'conversation', conversationId: 1 },
    })

    await act(async () => {
      root.render(
        <HostStoreProviders value={store}>
          <OmniboxModal onClose={() => {}} searchDebounceMs={20} />
        </HostStoreProviders>,
      )
    })
    await settle()

    const input = getInput()
    const footerText = () => document.querySelector('.palette-footer-hints')?.textContent ?? ''
    assert.ok(footerText().includes('←→'), 'empty-state footer should hint ←→ for scope switching')

    // ArrowRight cycles All -> Tabs -> Conversations without leaving input
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    })
    assert.ok(
      document.querySelector('[data-omnibox-scope="tabs"][data-state="active"], [data-omnibox-scope="tabs"].is-active') !== null,
      'ArrowRight from empty All should switch to tabs',
    )
    assert.ok(document.activeElement === input, 'focus stays in input after ArrowRight')

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }))
    })
    assert.ok(
      document.querySelector('[data-omnibox-scope="conversations"][data-state="active"], [data-omnibox-scope="conversations"].is-active') !== null,
      'second ArrowRight should switch to conversations',
    )

    // ArrowLeft cycles back Conversations -> Tabs -> All -> Commands
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
    })
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
    })
    assert.ok(
      document.querySelector('[data-omnibox-scope="all"][data-state="active"], [data-omnibox-scope="all"].is-active') !== null,
      'ArrowLeft twice should return to all',
    )
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }))
    })
    assert.ok(
      document.querySelector('[data-omnibox-scope="commands"][data-state="active"], [data-omnibox-scope="commands"].is-active') !== null,
      'ArrowLeft from All wraps to commands',
    )

    // Modified ArrowRight (e.g. Shift+ArrowRight) must NOT switch scope
    const shiftRight = new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true, cancelable: true })
    await act(async () => {
      input.dispatchEvent(shiftRight)
    })
    assert.equal(shiftRight.defaultPrevented, false)
    assert.ok(
      document.querySelector('[data-omnibox-scope="commands"][data-state="active"], [data-omnibox-scope="commands"].is-active') !== null,
    )

    // Once text is typed, ArrowLeft/ArrowRight belongs strictly to text caret editing and Tab switches scope
    await act(async () => {
      typeIntoControl(input, 'alpha')
    })
    assert.ok(footerText().includes('Tab'), 'non-empty footer should hint Tab for scope switching')
    assert.equal(footerText().includes('←→'), false)

    const editLeft = new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true })
    await act(async () => {
      input.dispatchEvent(editLeft)
    })
    assert.equal(editLeft.defaultPrevented, false, 'ArrowLeft with non-empty query must not be hijacked')
    assert.ok(
      document.querySelector('[data-omnibox-scope="commands"][data-state="active"], [data-omnibox-scope="commands"].is-active') !== null,
    )

    // Tab still switches scope when query is non-empty
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
    })
    assert.ok(
      document.querySelector('[data-omnibox-scope="all"][data-state="active"], [data-omnibox-scope="all"].is-active') !== null,
      'Tab should still cycle scope when query is non-empty',
    )
  })

  test('dedicated Conversations scope supports Load more (limit=100), Overview jump, and in-memory Alt+Up/Down query recall', async () => {
    const requestedUrls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      requestedUrls.push(url)
      const parsedUrl = new URL(url, 'http://localhost')
      const limit = Number(parsedUrl.searchParams.get('limit') ?? '20')
      const count = limit >= 100 ? 30 : 20
      const messages = Array.from({ length: count }, (_, idx) => ({
        conversationId: 200 + idx,
        entryId: idx + 1,
        title: `Incident ${idx + 1}`,
        snippet: `Matched rate limit backoff entry ${idx + 1}`,
      }))
      return new Response(
        JSON.stringify({ query: parsedUrl.searchParams.get('q') ?? '', messages, pluginItems: [] } satisfies OmniboxSearchResponse),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    const openedTargets: Array<{ target: unknown; opts?: unknown }> = []
    let closeCount = 0
    const store = makeTestStore({
      activeModal: { kind: 'command-palette' },
      conversations: [makeConversation(1, { title: 'Rate limit triage' })],
    })
    const origOpenTarget = store.actions.openTarget
    ;(store.actions as unknown as { openTarget: (t: unknown, o?: unknown) => void }).openTarget = (target, opts) => {
      openedTargets.push({ target, opts })
      origOpenTarget(target as never, opts as never)
    }

    const renderModal = async () => {
      await act(async () => {
        root.render(
          <HostStoreProviders value={store}>
            <OmniboxModal onClose={() => { closeCount += 1 }} searchDebounceMs={20} />
          </HostStoreProviders>,
        )
      })
      await settle()
    }

    await renderModal()
    const input = getInput()
    await act(async () => {
      typeIntoControl(input, '"rate limit"')
    })
    await settle(40)

    // Switch to Conversations scope -> sees 20 remote hits + Load more + Filter in overview
    const convScopeTab = document.querySelector<HTMLButtonElement>('[data-omnibox-scope="conversations"]')
    assert.ok(convScopeTab !== null)
    await act(async () => {
      convScopeTab.click()
    })
    await settle(20)

    const loadMoreBtn = document.querySelector<HTMLButtonElement>('[data-omnibox-load-more="true"]')
    assert.ok(loadMoreBtn !== null, 'Load more button should appear when remote messages hit default threshold')
    await act(async () => {
      loadMoreBtn.click()
    })
    await settle(40)

    assert.ok(
      requestedUrls.some((url) => url.includes('limit=100')),
      `Load more must request limit=100, got: ${requestedUrls.join(', ')}`,
    )
    assert.equal(
      document.querySelectorAll('[data-omnibox-kind="message"]').length,
      30,
      'Load more should render all 30 expanded message hits',
    )
    assert.ok(document.querySelector('[data-omnibox-load-more="true"]') === null)

    // Click "Filter in overview" directory action -> navigates to #/overview?sp.q=rate+limit
    const overviewBtn = document.querySelector<HTMLButtonElement>('[data-omnibox-directory-btn="true"]')
    assert.ok(overviewBtn !== null, 'Conversations scope should expose Filter in overview button')
    await act(async () => {
      overviewBtn.click()
    })
    assert.deepEqual(openedTargets.at(-1)?.target, { kind: 'overview', params: { q: 'rate limit' } })
    assert.equal(closeCount, 1)

    // Execute a row with a non-empty query -> records strictly in-memory (zero localStorage/sessionStorage write)
    await act(async () => {
      root.unmount()
    })
    root = createRoot(host)
    await renderModal()
    const input2 = getInput()
    await act(async () => {
      typeIntoControl(input2, 'triage')
    })
    await settle(40)
    await act(async () => {
      input2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    assert.equal(window.localStorage.getItem(OMNIBOX_FRECENCY_STORAGE_KEY)?.includes('triage') ?? false, false)
    assert.equal(window.sessionStorage.length, 0)

    // Reopen fresh OmniboxModal -> opens cleanly empty, Alt+ArrowUp recalls 'triage', Alt+ArrowDown restores ''
    await act(async () => {
      root.unmount()
    })
    root = createRoot(host)
    await renderModal()
    const input3 = getInput()
    assert.equal(input3.value, '', 'reopened omnibox must start empty to preserve 0ms empty state')
    await act(async () => {
      input3.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', altKey: true, bubbles: true, cancelable: true }))
    })
    assert.equal(input3.value, 'triage', 'Alt+ArrowUp must recall last executed query from memory')
    await act(async () => {
      input3.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true }))
    })
    assert.equal(input3.value, '', 'Alt+ArrowDown must restore empty draft')
  })

  test('Omnibox precision keyboard: preview focus/Tab/Enter/Esc, Alt+C context toggle with Kbd hint, selectable View All & Load More, and Home/End jump', async () => {
    const invokedActions: Array<{ pluginId: string; actionId: string }> = []
    const skills = Array.from({ length: 8 }, (_, idx) => ({
      id: `skill-kb-${idx + 1}`,
      name: `Skill Alpha ${idx + 1}`,
      description: `Alpha helper ${idx + 1}`,
      source: 'data' as const,
      references: [] as string[],
    }))
    const profiles = Array.from({ length: 8 }, (_, idx) => ({
      id: `agent-alpha-${idx + 1}`,
      name: `Agent Alpha ${idx + 1}`,
      tags: [],
    }))
    const messages = Array.from({ length: 30 }, (_, idx) => ({
      conversationId: 200 + idx,
      entryId: idx + 1,
      title: `Incident ${idx + 1}`,
      snippet: `rate limit hit #${idx + 1}`,
    }))
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      const limit = url.includes('limit=100') ? 30 : 20
      return new Response(
        JSON.stringify({ query: 'rate limit', messages: messages.slice(0, limit), pluginItems: [] } satisfies OmniboxSearchResponse),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    const store = makeTestStore({
      activeModal: { kind: 'command-palette' },
      primaryTarget: { kind: 'skills' },
      skills,
      profiles,
      conversations: [makeConversation(1, { title: 'Alpha Rate Limit' })],
      uiContributions: [
        {
          pluginId: 'demo:tools',
          surface: 'commandPalette',
          spec: {
            id: 'inspect',
            title: 'Inspect Tool',
            actionId: 'run-inspect',
            client: { module: 'inspect.tsx', export: 'InspectPreview' },
          },
        },
      ],
    })
    ;(store.actions as unknown as { invokePluginAction: (p: string, a: string) => Promise<void> }).invokePluginAction = async (
      pluginId,
      actionId,
    ) => {
      invokedActions.push({ pluginId, actionId })
    }

    let closedCount = 0
    await act(async () => {
      root.render(
        <HostStoreProviders value={store}>
          <OmniboxModal onClose={() => { closedCount += 1 }} searchDebounceMs={10} />
        </HostStoreProviders>,
      )
    })
    await settle(30)

    const input = getInput()

    // 1) Alt+C toggles Context Pill ON and OFF with visible Kbd hint
    const contextToggleBtn = document.querySelector<HTMLButtonElement>('[data-omnibox-context-toggle="true"]')
    assert.ok(contextToggleBtn !== null)
    assert.ok(contextToggleBtn.querySelector('kbd') !== null, 'context toggle button must show visible Kbd hint')
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ç', code: 'KeyC', altKey: true, bubbles: true, cancelable: true }))
    })
    const activePill = document.querySelector<HTMLElement>('[data-omnibox-context-pill="active"]')
    assert.ok(activePill !== null, 'Alt+C enables contextOnly pill')
    assert.ok(activePill.querySelector('kbd') !== null, 'active context pill must show visible Kbd hint')
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', code: 'KeyC', altKey: true, bubbles: true, cancelable: true }))
    })
    assert.ok(document.querySelector('[data-omnibox-context-pill="active"]') === null, 'second Alt+C disables contextOnly pill')

    // 2) Preview mode: moves focus into preview, Tab inside preview does NOT switch scope, Enter/Mod+Enter runs previewed command, Esc returns to list & refocuses input
    await act(async () => {
      typeIntoControl(input, 'Inspect Tool')
    })
    await settle(30)
    const previewRow = getRows().find((r) => r.dataset.omniboxId === 'plugin:demo:tools/inspect')
    assert.ok(previewRow !== undefined)
    await act(async () => {
      previewRow.click()
    })
    const previewEl = document.querySelector<HTMLElement>('.palette-preview')!
    assert.ok(previewEl !== null, 'preview panel mounts')
    assert.ok(previewEl.contains(document.activeElement), 'opening preview moves focus into preview panel')

    // Tab inside preview must NOT call preventDefault or switch scope away from 'all'
    const tabInPreview = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    await act(async () => {
      (document.activeElement ?? previewEl).dispatchEvent(tabInPreview)
    })
    assert.equal(tabInPreview.defaultPrevented, false, 'Tab inside preview must remain normal Tab navigation')
    assert.ok(document.querySelector('[data-omnibox-scope="all"][data-state="active"]') !== null)

    // Esc closes preview and refocuses search input
    await act(async () => {
      previewEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    assert.ok(document.querySelector('.palette-preview') === null)
    assert.ok(document.activeElement === input, 'Esc from preview returns focus to search input')

    // Reopen preview and press Mod+Enter -> executes previewed command (NOT underlying row)
    const previewRow2 = getRows().find((r) => r.dataset.omniboxId === 'plugin:demo:tools/inspect')!
    await act(async () => {
      previewRow2.click()
    })
    const previewEl2 = document.querySelector<HTMLElement>('.palette-preview')!
    await act(async () => {
      previewEl2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }))
    })
    assert.equal(closedCount, 1)
    assert.deepEqual(invokedActions, [{ pluginId: 'demo:tools', actionId: 'run-inspect' }])

    // 3) Section "View All" and bottom "Load More" selectable in virtual list + Home/End jump
    await act(async () => {
      typeIntoControl(input, 'Agent Alpha')
    })
    await settle(30)
    const viewAllOpt = document.querySelector<HTMLButtonElement>('.omnibox-view-all-btn[role="option"]')
    assert.ok(viewAllOpt !== null, 'View All renders as selectable role="option" row')
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))
    })
    const lastOption = [...document.querySelectorAll<HTMLElement>('.palette-listbox [role="option"][data-idx]')].at(-1)
    assert.ok(lastOption?.getAttribute('aria-selected') === 'true', 'End jumps selection to last virtual row')
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true }))
    })
    const firstOption = document.querySelector<HTMLElement>('.palette-listbox [role="option"][data-idx="0"]')
    assert.ok(firstOption?.getAttribute('aria-selected') === 'true', 'Home jumps selection to first virtual row')

    // Walk to View All via ArrowDown and press Enter -> jumps to Commands scope
    const viewAllIdx = Number(viewAllOpt.dataset.idx)
    for (let i = 0; i < viewAllIdx; i += 1) {
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
      })
    }
    assert.equal(viewAllOpt.getAttribute('aria-selected'), 'true')
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    assert.ok(
      document.querySelector('[data-omnibox-scope="pages"][data-state="active"]') !== null ||
        document.querySelector('[data-omnibox-scope="commands"][data-state="active"]') !== null,
      'Enter on View All jumps to its target scope',
    )

    // Switch to Conversations scope and search 'rate limit' -> End selects Load More -> Enter loads all 30 hits
    const convScopeTab = document.querySelector<HTMLButtonElement>('[data-omnibox-scope="conversations"]')!
    await act(async () => {
      convScopeTab.click()
      typeIntoControl(input, 'rate limit')
    })
    await settle(40)
    const loadMoreOpt = document.querySelector<HTMLButtonElement>('[data-omnibox-load-more="true"][role="option"]')
    assert.ok(loadMoreOpt !== null, 'Load More renders as selectable role="option" row')
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }))
    })
    assert.equal(loadMoreOpt.getAttribute('aria-selected'), 'true', 'End selects Load More row')
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })
    await settle(40)
    assert.equal(document.querySelectorAll('[data-omnibox-kind="message"]').length, 30, 'Enter on Load More expands all 30 hits')
  })

  test('plugin-action secondaryAction runs in-place without navigating away and gates confirm-protected items via ConfirmDialog', async () => {
    const invoked: Array<{ pluginId: string; actionId: string; input: unknown; conversationId: number | undefined }> = []
    const openedTargets: Array<{ target: unknown; opts: unknown }> = []
    const notices: Array<{ title: string; body?: string; level: string }> = []
    let closeCount = 0

    globalThis.fetch = (async () => {
      const payload: OmniboxSearchResponse = {
        query: 'deploy',
        messages: [],
        pluginItems: [
          {
            id: 'builtin:workflow/preset:fast',
            pluginId: 'builtin:workflow',
            itemId: 'preset:fast',
            kind: 'resource',
            title: { en: 'Deploy Staging', 'zh-CN': '部署预发' },
            target: 'screen:builtin:workflow/library?preset=fast',
            secondaryAction: {
              label: { en: 'Run', 'zh-CN': '运行' },
              icon: 'play',
              actionId: 'run',
              input: { preset: 'fast' },
            },
            score: 98,
          },
          {
            id: 'builtin:workflow/preset:prod',
            pluginId: 'builtin:workflow',
            itemId: 'preset:prod',
            kind: 'resource',
            title: { en: 'Deploy Prod', 'zh-CN': '部署生产' },
            target: 'screen:builtin:workflow/library?preset=prod',
            secondaryAction: {
              label: { en: 'Run', 'zh-CN': '运行' },
              icon: 'play',
              actionId: 'run',
              input: { preset: 'prod' },
              confirm: {
                title: { en: 'Confirm preset run', 'zh-CN': '确认运行预设' },
                description: { en: 'Run Deploy Prod against production?', 'zh-CN': '确认对生产环境执行部署生产？' },
                confirmText: { en: 'Run preset', 'zh-CN': '确认运行' },
              },
            },
            score: 96,
          },
        ],
      }
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
    }) as typeof fetch

    const store = makeTestStore({
      locale: 'zh-CN',
      activeModal: { kind: 'command-palette' },
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConversation(1, { title: 'Active chat' })],
      plugins: [makePlugin('builtin:workflow', 'Workflows')],
    })
    store.actions.openTarget = (target, opts) => {
      openedTargets.push({ target, opts })
    }
    store.actions.invokePluginAction = async (pluginId, actionId, input, conversationId) => {
      invoked.push({ pluginId, actionId, input, conversationId })
      return { run: { id: 'wf_1' } }
    }
    store.actions.pushNotice = (notice) => {
      notices.push({ title: notice.title, body: notice.body, level: notice.level })
    }

    const renderModal = async () => {
      await act(async () => {
        root.render(
          <HostStoreProviders value={store}>
            <OmniboxModal onClose={() => { closeCount += 1 }} searchDebounceMs={10} />
          </HostStoreProviders>,
        )
      })
      await settle(25)
    }

    // 1) Direct secondaryAction without confirm invokes plugin action in-place (zero openTarget navigation)
    await renderModal()
    const input = getInput()
    await act(async () => {
      typeIntoControl(input, 'deploy')
    })
    await settle(40)
    const fastRow = getRows().find((r) => r.dataset.omniboxId === 'plugin-hit:builtin:workflow/preset:fast')
    assert.ok(fastRow !== undefined)
    const fastRunBtn = fastRow.querySelector<HTMLButtonElement>('.omnibox-secondary-btn')
    assert.ok(fastRunBtn !== null)
    await act(async () => {
      fastRunBtn.click()
    })
    await settle()
    assert.equal(closeCount, 1)
    assert.equal(openedTargets.length, 0, 'in-place plugin-action secondaryAction must NOT navigate away')
    assert.deepEqual(invoked, [{ pluginId: 'builtin:workflow', actionId: 'run', input: { preset: 'fast' }, conversationId: undefined }])
    assert.equal(notices.length, 0, 'when successNotice is omitted, host must not stack a generic duplicate toast')

    // 2) Confirm-protected secondaryAction opens ConfirmDialog first, supports Cancel, then runs on Confirm without navigating
    await act(async () => {
      root.unmount()
    })
    root = createRoot(host)
    await renderModal()
    const input2 = getInput()
    await act(async () => {
      typeIntoControl(input2, 'deploy')
    })
    await settle(40)
    const prodRow = getRows().find((r) => r.dataset.omniboxId === 'plugin-hit:builtin:workflow/preset:prod')
    assert.ok(prodRow !== undefined)
    const prodRunBtn = prodRow.querySelector<HTMLButtonElement>('.omnibox-secondary-btn')
    assert.ok(prodRunBtn !== null)
    await act(async () => {
      prodRunBtn.click()
    })
    await settle()
    assert.equal(invoked.length, 1, 'must NOT execute before user confirms')
    assert.equal(closeCount, 1, 'must NOT dismiss omnibox modal before confirmation completes')
    const alertDialog = document.querySelector<HTMLElement>('[role="alertdialog"]')
    assert.ok(alertDialog !== null, 'ConfirmDialog must open for confirm-protected secondaryAction')
    assert.match(alertDialog.textContent ?? '', /确认运行预设/)

    const confirmBtn = [...alertDialog.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === '确认运行',
    )
    assert.ok(confirmBtn !== undefined)
    await act(async () => {
      confirmBtn.click()
    })
    await settle()
    assert.equal(closeCount, 2)
    assert.equal(openedTargets.length, 0, 'confirmed plugin-action secondaryAction must NOT navigate away')
    assert.deepEqual(invoked[1], { pluginId: 'builtin:workflow', actionId: 'run', input: { preset: 'prod' }, conversationId: undefined })
  })
})
