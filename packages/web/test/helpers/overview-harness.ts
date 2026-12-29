import * as React from 'react'
import { act } from 'react'
import { HelmxError, isPluginSummaryActive, type ConversationSummary, type ConversationTreeQuery } from '@helmx/protocol'
import { conversationTreeBackground, conversationTreeDirectories, conversationTreeFixture, conversationTreeTrackingDocs, indexConversationTreeQuery, prepareConversationTreeQuery, readConversationTreeQuery } from '@helmx/kernel/testing'
import { actPointerDown } from './dom-interactions.js'
import { actClick, flushMacrotask, flushMicrotasks, mountDomRoot, mustQuery, resetHappyDom, waitForCondition, withMountedRoot, type MountedDomRoot } from './dom-harness.js'
import { stubFetchJson, withFetchJson, type FetchJsonRouteHandler, type RecordedFetchCall } from './fetch-stub.js'
import { makeConversation, makePlugin } from './fixtures.js'
import { makeTestStore, type TestStoreOverrides } from './store.js'
import type { HelmxExternalStore } from '../../src/lib/helmx-store.js'

const e = React.createElement
export const BASE_PROFILES = [{ id: 'assistant', name: '个人助理' }, { id: 'coder', name: '编码专员' }]

// resetHappyDom already disposes stores created by makeTestStore and resets the overview debounce.
export const disposeOverviewTestEnv = resetHappyDom
export const runAct = (fn: () => void | Promise<void>) => act(async () => { await fn() })

export const conv = (partial: Partial<ConversationSummary> & { id: number }): ConversationSummary =>
  makeConversation(partial.id, { title: `会话 ${partial.id}`, cwd: '/tmp', model: 'zhipu/glm-4.6', thinkingLevel: '', completionSeq: 1, createdAt: partial.id * 1000, updatedAt: partial.id * 1000, ...partial })

export const groupDirectoryFixture = () => ({
  plugins: [makePlugin({ id: 'demo:teams' })],
  uiContributions: [{
    pluginId: 'demo:teams', surface: 'sidebar.item' as const,
    spec: {
      id: 'teams', label: 'Teams', target: 'screen:demo:teams/list?tab=all',
      conversationGroups: { doc: 'roster', label: { en: 'Team', 'zh-CN': '团队' }, groupParam: 'teamId' },
    },
  }],
  pluginDocs: {
    'demo:teams/roster': {
      revision: 2,
      groups: [
        { id: 'a', label: 'Alpha', profileId: 'coder', nodeId: 'remote', cwd: '/work/tools' },
        { id: 'b', label: 'Beta' }, { id: 'c', label: 'Closed', archived: true },
      ],
      byConversation: { 1: 'a', 2: 'b', 4: 'a' },
    },
  },
})

export function overviewStore(overrides: TestStoreOverrides = {}): HelmxExternalStore {
  return makeTestStore({ profiles: BASE_PROFILES, ...overrides })
}

export const overviewScenarioStore = (): HelmxExternalStore => overviewStore({
  conversations: [
    conv({ id: 1, title: '出错的重构', profileId: 'assistant', createdAt: 9000, updatedAt: 9000 }),
    conv({ id: 11, parentConversationId: 1, title: '待审批子任务', status: 'blocked', createdAt: 9100, updatedAt: 9200 }),
    conv({ id: 2, title: '在跑的调研', profileId: 'coder', status: 'working', doing: '正在检索文档', createdAt: 8000, updatedAt: 8000 }),
    conv({ id: 3, title: '安静会话', profileId: 'coder', status: 'idle', createdAt: 7000, updatedAt: 7000 }),
  ],
  primaryTarget: { kind: 'overview' },
})

export const batchScenarioStore = (): HelmxExternalStore => overviewStore({
  conversations: [
    conv({ id: 1, title: '常规根 A', profileId: 'assistant', createdAt: 9000, updatedAt: 9000 }),
    conv({ id: 2, title: '常规根 B', profileId: 'coder', createdAt: 8000, updatedAt: 8000 }),
    conv({ id: 4, title: 'helmx 会话根', ownedBy: 'helmx', createdAt: 6000, updatedAt: 6000 }),
  ],
  primaryTarget: { kind: 'overview', params: { source: 'all' } },
})

async function overviewElement(store: HelmxExternalStore, isSplit?: boolean): Promise<React.ReactElement> {
  const [{ ConversationOverview }, { HostStoreProviders }] = await Promise.all([
    import('../../src/overview/ConversationOverview.js'),
    import('./host-store.js'),
  ])
  return e(HostStoreProviders, { value: store }, e(ConversationOverview, isSplit !== undefined ? { isSplit } : undefined))
}

