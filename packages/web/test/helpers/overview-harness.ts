import * as React from 'react'
import { act } from 'react'
import type { ConversationSummary } from '@helmx/protocol'
import { resetOverviewSearchDebounceMs } from '../../src/overview/overview-timing.js'
import { flushMicrotasks, mountDomRoot, resetHappyDom, withMountedRoot, type MountedDomRoot } from './dom-harness.js'
import { stubFetchJson, type RecordedFetchCall } from './fetch-stub.js'
import { makeConversation } from './fixtures.js'
import { makeTestStore, type TestStoreOverrides } from './store.js'
import type { HelmxExternalStore } from '../../src/lib/helmx-store.js'

const e = React.createElement
export const BASE_PROFILES = [{ id: 'assistant', name: '个人助理' }, { id: 'coder', name: '编码专员' }]
const createdStores: HelmxExternalStore[] = []

export function disposeOverviewTestEnv(): void {
  while (createdStores.length > 0) createdStores.pop()!.dispose()
  resetOverviewSearchDebounceMs()
  resetHappyDom()
}

export const conv = (partial: Partial<ConversationSummary> & { id: number }): ConversationSummary =>
  makeConversation(partial.id, { title: `会话 ${partial.id}`, cwd: '/tmp', model: 'zhipu/glm-4.6', thinkingLevel: '', completionSeq: 1, createdAt: partial.id * 1000, updatedAt: partial.id * 1000, ...partial })

export function overviewStore(overrides: TestStoreOverrides = {}): HelmxExternalStore {
  const store = makeTestStore({ profiles: BASE_PROFILES, ...overrides })
  createdStores.push(store)
  return store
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

export async function mountOverview(store: HelmxExternalStore, isSplit?: boolean): Promise<MountedDomRoot> {
  return mountDomRoot(await overviewElement(store, isSplit))
}

export async function withOverview<T>(store: HelmxExternalStore, fn: (mounted: MountedDomRoot) => Promise<T> | T, isSplit?: boolean): Promise<T> {
  return withMountedRoot(await overviewElement(store, isSplit), fn)
}

export async function openDropdownTrigger(trigger: HTMLElement): Promise<void> {
  await act(async () => { trigger.dispatchEvent(new PointerEvent('pointerdown', { button: 0, bubbles: true, cancelable: true })) })
}

export const dropdownMenuItems = (): HTMLElement[] =>
  [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].filter((el) => el.closest('.helmx-dropdown-content') !== null)

export const overviewSettle = flushMicrotasks

export const cardById = (container: HTMLElement, id: number): HTMLElement | undefined =>
  [...container.querySelectorAll<HTMLElement>('.overview-card')].find((card) => card.textContent?.includes(`#${id}`))

export function installConversationMutationStub(): {
  patches: Array<{ id: number; tags?: string[] }>
  deletes: number[]
  bulkDeletes: number[][]
  restore: () => void
} {
  const patches: Array<{ id: number; tags?: string[] }> = [], deletes: number[] = [], bulkDeletes: number[][] = []
  const { restore } = stubFetchJson([
    { match: /^\/api\/conversations\/(\d+)$/, method: 'PATCH', respond: (call: RecordedFetchCall) => { const id = Number(/^\/api\/conversations\/(\d+)$/.exec(call.pathname)![1]); const tags = (call.json as { tags?: string[] } | undefined)?.tags; patches.push({ id, tags }); return { id, tags: tags ?? [] } } },
    { match: /^\/api\/conversations\/(\d+)$/, method: 'DELETE', respond: (call: RecordedFetchCall) => { deletes.push(Number(/^\/api\/conversations\/(\d+)$/.exec(call.pathname)![1])); return { ok: true } } },
    { match: '/api/conversations/bulk-delete', method: 'POST', respond: (call: RecordedFetchCall) => { const ids = (call.json as { ids?: number[] } | undefined)?.ids ?? []; bulkDeletes.push(ids); return { deleted: ids, failures: [] } } },
  ], { fallback: () => ({}) })
  return { patches, deletes, bulkDeletes, restore }
}
