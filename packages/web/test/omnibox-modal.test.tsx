/**
 * DOM & integration tests for context-aware OmniboxModal and useSearchFocusAnchor:
 * - Scope tabs + Tab/Shift+Tab/ArrowLeft/ArrowRight cycling + View all / Load more
 * - Primary Enter, split Mod+Enter, secondary Alt+Enter & inline secondary action button (incl. ConfirmDialog)
 * - Context Pill UI, First-Paint Anchor anti-race, 0ms SWR empty-state suggest, AbortController, safe <mark>
 * - Keyboard tabs workflow (MRU bounce, Alt+W batch close, dirty-guard dismiss, closed tab reopen)
 * - useSearchFocusAnchor landing highlight never serialized to URL hash
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, test } from 'vitest'
import React, { act } from 'react'
import type {
  ActionManifest,
  ConversationSummary,
  OmniboxSearchResponse,
  OmniboxSuggestResponse,
  PluginConfigCatalogEntry,
  PluginSummary,
  PluginUiContribution,
} from '@helmx/protocol/browser'
import {
  actClick,
  actKey,
  actType,
  ensureHappyDom,
  flushMacrotask,
  mountDomRoot,
  resetHappyDom,
  waitForCondition,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { jsonOk, stubFetch } from './helpers/fetch-stub.js'
import { makeConversation as makeBaseConv, makePlugin as makeBasePlugin } from './helpers/fixtures.js'
import { makeTestStore } from './helpers/store.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'

ensureHappyDom()

const { HostStoreProviders } = await import('./helpers/host-store.js')
const { readHostStyles } = await import('./helpers/host-styles.js')
const { OmniboxModal } = await import('../src/omnibox/OmniboxModal.js')
const { clearOmniboxSuggestCache } = await import('../src/omnibox/use-omnibox-search.js')
const { clearOmniboxQueryHistory } = await import('../src/omnibox/query-history.js')
const { useSearchFocusAnchor, SEARCH_FOCUS_HIGHLIGHT_CLASS } = await import('../src/lib/use-search-focus-anchor.js')
const { formatLocationHash } = await import('../src/lib/url-hash-model.js')
const { OMNIBOX_FRECENCY_STORAGE_KEY } = await import('../src/omnibox/frecency.js')

const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeBaseConv(id, {
    title: `Topic ${id}`,
    profileId: 'coder',
    cwd: '/work',
    model: 'faux/model',
    completionSeq: 0,
    createdAt: id * 1000,
    updatedAt: id * 1000,
    ...overrides,
  })

const makePlugin = (id: string, name: string, enabled = true): PluginSummary =>
  makeBasePlugin({ id, name: { en: name, 'zh-CN': name }, enabled })

const getInput = (): HTMLInputElement => {
  const el = document.querySelector<HTMLInputElement>('.palette-header input')
  assert.ok(el !== null, 'omnibox search input should be rendered')
  return el
}
const getRows = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('.palette-listbox [data-idx].nav-item')]
const rowById = (id: string): HTMLElement | undefined => getRows().find((r) => r.dataset.omniboxId === id)
const hasRow = (id: string): boolean => rowById(id) !== undefined
const selectedId = (): string | undefined =>
  document.querySelector<HTMLElement>('.palette-listbox [aria-selected="true"]')?.dataset.omniboxId
const isScopeActive = (scope: string): boolean =>
  document.querySelector(
    `[data-omnibox-scope="${scope}"][data-state="active"], [data-omnibox-scope="${scope}"].is-active`) !== null

const emptySearch = (query: string): Response =>
  jsonOk({ query, messages: [], pluginItems: [] } satisfies OmniboxSearchResponse)

describe('omnibox-modal', () => {
  let mounted: MountedDomRoot | undefined
  let restoreFetch: (() => void) | undefined

  const setFetch = (impl: Parameters<typeof stubFetch>[0]): void => {
    restoreFetch?.()
    restoreFetch = stubFetch(impl)
  }

  const mountEl = async (el: React.ReactElement, settleMs = 0): Promise<MountedDomRoot> => {
    mounted?.unmount()
    mounted = await mountDomRoot(el)
    await flushMacrotask(settleMs)
    return mounted
  }

  const mountModal = async (
    store: HelmxExternalStore,
    props: Partial<React.ComponentProps<typeof OmniboxModal>> = {},
    settleMs = 0,
  ): Promise<MountedDomRoot> =>
    mountEl(
      <HostStoreProviders value={store}>
        <OmniboxModal onClose={() => {}} searchDebounceMs={20} {...props} />
      </HostStoreProviders>,
      settleMs,
    )

  beforeEach(() => {
    resetHappyDom()
    clearOmniboxSuggestCache()
    clearOmniboxQueryHistory()
    window.localStorage.removeItem(OMNIBOX_FRECENCY_STORAGE_KEY)
  })

  afterEach(() => {
    restoreFetch?.()
    restoreFetch = undefined
    clearOmniboxSuggestCache()
    clearOmniboxQueryHistory()
    mounted?.unmount()
    mounted = undefined
  })

  test('scope tabs cycle on Tab/Shift+Tab without leaving input and View all jumps to dedicated scope', async () => {
    setFetch(async () => emptySearch('skill'))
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
      conversations: [makeConv(1, { title: 'Skill planning' })],
    })

    await mountModal(store)
    const input = getInput()
    assert.equal(getRows().some((r) => r.textContent?.includes('Skill Alpha 0')), false)

    await actType(input, 'Skill Alpha')
    await flushMacrotask(40)

    const viewAllBtn = document.querySelector<HTMLButtonElement>('.omnibox-view-all-btn')
    assert.ok(viewAllBtn !== null, 'truncated section should render View all button')
    assert.ok(viewAllBtn.textContent?.includes('View all 8'))

    await actKey(input, 'Tab')
    assert.equal(isScopeActive('activity'), true, 'first Tab should switch active scope to fixed activity tab')
    assert.ok(document.activeElement === input, 'focus must stay on the search input after Tab')

    await actKey(input, 'Tab')
    assert.equal(isScopeActive('tabs'), true, 'second Tab should switch active scope to tabs')

    await actKey(input, 'Tab')
    assert.equal(isScopeActive('conversations'), true, 'third Tab should switch active scope to conversations')

    await actKey(input, 'Tab')
    assert.equal(isScopeActive('pages'), true, 'fourth Tab should switch active scope to pages')
    assert.ok(document.activeElement === input, 'focus must stay on the search input after Tab')
    assert.equal(
      getRows().filter((r) => r.textContent?.includes('Skill Alpha')).length,
      8,
      'dedicated Pages scope should display all 8 matched skills',
    )

    for (let i = 0; i < 4; i += 1) await actKey(input, 'Tab', { shiftKey: true })
    assert.equal(isScopeActive('all'), true, 'Shift+Tab should cycle back to all')

    const jumpBtn = document.querySelector<HTMLButtonElement>('.omnibox-view-all-btn')
    assert.ok(jumpBtn !== null)
    await actClick(jumpBtn)
    assert.equal(getRows().filter((r) => r.textContent?.includes('Skill Alpha')).length, 8)
  })

  test('primary Enter, split Mod+Enter, and Alt+Enter / button secondary action on single-entity dedup rows', async () => {
    setFetch(async () => emptySearch('coder'))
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

    const openCoder = async () => {
      await mountModal(store, { onClose: () => { closedCount += 1 } })
      const input = getInput()
      await actType(input, 'coder')
      await flushMacrotask()
      return input
    }

    const input1 = await openCoder()
    assert.ok(hasRow('profile:coder'))
    await actKey(input1, 'Enter', { altKey: true })
    assert.equal(closedCount, 1)
    assert.deepEqual(opened[0]?.target, { kind: 'profiles', profileId: 'coder' })

    await openCoder()
    const secondaryBtn = document.querySelector<HTMLButtonElement>(
      '[data-omnibox-id="profile:coder"] .omnibox-secondary-btn')
    assert.ok(secondaryBtn !== null)
    await actClick(secondaryBtn)
    assert.equal(closedCount, 2)
    assert.deepEqual(opened[1]?.target, { kind: 'profiles', profileId: 'coder' })

    const input3 = await openCoder()
    await actKey(input3, 'Enter', { ctrlKey: true })
    assert.equal(closedCount, 3)
    assert.deepEqual(opened[2]?.target, { kind: 'agent', profileId: 'coder' })
    assert.deepEqual(opened[2]?.opts, { split: true })
  })

  test('async /api/omnibox/search: Sync-Upper selection pinning, surface params serialization, AbortController, safe <mark> highlights, and honest degraded notices', async () => {
    const requests: Array<{ url: string; signal: AbortSignal | undefined; resolve: (res: Response) => void }> = []
    setFetch((url, init) => {
      const urlStr = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url
      return new Promise<Response>((resolve) => {
        requests.push({ url: urlStr, signal: init?.signal ?? undefined, resolve })
      })
    })

    const store = makeTestStore({
      activeModal: { kind: 'command-palette' },
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [
        makeConv(1, { title: 'Active thread', profileId: 'coder' }),
        makeConv(11, { title: 'Deploy notes', profileId: 'coder' }),
      ],
      skills: [
        { id: 'deploy-one', name: 'Deploy One', description: 'First deploy skill', source: 'data', references: [] },
        { id: 'deploy-two', name: 'Deploy Two', description: 'Second deploy skill', source: 'data', references: [] },
      ],
    })

    await mountModal(store, { searchDebounceMs: 25 })
    assert.equal(requests.length, 0)

    const input = getInput()
    await actType(input, 'dep')
    await flushMacrotask(40)
    assert.equal(requests.length, 1)
    for (const part of ['/api/omnibox/search', 'surface=conversation', 'conversationId=1', 'profileId=coder']) {
      assert.ok(requests[0]!.url.includes(part))
    }

    await actType(input, 'deploy')
    assert.equal(requests[0]!.signal?.aborted, true, 'superseding query must abort prior request')

    await actKey(input, 'ArrowDown')
    assert.equal(selectedId(), 'skill:deploy-one')

    await flushMacrotask(40)
    assert.equal(requests.length, 2)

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
      requests[1]!.resolve(jsonOk(payload))
      await Promise.resolve()
    })
    await flushMacrotask()

    assert.equal(selectedId(), 'skill:deploy-one')
    assert.ok(document.querySelector('.omnibox-zone-divider') !== null)
    assert.equal(document.querySelectorAll('.palette-listbox script').length, 0)
    assert.deepEqual(
      [...document.querySelectorAll('.palette-hit-snippet mark.palette-highlight')].map((m) => m.textContent),
      ['deploy'],
    )
    const notice = document.querySelector('.palette-status-notice')
    assert.ok(notice?.textContent?.includes('ext:slow'))

    const pluginHitRow = rowById('plugin-hit:builtin:workflow/wf-1')
    assert.ok(pluginHitRow !== undefined)
    await actClick(pluginHitRow)
    assert.equal(window.localStorage.getItem(OMNIBOX_FRECENCY_STORAGE_KEY), null)

    const prevRequestCount = requests.length
    await actType(input, '#999')
    await flushMacrotask(40)
    assert.equal(requests.length, prevRequestCount, 'exact #id pin must not trigger remote search')
    assert.ok(document.querySelector('.palette-empty')?.textContent?.includes('No matching results'))
  })

  test('plugin screen: 0ms SWR empty-state suggest, First-Paint Anchor anti-race, Context Pill UI, and Backspace / Esc layering', async () => {
    const fetchLog: string[] = []
    let pendingSearchResolve: ((res: Response) => void) | undefined
    let pendingSuggestResolve: ((res: Response) => void) | undefined
    let deferNextSuggest = false
    let suggestCount = 0
    let fakeNow = 10_000

    setFetch((url) => {
      const urlStr = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url
      fetchLog.push(urlStr)
      if (urlStr.includes('/api/omnibox/suggest')) {
        const seq = ++suggestCount
        const makeRes = () =>
          jsonOk({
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
          } satisfies OmniboxSuggestResponse)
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
      return Promise.resolve(jsonOk({}))
    })

    let closed = false
    const store = makeTestStore({
      activeModal: { kind: 'command-palette' },
      primaryTarget: { kind: 'screen', pluginId: 'ext:notes', screenId: 'library', params: { folder: 'work' } },
      plugins: [makePlugin('ext:notes', 'Notes')],
      uiContributions: [
        {
          pluginId: 'ext:notes',
          surface: 'screen',
          spec: { id: 'library', label: { en: 'Notes Library', 'zh-CN': '笔记库' }, icon: 'book-open' },
        },
      ],
      skills: [
        { id: 'deploy-skill', name: 'Deploy Skill', description: 'Global deploy skill', source: 'data',
          references: [] },
      ],
    })
    const open = () => mountModal(store, { onClose: () => { closed = true }, suggestNow: () => fakeNow })

    await open()
    assert.equal(suggestCount, 1)
    for (const part of ['/api/omnibox/suggest', 'surface=screen', 'pluginId=ext%3Anotes', 'screenId=library',
      'surfaceParams=']) {
      assert.ok(fetchLog[0]!.includes(part))
    }
    assert.ok(document.querySelector(
      '[data-omnibox-section="surface-context"]')?.textContent?.includes('In Notes Library'))
    assert.equal(hasRow('plugin-hit:ext:notes/recent-1'), true)

    fakeNow += 10_000
    await open()
    assert.equal(suggestCount, 1, 'fresh SWR cache hit must not refetch')
    assert.equal(hasRow('plugin-hit:ext:notes/recent-1'), true)

    fakeNow += 35_000
    deferNextSuggest = true
    await open()
    assert.equal(suggestCount, 2, 'expired SWR entry should trigger background revalidation')
    assert.equal(hasRow('plugin-hit:ext:notes/recent-1'), true,
      'stale cached item renders immediately while revalidating')
    assert.ok(pendingSuggestResolve !== undefined)

    await act(async () => {
      pendingSuggestResolve!(new Response('{}'))
      await Promise.resolve()
    })
    await flushMacrotask()
    assert.equal(hasRow('plugin-hit:ext:notes/recent-2'), true, 'fresh revalidated item replaces stale entry')

    const input = getInput()
    await actType(input, 'deploy')
    await flushMacrotask(35)
    assert.ok(pendingSearchResolve !== undefined)
    assert.equal(getRows()[0]?.dataset.omniboxId, 'skill:deploy-skill')
    assert.equal(selectedId(), 'skill:deploy-skill')

    await act(async () => {
      pendingSearchResolve!(
        jsonOk({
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
        } satisfies OmniboxSearchResponse),
      )
      await Promise.resolve()
    })
    await flushMacrotask()

    const rowsAfterAsync = getRows()
    assert.equal(rowsAfterAsync[0]?.dataset.omniboxId, 'plugin-hit:ext:notes/deploy-doc')
    assert.equal(rowsAfterAsync[1]?.dataset.omniboxId, 'skill:deploy-skill')
    assert.equal(
      selectedId(),
      'skill:deploy-skill',
      'First-Paint Anchor must prevent late async above-insertion from hijacking blind Enter',
    )

    await actKey(input, 'ArrowUp')
    assert.equal(selectedId(), 'plugin-hit:ext:notes/deploy-doc')

    const sectionFilterBtn = document.querySelector<HTMLButtonElement>('[data-omnibox-section-filter="true"]')
    assert.ok(sectionFilterBtn !== null)
    pendingSearchResolve = undefined
    await actClick(sectionFilterBtn)
    await flushMacrotask(35)

    const pill = document.querySelector<HTMLElement>('[data-omnibox-context-pill="active"]')
    assert.ok(pill !== null, 'Context Pill must render inside header when contextOnly is active')
    assert.ok(pill.textContent?.includes('In Notes Library'))
    assert.ok(fetchLog[fetchLog.length - 1]!.includes('contextOnly=true'))
    assert.equal(hasRow('skill:deploy-skill'), false)

    await actType(input, '> theme')
    assert.equal(document.querySelector<HTMLElement>('[data-omnibox-context-pill="active"]')?.dataset.suspended, 'true')
    assert.equal(hasRow('builtin:toggle-theme'), true)

    await actType(input, '')
    await actKey(input, 'Backspace')
    assert.ok(document.querySelector('[data-omnibox-context-pill="active"]') === null)

    const toggleBtn = document.querySelector<HTMLButtonElement>('[data-omnibox-context-toggle="true"]')
    assert.ok(toggleBtn !== null)
    await actClick(toggleBtn)
    await actKey(input, 'Tab')
    assert.ok(document.querySelector('[data-omnibox-context-pill="active"]') !== null)

    await actKey(input, 'Escape')
    assert.ok(document.querySelector('[data-omnibox-context-pill="active"]') === null)
    assert.equal(closed, false)

    await actKey(input, 'Escape')
    assert.equal(closed, false)

    await actKey(input, 'Escape')
    assert.equal(closed, true)
  })

  test('models center empty state shows gateway context command, defaults, configured providers, and honest suggest failure notice', async () => {
    setFetch(async () => jsonOk({ error: 'backend unavailable' }, 503))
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

    await mountModal(store, {}, 20)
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

    setFetch((url) => {
      const urlStr = typeof url === 'string' ? url : url instanceof URL ? url.toString() : url.url
      if (urlStr.includes('/api/omnibox/suggest')) {
        if (urlStr.includes('surface=models')) {
          tiersSuggestCalls += 1
          return Promise.resolve(
            jsonOk({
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
            } satisfies OmniboxSuggestResponse),
          )
        }
        if (urlStr.includes('pluginId=ext%3Aother')) {
          const makeOther = () =>
            jsonOk({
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
            } satisfies OmniboxSuggestResponse)
          if (deferNextSuggest) {
            deferNextSuggest = false
            return new Promise<Response>((resolve) => {
              pendingSuggestResolve = () => resolve(makeOther())
            })
          }
          return Promise.resolve(makeOther())
        }
        partialSuggestCalls += 1
        return Promise.resolve(
          jsonOk(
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
                },
          ),
        )
      }
      if (urlStr.includes('/api/omnibox/search')) {
        return new Promise<Response>((resolve) => {
          pendingSearchResolve = resolve
        })
      }
      return Promise.resolve(jsonOk({}))
    })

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
    const resolveNoteSearch = async (query: string, itemId: string, title: string, score: number) => {
      assert.ok(pendingSearchResolve !== undefined)
      await act(async () => {
        pendingSearchResolve!(
          jsonOk({
            query,
            messages: [],
            pluginItems: [
              {
                id: `ext:notes/${itemId}`,
                pluginId: 'ext:notes',
                itemId,
                kind: 'resource',
                title,
                target: `screen:ext:notes/library?note=${query}`,
                score,
                contextMatch: 'primary',
              },
            ],
          } satisfies OmniboxSearchResponse),
        )
        await Promise.resolve()
      })
      await flushMacrotask()
    }

    await mountModal(notesStore, { suggestNow: () => fakeNow })
    assert.equal(partialSuggestCalls, 1)
    assert.equal(hasRow('plugin-hit:ext:notes/partial-1'), true)

    const input = getInput()
    await actType(input, 'alpha')
    await flushMacrotask(35)
    await resolveNoteSearch('alpha', 'note-alpha', 'Alpha Note', 95)
    assert.equal(getRows()[0]?.dataset.omniboxId, 'plugin-hit:ext:notes/note-alpha')

    pendingSearchResolve = undefined
    await actType(input, 'beta')
    assert.equal(hasRow('plugin-hit:ext:notes/note-alpha'), false,
      'stale alpha async item must not flash on non-prefix edit to beta')
    assert.equal(getRows()[0]?.dataset.omniboxId, 'skill:beta-skill')
    assert.equal(selectedId(), 'skill:beta-skill')

    await flushMacrotask(35)
    await resolveNoteSearch('beta', 'note-beta', 'Beta Note', 96)
    assert.equal(getRows()[0]?.dataset.omniboxId, 'plugin-hit:ext:notes/note-beta')
    assert.equal(getRows()[1]?.dataset.omniboxId, 'skill:beta-skill')
    assert.equal(selectedId(), 'skill:beta-skill',
      'First-Paint Anchor must remain pinned on beta-skill after non-prefix edit')

    fakeNow += 1_000
    await mountModal(notesStore, { suggestNow: () => fakeNow })
    assert.equal(partialSuggestCalls, 2, 'cached partial-failure suggest must revalidate on reopen')
    assert.equal(hasRow('plugin-hit:ext:notes/recovered-2'), true)

    deferNextSuggest = true
    await act(async () => {
      notesStore.navActions.applyPrimaryTarget({ kind: 'screen', pluginId: 'ext:other', screenId: 'board' })
    })
    assert.equal(hasRow('plugin-hit:ext:notes/recovered-2'), false,
      'switching surface must never flash the previous surface suggestions')
    assert.ok(pendingSuggestResolve !== undefined)
    await act(async () => {
      pendingSuggestResolve!(new Response('{}'))
      await Promise.resolve()
    })
    await flushMacrotask()
    assert.equal(hasRow('plugin-hit:ext:other/board-1'), true)

    const modelsStoreEnabled = makeTestStore({
      activeModal: { kind: 'command-palette' },
      primaryTarget: { kind: 'models' },
      plugins: [makePlugin('builtin:tiers', 'Model Tiers', true)],
    })
    await mountModal(modelsStoreEnabled, { suggestNow: () => fakeNow })
    assert.equal(tiersSuggestCalls, 1)
    assert.equal(hasRow('plugin-hit:builtin:tiers/fast'), true)

    fakeNow += 5_000
    tiersEnabledOnServer = false
    const modelsStoreDisabled = makeTestStore({
      activeModal: { kind: 'command-palette' },
      primaryTarget: { kind: 'models' },
      plugins: [makePlugin('builtin:tiers', 'Model Tiers', false)],
    })
    await mountModal(modelsStoreDisabled, { suggestNow: () => fakeNow })
    assert.equal(tiersSuggestCalls, 2, 'disabling a plugin must invalidate cached SWR suggestions immediately')
    assert.equal(hasRow('plugin-hit:builtin:tiers/fast'), false, 'disabled plugin ghost items must never appear')
  })

  test('IME guard, layered Esc (IME -> preview -> query -> scope -> close), and plugin command preview / target', async () => {
    setFetch(async () => emptySearch('x'))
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
      plugins: [makePlugin('demo:tools', 'Demo Tools')],
      uiContributions,
    })

    await mountModal(store, { onClose: () => { closed = true }, searchDebounceMs: 25 })
    const input = getInput()
    const previewRow = rowById('plugin:demo:tools/inspect')
    assert.ok(previewRow !== undefined)
    await actClick(previewRow)
    assert.ok(document.querySelector('.palette-preview') !== null)
    assert.equal(closed, false)

    await actKey(input, 'Tab')
    await actType(input, 'inspect')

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

    await actKey(input, 'Escape')
    assert.ok(document.querySelector('.palette-preview') === null)
    assert.equal(input.value, 'inspect')
    assert.equal(closed, false)

    await actKey(input, 'Escape')
    assert.equal(input.value, '')
    assert.equal(closed, false)

    await actKey(input, 'Escape')
    assert.equal(closed, false)

    await actKey(input, 'Escape')
    assert.equal(closed, true)

    closed = false
    await mountModal(store, { onClose: () => { closed = true }, searchDebounceMs: 25 })
    const targetCmdRow = rowById('plugin:demo:tools/go-archive')
    assert.ok(targetCmdRow !== undefined)
    await actClick(targetCmdRow)
    assert.equal(closed, true)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'overview', params: { bucket: 'archived' } })
  })

  test('selecting pluginConfigCatalog field triggers transient searchFocusAnchor highlight and never leaks into URL hash', async () => {
    setFetch(async () => emptySearch('retention'))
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
                if (el) el.scrollIntoView = () => { scrolled = true }
              }}
            >
              Retention field
            </div>
          )}
        </div>
      )
    }

    const m = await mountEl(
      <HostStoreProviders value={store}>
        <LandingView showAnchor={false} />
      </HostStoreProviders>,
    )
    await actType(getInput(), 'retentionDays')
    await flushMacrotask()

    const cfgRow = rowById('plugin-config:builtin:memory/retentionDays')
    assert.ok(cfgRow !== undefined, 'pluginConfigCatalog field should appear in Omnibox at 0ms')
    await actClick(cfgRow)

    assert.deepEqual(store.getPrimaryTarget(), { kind: 'plugins', pluginId: 'builtin:memory' })
    assert.equal(store.getNavSlice().searchFocusAnchor?.anchorId, 'config:builtin:memory/retentionDays')
    assert.equal(
      formatLocationHash({ primaryTarget: store.getPrimaryTarget(), rightFrame: null, activeModal: null }),
      '#/settings/plugins/builtin:memory',
    )

    await m.rerender(
      <HostStoreProviders value={store}>
        <LandingView showAnchor={true} />
      </HostStoreProviders>,
    )
    await flushMacrotask(30)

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
      const store = makeTestStore({ conversations: [makeConv(1, { title: 'Core Action Title' })] })
      const longActionTitle = 'Enable Advanced Telemetry Diagnostics Mode'
      const longBreadcrumb = ['Settings', 'Plugins', 'Built-in Telemetry Extension Group', 'Nested Path']
      const [{ OmniboxRow }, { createWebTranslator }] = await Promise.all([
        import('../src/omnibox/OmniboxRow.js'),
        import('../src/i18n/catalog.js'),
      ])
      await mountEl(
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

      const moreBtn = document.querySelector<HTMLButtonElement>('.omnibox-row-more-btn')
      assert.ok(moreBtn !== null)
      await act(async () => {
        moreBtn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true }))
      })
      const menuItems = Array.from(document.body.querySelectorAll<HTMLElement>('[role="menuitem"]'))
      const splitMenuItem = menuItems.find((el) => el.textContent?.includes('Open in right split'))
      assert.ok(splitMenuItem !== undefined, 'OmniboxRow quick menu renders Open in right split')
      assert.ok(splitMenuItem.querySelector('svg.lucide-columns-2') !== null, 'Open in right split uses columns-2 icon')
      assert.ok(splitMenuItem.querySelector('svg.lucide-circle') === null, 'Open in right split does not fall back to circle')
    } finally {
      style.remove()
    }
  })

  test('keyboard tabs workflow: empty-state MRU Enter bounce (even from split focus), Alt+W batch close with neighbor clamp & dirty-guard dismiss, and specific closed tab reopen', async () => {
    const store = makeTestStore({
      activeModal: { kind: 'command-palette' },
      conversations: [
        makeConv(1, { title: 'Alpha thread' }),
        makeConv(2, { title: 'Beta thread' }),
        makeConv(3, { title: 'Gamma thread' }),
      ],
      profiles: [{ id: 'coder', name: 'Coder' }],
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      rightTarget: { kind: 'conversation', conversationId: 3 },
      focusedPanel: 'split',
    })
    store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
    store.actions.openTarget({ kind: 'overview' })
    store.actions.openTarget({ kind: 'conversation', conversationId: 3 })
    store.actions.closeWorkspaceTab('c/3')
    store.actions.openTarget({ kind: 'overview' })
    store.actions.setFocusedPanel('split')

    let closeCount = 0
    await mountModal(store, { onClose: () => { closeCount += 1 } })
    const input = getInput()
    assert.equal(getRows()[0]?.getAttribute('data-workspace-tab-key'), 'c/2')

    await actKey(input, 'Enter')
    assert.equal(closeCount, 1)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 2 })

    closeCount = 0
    await mountModal(store, { onClose: () => { closeCount += 1 } })
    const input2 = getInput()
    await actKey(input2, 'Tab')
    await actKey(input2, 'Tab')
    assert.deepEqual(
      getRows().map((r) => r.getAttribute('data-workspace-tab-key')),
      ['c/1', 'c/2', 'overview', 'c/3'],
    )

    await actKey(input2, 'ArrowDown')
    await actKey(input2, 'ArrowDown')
    const targetKey = getRows()[2]?.getAttribute('data-workspace-tab-key')
    assert.equal(targetKey, 'overview')
    const optionW = await actKey(input2, '∑', { code: 'KeyW', altKey: true })
    assert.equal(optionW.defaultPrevented, true, 'Option+W must preventDefault to block ∑ input injection')
    assert.equal(closeCount, 0, 'closing a clean tab via Alt+W must keep Omnibox open')
    assert.equal(store.getWorkspaceTabs().strip.tabs.some((t) => t.key === targetKey), false,
      'clean open tab should be closed in place')
    assert.equal(getRows()[2]?.getAttribute('aria-selected'), 'true')

    const closedRow = rowById('closed-tab:c/3')
    assert.ok(closedRow !== undefined, 'recently closed tab row should be rendered in tabs scope')
    await actClick(closedRow)
    assert.equal(closeCount, 1)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'conversation', conversationId: 3 })

    closeCount = 0
    mounted?.unmount()
    mounted = undefined
    store.actions.openTarget({ kind: 'overview' })
    store.registerWorkspaceTabCloseGuard('c/3', async () => false)
    store.setWorkspaceTabDynamicMeta('c/3', { dirty: true })
    try {
      await mountModal(store, { onClose: () => { closeCount += 1 } })
      const input3 = getInput()
      assert.equal(getRows()[0]?.getAttribute('data-workspace-tab-key'), 'c/3')
      await actKey(input3, 'w', { code: 'KeyW', altKey: true })
      await flushMacrotask(20)
      assert.equal(closeCount, 1, 'vetoed dirty-tab close guard must auto-dismiss Omnibox')
      assert.equal(store.getWorkspaceTabs().strip.activeKey, 'c/3')
    } finally {
      store.registerWorkspaceTabCloseGuard('c/3', null)
    }
  })

  test('ArrowLeft/ArrowRight switches scope when search box is empty and preserves text-caret editing when non-empty', async () => {
    const store = makeTestStore({
      activeModal: { kind: 'command-palette' },
      conversations: [makeConv(1, { title: 'Alpha thread' })],
      profiles: [{ id: 'coder', name: 'Coder' }],
      primaryTarget: { kind: 'conversation', conversationId: 1 },
    })

    await mountModal(store)
    const input = getInput()
    const footerText = () => document.querySelector('.palette-footer-hints')?.textContent ?? ''
    assert.ok(footerText().includes('←→'), 'empty-state footer should hint ←→ for scope switching')

    await actKey(input, 'ArrowRight')
    assert.equal(isScopeActive('activity'), true, 'ArrowRight from empty All should switch to fixed activity tab')
    assert.ok(document.activeElement === input, 'focus stays in input after ArrowRight')

    await actKey(input, 'ArrowRight')
    assert.equal(isScopeActive('tabs'), true, 'second ArrowRight should switch to tabs')

    await actKey(input, 'ArrowRight')
    assert.equal(isScopeActive('conversations'), true, 'third ArrowRight should switch to conversations')

    await actKey(input, 'ArrowLeft')
    await actKey(input, 'ArrowLeft')
    await actKey(input, 'ArrowLeft')
    assert.equal(isScopeActive('all'), true, 'ArrowLeft three times should return to all')

    await actKey(input, 'ArrowLeft')
    assert.equal(isScopeActive('commands'), true, 'ArrowLeft from All wraps to commands')

    const shiftRight = await actKey(input, 'ArrowRight', { shiftKey: true })
    assert.equal(shiftRight.defaultPrevented, false)
    assert.equal(isScopeActive('commands'), true)

    await actType(input, 'alpha')
    assert.ok(footerText().includes('Tab'), 'non-empty footer should hint Tab for scope switching')
    assert.equal(footerText().includes('←→'), false)

    const editLeft = await actKey(input, 'ArrowLeft')
    assert.equal(editLeft.defaultPrevented, false, 'ArrowLeft with non-empty query must not be hijacked')
    assert.equal(isScopeActive('commands'), true)

    await actKey(input, 'Tab')
    assert.equal(isScopeActive('all'), true, 'Tab should still cycle scope when query is non-empty')
  })

  test('dedicated Conversations scope supports Load more (limit=100), Overview jump, and in-memory Alt+Up/Down query recall', async () => {
    const requestedUrls: string[] = []
    setFetch(async (input) => {
      const url = String(input)
      requestedUrls.push(url)
      const parsedUrl = new URL(url, 'http://localhost')
      const count = Number(parsedUrl.searchParams.get('limit') ?? '20') >= 100 ? 30 : 20
      const messages = Array.from({ length: count }, (_, idx) => ({
        conversationId: 200 + idx,
        entryId: idx + 1,
        title: `Incident ${idx + 1}`,
        snippet: `Matched rate limit backoff entry ${idx + 1}`,
      }))
      return jsonOk({
        query: parsedUrl.searchParams.get('q') ?? '',
        messages,
        pluginItems: [],
      } satisfies OmniboxSearchResponse)
    })

    const openedTargets: Array<{ target: unknown; opts?: unknown }> = []
    let closeCount = 0
    const store = makeTestStore({
      activeModal: { kind: 'command-palette' },
      conversations: [makeConv(1, { title: 'Rate limit triage' })],
    })
    const origOpenTarget = store.actions.openTarget
    ;(store.actions as unknown as { openTarget: (t: unknown, o?: unknown) => void }).openTarget = (target, opts) => {
      openedTargets.push({ target, opts })
      origOpenTarget(target as never, opts as never)
    }

    await mountModal(store, { onClose: () => { closeCount += 1 } })
    await actType(getInput(), '"rate limit"')
    await flushMacrotask(40)

    const convScopeTab = document.querySelector<HTMLButtonElement>('[data-omnibox-scope="conversations"]')
    assert.ok(convScopeTab !== null)
    await actClick(convScopeTab)
    await flushMacrotask(20)

    const loadMoreBtn = document.querySelector<HTMLButtonElement>('[data-omnibox-load-more="true"]')
    assert.ok(loadMoreBtn !== null, 'Load more button should appear when remote messages hit default threshold')
    await actClick(loadMoreBtn)
    await flushMacrotask(40)

    assert.ok(requestedUrls.some((u) => u.includes('limit=100')),
      `Load more must request limit=100, got: ${requestedUrls.join(', ')}`)
    assert.equal(document.querySelectorAll('[data-omnibox-kind="message"]').length, 30,
      'Load more should render all 30 expanded message hits')
    assert.ok(document.querySelector('[data-omnibox-load-more="true"]') === null)

    const overviewBtn = document.querySelector<HTMLButtonElement>('[data-omnibox-directory-btn="true"]')
    assert.ok(overviewBtn !== null, 'Conversations scope should expose Filter in overview button')
    await actClick(overviewBtn)
    assert.deepEqual(openedTargets.at(-1)?.target, { kind: 'overview', params: { q: 'rate limit' } })
    assert.equal(closeCount, 1)

    await mountModal(store, { onClose: () => { closeCount += 1 } })
    const input2 = getInput()
    await actType(input2, 'triage')
    await flushMacrotask(40)
    await actKey(input2, 'Enter')
    assert.equal(window.localStorage.getItem(OMNIBOX_FRECENCY_STORAGE_KEY)?.includes('triage') ?? false, false)
    assert.equal(window.sessionStorage.length, 0)

    await mountModal(store, { onClose: () => { closeCount += 1 } })
    const input3 = getInput()
    assert.equal(input3.value, '', 'reopened omnibox must start empty to preserve 0ms empty state')
    await actKey(input3, 'ArrowUp', { altKey: true })
    assert.equal(input3.value, 'triage', 'Alt+ArrowUp must recall last executed query from memory')
    await actKey(input3, 'ArrowDown', { altKey: true })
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
    setFetch(async (input) =>
      jsonOk({
        query: 'rate limit',
        messages: messages.slice(0, String(input).includes('limit=100') ? 30 : 20),
        pluginItems: [],
      } satisfies OmniboxSearchResponse),
    )

    const store = makeTestStore({
      activeModal: { kind: 'command-palette' },
      primaryTarget: { kind: 'skills' },
      skills,
      profiles,
      conversations: [makeConv(1, { title: 'Alpha Rate Limit' })],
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
    ;(store.actions as unknown as { invokePluginAction: (p: string, a: string) => Promise<void> }).invokePluginAction =
      async (pluginId, actionId) => {
        invokedActions.push({ pluginId, actionId })
      }

    let closedCount = 0
    await mountModal(store, { onClose: () => { closedCount += 1 }, searchDebounceMs: 10 }, 30)
    const input = getInput()

    const contextToggleBtn = document.querySelector<HTMLButtonElement>('[data-omnibox-context-toggle="true"]')
    assert.ok(contextToggleBtn?.querySelector('kbd') !== null, 'context toggle button must show visible Kbd hint')
    await actKey(input, 'ç', { code: 'KeyC', altKey: true })
    const activePill = document.querySelector<HTMLElement>('[data-omnibox-context-pill="active"]')
    assert.ok(activePill !== null, 'Alt+C enables contextOnly pill')
    assert.ok(activePill.querySelector('kbd') !== null, 'active context pill must show visible Kbd hint')
    await actKey(input, 'c', { code: 'KeyC', altKey: true })
    assert.ok(document.querySelector('[data-omnibox-context-pill="active"]') === null,
      'second Alt+C disables contextOnly pill')

    await actType(input, 'Inspect Tool')
    await flushMacrotask(30)
    await actClick(rowById('plugin:demo:tools/inspect'))
    const previewEl = document.querySelector<HTMLElement>('.palette-preview')!
    assert.ok(previewEl !== null, 'preview panel mounts')
    assert.ok(previewEl.contains(document.activeElement), 'opening preview moves focus into preview panel')

    const tabInPreview = await actKey(document.activeElement ?? previewEl, 'Tab')
    assert.equal(tabInPreview.defaultPrevented, false, 'Tab inside preview must remain normal Tab navigation')
    assert.equal(isScopeActive('all'), true)

    await actKey(previewEl, 'Escape')
    assert.ok(document.querySelector('.palette-preview') === null)
    assert.ok(document.activeElement === input, 'Esc from preview returns focus to search input')

    await actClick(rowById('plugin:demo:tools/inspect'))
    await actKey(document.querySelector<HTMLElement>('.palette-preview')!, 'Enter', { ctrlKey: true })
    assert.equal(closedCount, 1)
    assert.deepEqual(invokedActions, [{ pluginId: 'demo:tools', actionId: 'run-inspect' }])

    await actType(input, 'Agent Alpha')
    await flushMacrotask(30)
    const viewAllOpt = document.querySelector<HTMLButtonElement>('.omnibox-view-all-btn[role="option"]')
    assert.ok(viewAllOpt !== null, 'View All renders as selectable role="option" row')
    await actKey(input, 'End')
    const lastOption = [...document.querySelectorAll<HTMLElement>('.palette-listbox [role="option"][data-idx]')].at(-1)
    assert.equal(lastOption?.getAttribute('aria-selected'), 'true', 'End jumps selection to last virtual row')
    await actKey(input, 'Home')
    assert.equal(
      document.querySelector<HTMLElement>(
        '.palette-listbox [role="option"][data-idx="0"]')?.getAttribute('aria-selected'),
      'true',
      'Home jumps selection to first virtual row',
    )

    const viewAllIdx = Number(viewAllOpt.dataset.idx)
    for (let i = 0; i < viewAllIdx; i += 1) await actKey(input, 'ArrowDown')
    assert.equal(viewAllOpt.getAttribute('aria-selected'), 'true')
    await actKey(input, 'Enter')
    assert.ok(isScopeActive('pages') || isScopeActive('commands'), 'Enter on View All jumps to its target scope')

    await actClick(document.querySelector('[data-omnibox-scope="conversations"]'))
    await actType(input, 'rate limit')
    await flushMacrotask(40)
    const loadMoreOpt = document.querySelector<HTMLButtonElement>('[data-omnibox-load-more="true"][role="option"]')
    assert.ok(loadMoreOpt !== null, 'Load More renders as selectable role="option" row')
    await actKey(input, 'End')
    assert.equal(loadMoreOpt.getAttribute('aria-selected'), 'true', 'End selects Load More row')
    await actKey(input, 'Enter')
    await flushMacrotask(40)
    assert.equal(document.querySelectorAll('[data-omnibox-kind="message"]').length, 30,
      'Enter on Load More expands all 30 hits')
  })

  test('plugin-action secondaryAction runs in-place without navigating away and gates confirm-protected items via ConfirmDialog', async () => {
    const invoked: Array<{
      pluginId: string; actionId: string; input: unknown; conversationId: number | undefined }> = []
    const openedTargets: Array<{ target: unknown; opts: unknown }> = []
    const notices: Array<{ title: string; body?: string; level: string }> = []
    let closeCount = 0

    setFetch(async () =>
      jsonOk({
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
      } satisfies OmniboxSearchResponse),
    )

    const store = makeTestStore({
      locale: 'zh-CN',
      activeModal: { kind: 'command-palette' },
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: 'Active chat' })],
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

    const searchDeploy = async () => {
      await mountModal(store, { onClose: () => { closeCount += 1 }, searchDebounceMs: 10 }, 25)
      await actType(getInput(), 'deploy')
      await flushMacrotask(40)
    }

    await searchDeploy()
    await actClick(rowById('plugin-hit:builtin:workflow/preset:fast')?.querySelector('.omnibox-secondary-btn'))
    await flushMacrotask()
    assert.equal(closeCount, 1)
    assert.equal(openedTargets.length, 0, 'in-place plugin-action secondaryAction must NOT navigate away')
    assert.deepEqual(invoked, [
      { pluginId: 'builtin:workflow', actionId: 'run', input: { preset: 'fast' }, conversationId: undefined },
    ])
    assert.equal(notices.length, 0, 'when successNotice is omitted, host must not stack a generic duplicate toast')

    await searchDeploy()
    await actClick(rowById('plugin-hit:builtin:workflow/preset:prod')?.querySelector('.omnibox-secondary-btn'))
    await flushMacrotask()
    assert.equal(invoked.length, 1, 'must NOT execute before user confirms')
    assert.equal(closeCount, 1, 'must NOT dismiss omnibox modal before confirmation completes')
    const alertDialog = document.querySelector<HTMLElement>('[role="alertdialog"]')
    assert.ok(alertDialog !== null, 'ConfirmDialog must open for confirm-protected secondaryAction')
    assert.match(alertDialog.textContent ?? '', /确认运行预设/)

    const confirmBtn = [...alertDialog.querySelectorAll<HTMLButtonElement>('button')].find(
      (btn) => btn.textContent?.trim() === '确认运行',
    )
    assert.ok(confirmBtn !== undefined)
    await actClick(confirmBtn)
    await flushMacrotask()
    assert.equal(closeCount, 2)
    assert.equal(openedTargets.length, 0, 'confirmed plugin-action secondaryAction must NOT navigate away')
    assert.deepEqual(invoked[1], {
      pluginId: 'builtin:workflow',
      actionId: 'run',
      input: { preset: 'prod' },
      conversationId: undefined,
    })
  })

  test('pinyin search filters fresh and cached workspace snapshots by the current query and conversation', async () => {
    const snapshotRequests: number[] = []
    setFetch(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/api/actions/custom%3Afiles/search_files')) {
        const { input: { query, conversationId } } = JSON.parse(String(init?.body)) as {
          input: { query: string; conversationId: number }
        }
        if (query === '') {
          snapshotRequests.push(conversationId)
          const files = conversationId === 1
            ? ['AGENTS.md', 'README.md', 'CHANGELOG.md', '失败报告.md', '工具手册.md']
            : ['README.md', '工具清单.md']
          return jsonOk({ items: files.map((id) => ({ id, label: id })) })
        }
        const items = query === 'shibai' ? [{ id: 'server-match.md', label: 'server-match.md' }] : []
        return jsonOk({ items })
      }
      return emptySearch(new URL(url, window.location.href).searchParams.get('q') ?? '')
    })
    const store = makeTestStore({
      activeModal: { kind: 'command-palette' },
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [
        makeConv(1, { title: '处理失败', cwd: '/one' }),
        makeConv(2, { title: '工具索引', cwd: '/two' }),
      ],
      plugins: [makePlugin('custom:files', 'Workspace Files')],
      uiContributions: [{
        pluginId: 'custom:files',
        surface: 'composer.completer',
        spec: {
          id: 'ws-files',
          label: 'Workspace Files',
          trigger: '@',
          purpose: 'workspace-files',
          source: { kind: 'action', actionId: 'search_files' },
        },
      }],
      actions: [{
        id: 'search_files',
        pluginId: 'custom:files',
        description: 'Search workspace files',
        visibility: 'public',
        idempotent: true,
        inputSchema: { type: 'object', properties: { conversationId: { type: 'number' }, query: { type: 'string' } } },
        outputSchema: { type: 'object' },
      }],
    })

    await mountModal(store, { searchDebounceMs: 0 })
    const input = getInput()
    const workspacePaths = () => getRows().flatMap((row) => {
      const id = row.dataset.omniboxId
      return id?.startsWith('workspace-file:') ? [id] : []
    }).sort()

    await actType(input, 'shibai')
    await waitForCondition(() => hasRow('workspace-file:1:失败报告.md'))
    assert.ok(getRows().some((row) => row.textContent?.includes('处理失败')))
    assert.deepEqual(workspacePaths(), ['workspace-file:1:server-match.md', 'workspace-file:1:失败报告.md'])

    await actType(input, 'gongju')
    await waitForCondition(() => hasRow('workspace-file:1:工具手册.md'))
    assert.ok(getRows().some((row) => row.textContent?.includes('工具索引')))
    assert.deepEqual(workspacePaths(), ['workspace-file:1:工具手册.md'])
    assert.deepEqual(snapshotRequests, [1])

    await act(async () => {
      store.actions.openTarget({ kind: 'conversation', conversationId: 2 })
    })
    assert.ok(!hasRow('workspace-file:1:工具手册.md'))
    await waitForCondition(() => hasRow('workspace-file:2:工具清单.md'))
    assert.deepEqual(workspacePaths(), ['workspace-file:2:工具清单.md'])
    assert.deepEqual(snapshotRequests, [1, 2])
  })

  test('workspace files + message joint search via purpose=workspace-files, direct result preview (Alt+P & Esc), and openFilePreview integration', async () => {
    const fileOpens: Array<unknown> = []
    setFetch(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/api/actions/custom%3Afiles/search_workspace_files')) {
        return jsonOk({
          items: [
            {
              id: 'src/omnibox/matcher.ts',
              label: 'matcher.ts',
              hint: 'src/omnibox/matcher.ts',
              icon: 'file-code',
            },
          ],
        })
      }
      if (url.includes('/api/conversations/1/files/content')) {
        return new Response('export function scoreOmniboxItem() {\n  return null\n}\n', {
          status: 200,
          headers: {
            'Content-Type': 'text/plain',
            'x-helmx-resolved-path': encodeURIComponent('/repo/src/omnibox/matcher.ts'),
            'x-helmx-workspace-path': encodeURIComponent('src/omnibox/matcher.ts'),
            'x-helmx-inside-cwd': '1',
          },
        })
      }
      if (url.includes('/api/omnibox/search')) {
        return jsonOk({
          query: 'matcher',
          messages: [
            {
              conversationId: 1,
              entryId: 42,
              title: 'Omnibox Polish',
              snippet: 'Updated matcher scoring rules',
              highlights: [{ start: 8, end: 15 }],
            },
          ],
          pluginItems: [],
        } satisfies OmniboxSearchResponse)
      }
      return jsonOk({})
    })

    const wsCompleterUi: PluginUiContribution = {
      pluginId: 'custom:files',
      surface: 'composer.completer',
      spec: {
        id: 'ws-files',
        label: 'Workspace Files',
        trigger: '@',
        purpose: 'workspace-files',
        source: { kind: 'action', actionId: 'search_workspace_files' },
      },
    }
    const wsActionManifest: ActionManifest = {
      id: 'search_workspace_files',
      pluginId: 'custom:files',
      description: 'Search workspace files',
      visibility: 'public',
      idempotent: true,
      inputSchema: { type: 'object', properties: { conversationId: { type: 'number' }, query: { type: 'string' } } },
      outputSchema: { type: 'object' },
    }

    let closedCount = 0
    const store = makeTestStore({
      activeModal: { kind: 'command-palette' },
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: 'Omnibox Polish', cwd: '/repo', profileId: 'coder' })],
      plugins: [makePlugin('custom:files', 'Workspace Files', true)],
      uiContributions: [wsCompleterUi],
      actions: [wsActionManifest],
    })
    store.actions.openFilePreview = (opts) => {
      fileOpens.push(opts)
    }

    await mountModal(store, { onClose: () => { closedCount += 1 }, searchDebounceMs: 15 })
    const input = getInput()
    await actType(input, 'matcher')
    await flushMacrotask(40)

    const fileRow = rowById('workspace-file:1:src/omnibox/matcher.ts')
    const msgRow = rowById('msg:1:42')
    assert.ok(fileRow !== undefined, 'workspace file hit should render alongside messages')
    assert.ok(msgRow !== undefined, 'message hit should render in joint search')
    assert.ok(
      fileRow.querySelector('.omnibox-subtitle mark.palette-highlight')?.textContent?.toLowerCase() === 'matcher',
      'non-message workspace file subtitle should highlight matched query',
    )

    // Move selection to workspace file row and open direct preview with Alt+P (blocking Option+P `π`)
    const fileIdx = Number(fileRow.dataset.idx)
    for (let i = 0; i < fileIdx; i += 1) await actKey(input, 'ArrowDown')
    assert.equal(selectedId(), 'workspace-file:1:src/omnibox/matcher.ts')

    const altP = await actKey(input, 'π', { code: 'KeyP', altKey: true })
    assert.equal(altP.defaultPrevented, true)
    await flushMacrotask(30)

    const previewPane = document.querySelector<HTMLElement>('[data-testid="omnibox-item-preview"]')
    assert.ok(previewPane !== null, 'direct result preview pane should render')
    assert.ok(previewPane.textContent?.includes('scoreOmniboxItem'), 'preview pane renders real file content')

    // Esc closes preview without clearing query or closing modal
    await actKey(input, 'Escape')
    assert.ok(document.querySelector('[data-testid="omnibox-item-preview"]') === null)
    assert.equal(input.value, 'matcher')
    assert.equal(closedCount, 0)

    // Clicking the workspace file opens it via openWorkspaceFileVerified -> openFilePreview
    await actClick(fileRow)
    await flushMacrotask(30)
    assert.equal(closedCount, 1)
    assert.deepEqual(fileOpens[0], {
      conversationId: 1,
      path: 'src/omnibox/matcher.ts',
      mode: 'preview',
    })
  })

  test('quick actions on results: IME-guarded inline rename (F2/Alt+R/Esc), preview archive with Undo, and All-scope closed tab restore', async () => {
    const patches: Array<{ url: string; body: Record<string, unknown> }> = []
    let liveStore: ReturnType<typeof makeTestStore> | null = null
    setFetch(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/api/conversations/') && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
        patches.push({ url, body })
        const updatedConv = makeConv(2, {
          title: String(body.title ?? 'Beta thread'),
          tags: (body.tags as string[]) ?? [],
        })
        liveStore?.updateLive((prev) => ({
          ...prev,
          conversations: prev.conversations.map((c) => (c.id === 2 ? updatedConv : c)),
        }))
        return jsonOk(updatedConv)
      }
      if (url.includes('/api/omnibox/search')) {
        return emptySearch('beta')
      }
      return jsonOk({})
    })

    const store = makeTestStore({
      activeModal: { kind: 'command-palette' },
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [
        makeConv(1, { title: 'Alpha thread', profileId: 'coder' }),
        makeConv(2, { title: 'Beta thread', profileId: 'coder', tags: [] }),
        makeConv(3, { title: 'Gamma closed', profileId: 'coder' }),
      ],
    })
    liveStore = store
    store.actions.openTarget({ kind: 'conversation', conversationId: 3 })
    store.actions.closeWorkspaceTab('c/3')

    let closedCount = 0
    await mountModal(store, { onClose: () => { closedCount += 1 }, searchDebounceMs: 15 })
    const input = getInput()

    // Empty state in All scope surfaces recently closed tab for immediate restore
    assert.ok(hasRow('closed-tab:c/3'), 'recently closed tab should be discoverable in All empty state')

    await actType(input, 'Beta')
    await flushMacrotask(30)
    assert.equal(selectedId(), 'conv:2')

    // F2 enters inline rename mode inside the row
    await actKey(input, 'F2')
    await flushMacrotask(10)
    const renameInput = document.querySelector<HTMLInputElement>('.omnibox-rename-form input')
    assert.ok(renameInput !== null, 'inline rename input should appear')

    // IME composition guards Enter and Escape inside rename input
    await act(async () => {
      renameInput.dispatchEvent(new Event('compositionstart'))
      renameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }))
    })
    assert.ok(document.querySelector('.omnibox-rename-form input') !== null, 'IME Esc must not cancel rename')
    await act(async () => {
      renameInput.dispatchEvent(new Event('compositionend'))
    })

    // Esc cancels rename cleanly without closing Omnibox
    await actKey(renameInput, 'Escape')
    assert.ok(document.querySelector('.omnibox-rename-form input') === null)
    assert.equal(closedCount, 0)

    // Alt+R re-enters rename, typing new title + Enter saves via PATCH
    await actKey(input, 'r', { code: 'KeyR', altKey: true })
    await flushMacrotask(10)
    const renameInput2 = document.querySelector<HTMLInputElement>('.omnibox-rename-form input')!
    assert.ok(renameInput2 !== null)
    await actType(renameInput2, 'Beta Renamed')
    await act(async () => {
      renameInput2.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    await flushMacrotask(20)
    assert.equal(patches.length, 1)
    assert.equal(patches[0]!.url.includes('/api/conversations/2'), true)
    assert.deepEqual(patches[0]!.body, { title: 'Beta Renamed' })
    assert.ok(document.querySelector('.omnibox-rename-form input') === null)

    // Preview pane Archive button archives the selected conversation via executeSingleArchiveWithUndo and attaches an Undo toast
    await actKey(input, 'p', { code: 'KeyP', altKey: true })
    await flushMacrotask(10)
    const previewActions = [...document.querySelectorAll<HTMLButtonElement>('.omnibox-item-preview-actions button')]
    const archiveBtn = previewActions.find((b) => b.textContent?.trim() === 'Archive')!
    assert.ok(archiveBtn !== undefined, 'preview panel should render Archive action for archivable conversation')
    await actClick(archiveBtn)
    await flushMacrotask(20)
    assert.equal(patches.length, 2)
    assert.ok(Array.isArray(patches[1]!.body.tags) && (patches[1]!.body.tags as string[]).includes('helmx:archived'))
    const archiveNotice = store.getNotices().find((n) => n.tag === 'archive-single:2')
    assert.ok(archiveNotice?.action !== undefined, 'archive notice should include Undo action')
    await act(async () => {
      await archiveNotice!.action!.onAction()
    })
    assert.equal(patches.length, 3)
    assert.ok(Array.isArray(patches[2]!.body.tags) && !(patches[2]!.body.tags as string[]).includes('helmx:archived'))
  })

  test('missing capability suppresses workspace requests, while plugin disable and logout purge suggest & workspace caches', async () => {
    const actionRequests: string[] = []
    let suggestRequests = 0
    setFetch(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/api/actions/')) {
        actionRequests.push(url)
        return jsonOk({
          items: [{ id: 'src/app.ts', label: 'app.ts', hint: 'src/app.ts', icon: 'file-code' }],
        })
      }
      if (url.includes('/api/omnibox/suggest')) {
        suggestRequests += 1
        return jsonOk({
          surface: { kind: 'screen', pluginId: 'custom:notes', screenId: 'home' },
          items: [
            {
              id: 'custom:notes/n1',
              pluginId: 'custom:notes',
              itemId: 'n1',
              title: 'Alpha Note',
              target: 'screen:custom:notes/home?note=n1',
              score: 90,
              contextMatch: 'primary',
            },
          ],
          failedPlugins: [],
        } satisfies OmniboxSuggestResponse)
      }
      if (url.includes('/api/omnibox/search')) {
        return emptySearch('app')
      }
      return jsonOk({})
    })

    const notesScreenUi: PluginUiContribution = {
      pluginId: 'custom:notes',
      surface: 'screen',
      spec: { id: 'home', label: 'Notes Home' },
    }
    const wsCompleterUi: PluginUiContribution = {
      pluginId: 'custom:files',
      surface: 'composer.completer',
      spec: {
        id: 'ws-files',
        label: 'Workspace Files',
        trigger: '@',
        purpose: 'workspace-files',
        source: { kind: 'action', actionId: 'search_files' },
      },
    }
    const wsAction: ActionManifest = {
      id: 'search_files',
      pluginId: 'custom:files',
      description: 'Search files',
      visibility: 'public',
      idempotent: true,
      inputSchema: { type: 'object', properties: { conversationId: { type: 'number' }, query: { type: 'string' } } },
      outputSchema: { type: 'object' },
    }

    // 1. Without purpose=workspace-files capability, zero workspace file action requests fire
    const noCapStore = makeTestStore({
      activeModal: { kind: 'command-palette' },
      primaryTarget: { kind: 'conversation', conversationId: 1 },
      conversations: [makeConv(1, { title: 'Conv 1', cwd: '/repo', profileId: 'coder' })],
      plugins: [makePlugin('custom:notes', 'Notes', true)],
      uiContributions: [notesScreenUi],
    })
    await mountModal(noCapStore, { searchDebounceMs: 10 })
    await actType(getInput(), 'app')
    await flushMacrotask(30)
    assert.equal(actionRequests.length, 0)

    // 2. With active provider, search caches results; disabling plugin invalidates immediately; logout clears suggest & workspace caches
    const store = makeTestStore({
      activeModal: { kind: 'command-palette' },
      primaryTarget: { kind: 'screen', pluginId: 'custom:notes', screenId: 'home' },
      conversations: [makeConv(1, { title: 'Conv 1', cwd: '/repo', profileId: 'coder' })],
      plugins: [
        makePlugin('custom:files', 'Files', true),
        makePlugin('custom:notes', 'Notes', true),
      ],
      uiContributions: [notesScreenUi, wsCompleterUi],
      actions: [wsAction],
    })
    await mountModal(store, { searchDebounceMs: 10 })
    await flushMacrotask(20)
    assert.equal(suggestRequests, 1)
    assert.ok(hasRow('plugin-hit:custom:notes/n1'))

    // Switch to conversation to trigger workspace search
    act(() => {
      store.actions.openTarget({ kind: 'conversation', conversationId: 1 })
    })
    await actType(getInput(), 'app')
    await flushMacrotask(35)
    assert.ok(hasRow('workspace-file:1:src/app.ts'))
    const callsBeforeDisable = actionRequests.length
    assert.ok(callsBeforeDisable >= 1)

    // Disabling custom:files clears workspace file rows immediately and stops requesting it
    act(() => {
      store.updateLive((prev) => ({
        ...prev,
        plugins: prev.plugins.map((p) => (p.id === 'custom:files' ? { ...p, enabled: false } : p)),
      }))
    })
    await flushMacrotask(30)
    assert.equal(hasRow('workspace-file:1:src/app.ts'), false)
    assert.equal(actionRequests.length, callsBeforeDisable)

    // Re-enabling + clearing query on screen surface re-fetches suggest (was invalidated on plugin toggle)
    act(() => {
      store.actions.openTarget({ kind: 'screen', pluginId: 'custom:notes', screenId: 'home' })
      store.updateLive((prev) => ({
        ...prev,
        plugins: prev.plugins.map((p) => (p.id === 'custom:files' ? { ...p, enabled: true } : p)),
      }))
    })
    await actType(getInput(), '')
    await flushMacrotask(30)
    assert.equal(suggestRequests, 2)

    // Logout clears suggestCache so subsequent re-login does NOT serve stale suggest cache
    const internal = store as unknown as { patchAuth: (p: { authenticated: boolean }) => void }
    act(() => {
      internal.patchAuth({ authenticated: false })
    })
    await flushMacrotask(20)
    assert.equal(hasRow('plugin-hit:custom:notes/n1'), false)

    act(() => {
      internal.patchAuth({ authenticated: true })
    })
    await flushMacrotask(20)
    assert.equal(suggestRequests, 3)
  })

  test('OmniboxItemPreview renders explicit error on detail failure, never marks unread read, isolates item switches, and refreshes on conv revision bump', async () => {
    const patchCalls: Array<string> = []
    let conv1DetailCalls = 0
    setFetch(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.includes('/api/conversations/1') && init?.method === 'PATCH') {
        patchCalls.push(url)
        return jsonOk({})
      }
      if (url.includes('/api/conversations/1')) {
        conv1DetailCalls += 1
        return jsonOk({
          conversation: makeConv(1, { title: 'Unread Thread', unread: true }),
          entries: [
            {
              id: `e-${conv1DetailCalls}`,
              kind: 'helmx.input',
              ts: 1000 * conv1DetailCalls,
              data: { text: conv1DetailCalls === 1 ? 'First message turn' : 'Updated streaming turn' },
            },
          ],
        })
      }
      if (url.includes('/api/conversations/2')) {
        return new Response(JSON.stringify({ error: { code: 'not_found', message: 'Conversation 2 failed' } }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      if (url.includes('/api/omnibox/search')) {
        return emptySearch('Thread')
      }
      return jsonOk({})
    })

    const store = makeTestStore({
      activeModal: { kind: 'command-palette' },
      primaryTarget: { kind: 'overview' },
      conversations: [
        makeConv(1, { title: 'Unread Thread', unread: true, lastEntryId: 10, updatedAt: 1000 }),
        makeConv(2, { title: 'Broken Thread', unread: false, lastEntryId: 20, updatedAt: 900 }),
      ],
    })

    await mountModal(store, { searchDebounceMs: 10 })
    const input = getInput()
    await actType(input, 'Thread')
    await flushMacrotask(30)

    assert.equal(selectedId(), 'conv:1')
    await actKey(input, 'p', { code: 'KeyP', altKey: true })
    await flushMacrotask(30)

    const preview1 = document.querySelector<HTMLElement>('[data-testid="omnibox-item-preview"]')
    assert.ok(preview1 !== null)
    assert.ok(preview1.textContent?.includes('First message turn'))
    assert.equal(patchCalls.length, 0, 'previewing unread conversation must NEVER mark it read')

    // Live revision bump on conv 1 triggers fresh detail fetch in preview
    act(() => {
      store.updateLive((prev) => ({
        ...prev,
        conversations: prev.conversations.map((c) =>
          c.id === 1 ? { ...c, lastEntryId: 11, updatedAt: 2000 } : c,
        ),
      }))
    })
    await flushMacrotask(30)
    const preview1Updated = document.querySelector<HTMLElement>('[data-testid="omnibox-item-preview"]')
    assert.ok(preview1Updated?.textContent?.includes('Updated streaming turn'))

    // Switching selection to conv 2 immediately isolates preview state and renders explicit error (NOT empty no-messages)
    await actKey(input, 'ArrowDown')
    assert.equal(selectedId(), 'conv:2')
    const previewImmediate = document.querySelector<HTMLElement>('[data-testid="omnibox-item-preview"]')
    assert.equal(
      previewImmediate?.textContent?.includes('Updated streaming turn'),
      false,
      'switching preview target must never retain stale content from previous item',
    )
    await flushMacrotask(30)
    const preview2 = document.querySelector<HTMLElement>('[data-testid="omnibox-item-preview"]')
    assert.ok(preview2 !== null)
    assert.ok(preview2.textContent?.includes('Unable to load preview'))
    assert.equal(preview2.textContent?.includes('No recent messages loaded yet'), false)
  })
})