export function stubOverviewQuery(store: HelmxExternalStore) {
  const fetch = globalThis.fetch
  return stubFetchJson({ 'POST /api/conversations/query': (call: RecordedFetchCall) => {
    try { return archiveQueryFixture(store, call.json as ConversationTreeQuery) }
    catch (error) {
      if (!(error instanceof HelmxError)) throw error
      return Response.json({ error: { code: error.code, message: error.message } }, { status: error.status })
    }
  } }, { fallback: (call: RecordedFetchCall) => fetch(call.input, call.init) })
}

export async function mountOverview(store: HelmxExternalStore, isSplit?: boolean): Promise<MountedDomRoot> {
  const { restore } = stubOverviewQuery(store)
  try {
    const mounted = await mountDomRoot(await overviewElement(store, isSplit))
    return { ...mounted, unmount: async () => { try { await mounted.unmount() } finally { restore() } } }
  } catch (error) { restore(); throw error }
}

export async function withQueryOverview<T>(store: HelmxExternalStore, fn: (mounted: MountedDomRoot) => Promise<T> | T, isSplit?: boolean): Promise<T> {
  return withMountedRoot(await overviewElement(store, isSplit), fn)
}

export async function withOverviewStoreRoot<T>(store: HelmxExternalStore, element: React.ReactElement,
  fn: (mounted: MountedDomRoot) => Promise<T> | T, options?: import('./host-store.js').MountStoreRootOptions): Promise<T> {
  const { withStoreRoot } = await import('./host-store.js')
  const { restore } = stubOverviewQuery(store)
  try { return await withStoreRoot(store, element, fn, options) } finally { restore() }
}

export async function withOverview<T>(store: HelmxExternalStore, fn: (mounted: MountedDomRoot) => Promise<T> | T, isSplit?: boolean): Promise<T> {
  const { restore } = stubOverviewQuery(store)
  try { return await withQueryOverview(store, fn, isSplit) } finally { restore() }
}

export function archiveQueryResponse(input: ConversationTreeQuery, { conversations, profiles = BASE_PROFILES,
  activePlugins = new Set<string>(), uiContributions = [], pluginDocs = {}, pendingAsks = [], membershipReader, bootId = 'fixture-boot', seq = 0,
}: { conversations: readonly ConversationSummary[] } & Partial<Pick<Parameters<typeof indexConversationTreeQuery>[1], 'profiles' | 'activePlugins'> & {
  membershipReader: Parameters<typeof conversationTreeDirectories>[0]['conversationGroupMembershipReader']
  uiContributions: ReturnType<HelmxExternalStore['getLiveState']>['uiContributions']
  pendingAsks: ReturnType<HelmxExternalStore['getLiveState']>['pendingAsks']
  pluginDocs: Readonly<Record<string, unknown>>; bootId: string; seq: number
}>) {
  const redact = (value: string) => value
  const host: Parameters<typeof conversationTreeDirectories>[0] = {
    listUi: () => uiContributions.filter(item => activePlugins.has(item.pluginId)),
    conversationGroupMembershipReader: membershipReader ?? (() => undefined),
    getPublicDoc: (pluginId, name) => {
      const key = `${pluginId}/${name}`
      if (!Object.hasOwn(pluginDocs, key)) throw new HelmxError('plugin_doc_not_found', key, 404)
      return { pluginId, name, value: pluginDocs[key] }
    },
  }
  const directories = conversationTreeDirectories(host, input.locale ?? 'en', redact)
  const trackingDocs = conversationTreeTrackingDocs(host)
  const pendingAskConversationIds = new Set(pendingAsks.filter(ask => ask.status === 'pending').map(ask => ask.conversationId))
  const prepared = prepareConversationTreeQuery(input, bootId, Date.now())
  const index = indexConversationTreeQuery(prepared, {
    conversations: conversationTreeFixture(conversations), profiles, directories, activePlugins, trackingDocs, pendingAskConversationIds, redact,
    pluginBackground: conversationTreeBackground(host),
  })
  const byId = new Map(conversations.map(conv => [conv.id, conv]))
  return readConversationTreeQuery(input, prepared, index, { bootId, seq, redact, read: id => byId.get(id)! })
}

export function archiveQueryFixture(store: HelmxExternalStore, input: ConversationTreeQuery, conversations = store.getConversationWorkingSet()) {
  const live = store.getLiveState()
  return archiveQueryResponse(input, {
    ...live, conversations, profiles: store.getProfilesSlice().profiles,
    activePlugins: new Set(live.plugins.filter(isPluginSummaryActive).map(plugin => plugin.id)),
    bootId: store.getAuthSlice().kernelBootId ?? 'fixture-boot',
  })
}

export function withArchiveOverview(store: HelmxExternalStore, fn: (mounted: MountedDomRoot) => Promise<void>, bulkDelete?: FetchJsonRouteHandler) {
  return withFetchJson({
    ...(bulkDelete && { 'POST /api/conversations/bulk-delete': bulkDelete }),
    'POST /api/conversations/query': (call: RecordedFetchCall) => archiveQueryFixture(store, call.json as ConversationTreeQuery),
  }, () => withQueryOverview(store, fn))
}

export const openDropdownTrigger = actPointerDown

const findOpenMenuItem = (itemSelector: string): HTMLElement | undefined =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.matches(itemSelector))

/** Radix 在 pointerdown 之后才挂载菜单项，选中后焦点归还与卸载都经 setTimeout(0) 延后：
 * 等到目标项真实出现再点击，点击后等菜单收起、触发器回到闭合态并让出一次宏任务，
 * 紧接着的再次打开才不会被仍在收尾的关闭流程吞掉。 */
async function clickDropdownMenuItem(itemSelector: string, trigger: HTMLElement): Promise<void> {
  let item: HTMLElement | undefined
  await waitForCondition(() => { item = findOpenMenuItem(itemSelector); return item !== undefined })
  await actClick(item!)
  await flushMicrotasks()
  await waitForCondition(() => findOpenMenuItem(itemSelector) === undefined && trigger.getAttribute('aria-expanded') === 'false')
  await flushMacrotask(20)
}

/** 打开总览「视图与批量」菜单并点击指定项（分组方式 / 批量管理）。 */
export async function clickOverviewViewMenuItem(scope: ParentNode, itemSelector: string): Promise<void> {
  const trigger = mustQuery<HTMLButtonElement>(scope, '.overview-view-menu-btn')
  await openDropdownTrigger(trigger)
  await flushMicrotasks()
  await clickDropdownMenuItem(itemSelector, trigger)
}

/** 总览批量模式统一经视图菜单进出；已处于目标状态时不重复操作。 */
export async function setOverviewBatchMode(scope: ParentNode, on: boolean): Promise<void> {
  if ((scope.querySelector('.overview-batch-bar') !== null) === on) return
  await clickOverviewViewMenuItem(scope, '[data-overview-action="batch"]')
}

/** 打开总览高级筛选浮层（项目 / 角色 / 节点 / 来源），返回浮层根节点。 */
export async function openOverviewFilters(scope: ParentNode): Promise<HTMLElement> {
  await actClick(mustQuery<HTMLButtonElement>(scope, '.overview-filter-trigger'))
  await flushMicrotasks()
  return mustQuery<HTMLElement>(document.body, '.overview-filter-popover')
}

export const dropdownMenuItems = (): HTMLElement[] =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].filter((el) => el.closest('.helmx-dropdown-content') !== null)

export const overviewSettle = flushMicrotasks

export const overviewPreview = () => document.querySelector<HTMLElement>('[role="dialog"].conversation-preview')

export async function closeOverviewPreview() {
  await actClick(overviewPreview()?.querySelector('button[aria-label="Close"], button[aria-label="关闭"]'))
  await waitForCondition(() => !overviewPreview())
  // Radix restores focus in a deferred callback before the next overlay can open.
  await flushMacrotask()
}

export const cardById = (container: HTMLElement, id: number): HTMLElement | undefined =>
  [...container.querySelectorAll<HTMLElement>('.overview-card')].find((card) => card.textContent?.includes(`#${id}`))

export function installConversationMutationStub() {
  const patches: Array<{ id: number; tags?: string[] }> = [], deletes: number[] = [], bulkDeletes: number[][] = []
  const { restore } = stubFetchJson([
    { match: /^\/api\/conversations\/(\d+)$/, method: 'PATCH', respond: (call: RecordedFetchCall) => { const id = Number(/^\/api\/conversations\/(\d+)$/.exec(call.pathname)![1]); const tags = (call.json as { tags?: string[] } | undefined)?.tags; patches.push({ id, tags }); return { id, tags: tags ?? [] } } },
    { match: /^\/api\/conversations\/(\d+)$/, method: 'DELETE', respond: (call: RecordedFetchCall) => { deletes.push(Number(/^\/api\/conversations\/(\d+)$/.exec(call.pathname)![1])); return { ok: true } } },
    { match: '/api/conversations/bulk-delete', method: 'POST', respond: (call: RecordedFetchCall) => { const ids = (call.json as { ids?: number[] } | undefined)?.ids ?? []; bulkDeletes.push(ids); return { deleted: ids, failures: [] } } },
  ], { fallback: () => ({}) })
  return { patches, deletes, bulkDeletes, restore }
}
