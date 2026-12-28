/**
 * Sidebar "conversation background in-flight" model and rendering tests (single-light semantics),
 * trailing status slot, mount doc hydration, compacting live update, split double-open, locale, and ActivityRail.
 */
import './helpers/register-happy-dom.js'
import { shellConversation as conv, zhShellProfiles } from './helpers/shell-catalog.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { renderToString } from 'react-dom/server'
import { collectBackgroundBadgeConversationIds, collectBackgroundBadgeDocs, collectBackgroundBadgePanels, createPluginBackgroundActivityProjection, type ConversationSummary, type PluginUiContribution, type WorkbenchPanelSpec } from '@helmx/protocol'
import { buildWorkbenchTabs } from '../src/conversation/workbench-model.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { groupUiContributions } from '../src/lib/types.js'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { conversationStatusTooltip, type ConversationBackgroundIndex } from '../src/shell/conversation-status-model.js'
import {
  backgroundAwareStatusTooltip,
  resolveConversationStatusLight,
  resolveConversationSubtreeBackground,
  resolveStandingStatusIndicator,
  summarizeConversationBackgroundActivity,
} from '../src/shell/background-activity-model.js'
import { mustQuery } from './helpers/dom-harness.js'
import { withFetchJson } from './helpers/fetch-stub.js'
import { makePlugin } from './helpers/fixtures.js'
import { withStoreRoot } from './helpers/host-store.js'
import { HelmxExternalStoreContext, makeTestStore, type TestStoreOverrides } from './helpers/store.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'

const e = React.createElement
const enT = createWebTranslator('en')
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { Sidebar } = await import('../src/shell/Sidebar.js')

const BASE_PROFILES = zhShellProfiles()
const WORKFLOW_PANEL_SPEC: WorkbenchPanelSpec = { id: 'tasks', label: '工作流与子代理', badge: { doc: 'run-badges', byConversationField: 'byConversation' } }

const panelContrib = (pluginId = 'builtin:workflow', spec: Partial<WorkbenchPanelSpec> = {}): PluginUiContribution => ({
  pluginId, surface: 'workbench.panel', spec: { ...WORKFLOW_PANEL_SPEC, ...spec },
})

const badgesDoc = (entries: Record<string, { count: number; tone?: string; footerText?: string | { en: string; 'zh-CN': string } }>) => ({ byConversation: entries })

const summarize = (input: { contributions?: PluginUiContribution[]; conversations: ConversationSummary[]; pluginDocs?: Record<string, unknown>; locale?: 'en' | 'zh-CN' }) =>
  summarizeConversationBackgroundActivity({
    panels: groupUiContributions(input.contributions ?? [panelContrib()]).workbenchPanels,
    conversations: input.conversations,
    pluginDocs: input.pluginDocs ?? {},
    ...(input.locale !== undefined ? { locale: input.locale } : {}),
    t: enT,
  })

const sidebarStore = (overrides: TestStoreOverrides = {}): HelmxExternalStore => makeTestStore({ profiles: BASE_PROFILES, ...overrides })
const renderSidebar = (store: HelmxExternalStore): string => renderToString(e(HelmxExternalStoreContext.Provider, { value: store }, e(Sidebar)))
const sidebarConvHtml = (html: string): string => {
  const host = document.createElement('div')
  host.innerHTML = html
  return mustQuery(host, '.sidebar-context .sidebar-scroll').innerHTML
}
const countLights = (html: string): number => (html.match(/class="status-dot(?: status-dot-(?:working|blocked|done|error|background))?"/g) ?? []).length

function findNavRow(html: string, label: string): Element {
  const host = document.createElement('div')
  host.innerHTML = html
  const match = [...host.querySelectorAll('.nav-item')].find((row) => row.querySelector('.nav-item-label')?.textContent === label)
  assert.ok(match, `sidebar row titled "${label}" not found`)
  return match
}

function indicatorAfterLabel(row: Element, expectedSelector: string): boolean {
  const [main, meta, label] = [row.querySelector('.nav-item-main'), row.querySelector('.nav-item-meta'), row.querySelector('.nav-item-label')]
  const slot = meta?.querySelector('.sidebar-status-slot')
  if (!main || !meta || !label || !slot) return false
  return main.querySelector('.sidebar-status-slot, .nav-status-slot, .status-dot') === null && slot.querySelector(expectedSelector) !== null
}

test('summarizeConversationBackgroundActivity: accent/neutral/warn, count=0, global badge, scope, multi-panel dedup, and compacting', () => {
  const convs = [conv({ id: 1 }), conv({ id: 2, status: 'done' }), conv({ id: 3 })]
  const single = convs.slice(0, 1)
  const badge = (count: number, footerText?: string, tone = 'accent') => ({ count, tone, ...(footerText && { footerText }) })
  const docs = (entries: Parameters<typeof badgesDoc>[0]) => ({ 'builtin:workflow/run-badges': badgesDoc(entries) })
  const check = (input: Parameters<typeof summarize>[0], expected: Record<number, string>) => {
    const index = summarize(input)
    assert.equal(index.size, Object.keys(expected).length)
    for (const [id, summary] of Object.entries(expected)) assert.deepEqual(index.get(Number(id)), { active: true, summary })
  }
  check({ conversations: convs.slice(0, 2), pluginDocs: docs({ 1: badge(2, '2 Running'), 2: badge(1) }) }, { 1: '2 Running', 2: '' })

  // Bilingual footerText
  const footerText = { en: '2 working', 'zh-CN': '2 项执行中' }
  for (const locale of ['en', 'zh-CN'] as const) {
    check({ conversations: single, pluginDocs: docs({ 1: { ...badge(2), footerText } }), locale }, { 1: footerText[locale] })
  }

  // Neutral/warn never in flight; accent with count=0 is in flight; global badge & missing/out-of-scope docs zero out
  check({ conversations: convs, pluginDocs: docs({ 1: badge(7, '7 条历史', 'neutral'), 2: badge(3, '1 失败', 'warn') }) }, {})
  check({ conversations: single, pluginDocs: docs({ 1: badge(0) }) }, { 1: '' })
  check({ conversations: single, contributions: [] }, {})
  check({ conversations: single, pluginDocs: {} }, {})
  check({ conversations: single, pluginDocs: docs({ 9: badge(1) }) }, {})
  const refs = (panel: PluginUiContribution) => collectBackgroundBadgeDocs(groupUiContributions([panel]).workbenchPanels, single)
  const global = panelContrib('builtin:workflow', { badge: { doc: 'global-count', countField: 'total', toneField: 'tone' } })
  const scoped = panelContrib('builtin:workflow', { scope: { profileIds: ['superagent'] } })
  check({ conversations: single, contributions: [global], pluginDocs: { 'builtin:workflow/global-count': { total: 5, tone: 'accent' } } }, {})
  check({ conversations: single, contributions: [scoped], pluginDocs: docs({ 1: badge(1) }) }, {})
  assert.deepEqual(refs(global), [])
  assert.deepEqual(refs(scoped), [])
  assert.deepEqual(refs(panelContrib()), [{ pluginId: 'builtin:workflow', doc: 'run-badges' }])

  // Multi-panel dedup
  check({
    conversations: single, contributions: [panelContrib(), panelContrib('builtin:other', { id: 'jobs' })],
    pluginDocs: { ...docs({ 1: badge(2, '2 Running') }), 'builtin:other/run-badges': badgesDoc({ 1: badge(3, '2 Running') }) },
  }, { 1: '2 Running' })

  // contextUsage.compacting=true merges & dedupes with badges
  check({
    contributions: [],
    conversations: [
      conv({ id: 1, contextUsage: { tokens: 1200, compacting: true } }),
      conv({ id: 2, status: 'done', contextUsage: { tokens: null, compacting: true } }),
      conv({ id: 3, contextUsage: { tokens: 800, compacting: false } }),
      conv({ id: 4, status: 'done' }),
    ],
  }, { 1: 'Compacting context', 2: 'Compacting context' })

  check({
    conversations: [conv({ id: 1, contextUsage: { tokens: 1200, compacting: true } }), conv({ id: 2, contextUsage: { tokens: 1200, compacting: true } })],
    pluginDocs: docs({ 1: badge(2, '2 Running'), 2: badge(1, 'Compacting context') }),
  }, { 1: '2 Running · Compacting context', 2: 'Compacting context' })
})

test('workbench tabs, Web background and Kernel projection share badge fallback and parsing', () => {
  const pluginId = 'community:runner'
  const badge = { doc: 'run-badges', byConversationField: 'byConversation', countField: 'total', toneField: 'tone' }
  const panel = panelContrib(pluginId, {
    badge,
    scope: { profileIds: ['code'] },
    visibleFor: { doc: 'visibility', byConversationField: 'rooms' },
  })
  const conversations = Array.from({ length: 10 }, (_, index) => conv({ id: index + 1, profileId: index === 8 ? 'other' : 'code' }))
  const pluginDocs = { [`${pluginId}/run-badges`]: {
    total: 3, tone: 'accent', footerText: 'doc-level text', byConversation: {
      1: { count: 0, tone: 'accent', footerText: { en: ' Running ', 'zh-CN': ' 执行中 ' } },
      2: { count: '1', tone: 'warn', footerText: 'fall back the whole entry' },
      3: { count: 0, tone: 'unknown', footerText: 'still a valid entry' },
      4: { count: Number.MAX_SAFE_INTEGER + 1, tone: 'warn' },
      5: [{ count: 1, tone: 'warn' }],
      6: { count: 1, tone: 'accent', footerText: { en: 'Running', fr: 'En cours' } },
      7: { count: -1, tone: 'warn' },
      9: { count: 1, tone: 'accent' },
      10: { count: 1, tone: 'warn' },
    },
  } }
  const groupedUi = groupUiContributions([panel])
  const background = summarize({ contributions: [panel], conversations, pluginDocs, locale: 'zh-CN' })
  const projection = createPluginBackgroundActivityProjection({ panels: collectBackgroundBadgePanels([panel]), pluginDocs })
  const expectedActive = [1, 2, 4, 5, 6, 7, 8]
  assert.deepEqual([...background.keys()], expectedActive)
  assert.deepEqual(conversations.filter((candidate) => projection.has(candidate)).map(({ id }) => id), expectedActive)
  assert.equal(background.get(1)?.summary, '执行中')
  assert.equal(background.get(6)?.summary, '')
  assert.equal(background.get(8)?.summary, '')

  const badges = conversations.map(({ id }) => {
    const tab = buildWorkbenchTabs({ groupedUi, pluginDocs, artifactCount: 0, conversationId: id, locale: 'zh-CN' })[1]!
    return [tab.count, tab.tone, tab.footerText]
  })
  assert.deepEqual(badges, [
    [0, 'accent', '执行中'], [3, 'accent', undefined], [0, 'neutral', 'still a valid entry'],
    [3, 'accent', undefined], [3, 'accent', undefined], [1, 'accent', undefined],
    [3, 'accent', undefined], [3, 'accent', undefined], [1, 'accent', undefined], [1, 'warn', undefined],
  ])

  const globalOnly = panelContrib(pluginId, { badge: { doc: 'run-badges', countField: 'total', toneField: 'tone' } })
  const nonWorkbench: PluginUiContribution = { ...panel, surface: 'sidebar.item' }
  const panels = collectBackgroundBadgePanels([panel, panel, globalOnly, nonWorkbench])
  assert.deepEqual(collectBackgroundBadgeDocs(panels), [{ pluginId, doc: 'run-badges' }])
  assert.deepEqual(collectBackgroundBadgeDocs(panels, [conversations[8]!]), [])
  assert.equal(createPluginBackgroundActivityProjection({ panels: collectBackgroundBadgePanels([globalOnly, nonWorkbench]), pluginDocs }).has(conversations[0]!), false)
  assert.equal(createPluginBackgroundActivityProjection({ panels: [], pluginDocs }).has(conversations[0]!), false)
  assert.equal(createPluginBackgroundActivityProjection({ panels: collectBackgroundBadgePanels([panel]), pluginDocs: {} }).has(conversations[0]!), false)

  assert.deepEqual(collectBackgroundBadgeConversationIds(panels, pluginDocs), new Set([1, 2, 4, 5, 6, 7, 9]))
  const explicit = collectBackgroundBadgePanels([panelContrib(pluginId, {
    badge, scope: { conversationIds: [1, 3, 8, 10, 11, 11] },
  })])
  assert.deepEqual(collectBackgroundBadgeConversationIds(explicit, pluginDocs), new Set([1, 8, 11]))
})

test('standing priority, tooltips, resolveConversationStatusLight, and subtree background aggregation', () => {
  for (const [statuses, id] of [
    [['working', 'blocked', 'error', 'done'], 3], [['done', 'working'], 2], [['working', 'working'], 1],
    [['idle', 'done'], 2], [['idle', 'idle'], 1],
  ] as const) {
    const rows = statuses.map((status, i) => conv({ id: i + 1, status, ...(i === 0 && { updatedAt: 9000 }) }))
    assert.deepEqual(resolveStandingStatusIndicator(rows, new Map())?.representative, rows[id - 1])
  }
  assert.equal(resolveStandingStatusIndicator([], new Map()), null)

  const nonPrimaryBg = resolveStandingStatusIndicator(
    [conv({ id: 1, updatedAt: 9000 }), conv({ id: 2 }), conv({ id: 3 })],
    new Map([[2, { active: true, summary: '1 Running' }], [3, { active: true, summary: '1 Running' }]]),
  )
  assert.ok(nonPrimaryBg?.representative.id === 1 && nonPrimaryBg.backgroundActive && nonPrimaryBg.backgroundSummary === '1 Running')

  // Tooltips
  const tooltipCases: Array<[Parameters<typeof backgroundAwareStatusTooltip>[0], string]> = [
    [{ status: 'idle', backgroundActive: false, t: enT }, conversationStatusTooltip('idle', undefined, enT)],
    [{ status: 'idle', backgroundActive: true, backgroundSummary: '2 Running', t: enT }, 'Idle · background task: 2 Running'],
    [{ status: 'done', backgroundActive: true, backgroundSummary: '', t: enT }, 'Completed · background task running'],
    [{ status: 'working', backgroundActive: true, backgroundSummary: '2 Running', t: enT }, 'Running'],
    [{ status: 'blocked', backgroundActive: true, backgroundSummary: '2 Running', t: enT }, 'Awaiting confirmation'],
    [{ status: 'error', lastError: 'model_error: x', backgroundActive: true, t: enT }, 'Error: model_error: x'],
    [{ status: 'error', lastError: 'model_error: x', backgroundActive: false, t: enT }, 'Error: model_error: x'],
  ]
  for (const [args, expected] of tooltipCases) assert.equal(backgroundAwareStatusTooltip(args), expected)

  // resolveConversationStatusLight & subtree
  assert.equal(resolveConversationStatusLight({ conv: conv({ id: 1, status: 'error', pendingAskCount: 2 }), t: enT }).tone, 'failed')
  assert.equal(resolveConversationStatusLight({ conv: conv({ id: 1, status: 'working', pendingAskCount: 1 }), t: enT }).tone, 'blocked')
  assert.equal(resolveConversationStatusLight({ conv: conv({ id: 1, status: 'working', doing: 'Thinking' }), background: { active: true, summary: '2 Running' }, t: enT }).tone, 'working')
  assert.deepEqual(
    resolveConversationStatusLight({ conv: conv({ id: 1, contextUsage: { tokens: 1000, compacting: true } }), background: { active: true, summary: '2 Running' }, t: enT }),
    { tone: 'background', background: true, tooltip: 'Idle · background task: 2 Running · Compacting context' },
  )
  assert.deepEqual(
    resolveConversationStatusLight({ conv: conv({ id: 1, status: 'done', unread: true }), background: { active: true, summary: '1 Running' }, showDone: false, t: enT }),
    { tone: 'background', background: true, tooltip: 'Completed · background task: 1 Running' },
  )
  assert.equal(resolveConversationStatusLight({ conv: conv({ id: 1, status: 'done', unread: true }), showDone: false, t: enT }).tone, null)

  assert.deepEqual(
    resolveConversationSubtreeBackground(
      1,
      new Map([[2, { active: true, summary: '1 Running · Compacting context' }], [3, { active: true, summary: '1 Running · 1 Subagent' }]]),
      [conv({ id: 1 }), conv({ id: 2, parentConversationId: 1 }), conv({ id: 3, parentConversationId: 2 })],
    ),
    { active: true, summary: '1 Running · Compacting context · 1 Subagent' },
  )
  assert.deepEqual(
    resolveConversationSubtreeBackground(10, new Map([[11, { active: true, summary: 'Loop' }]]), [conv({ id: 10, parentConversationId: 11 }), conv({ id: 11, parentConversationId: 10 })]),
    { active: true, summary: 'Loop' },
  )
})

test('Sidebar SSR single-light semantics: exclusive states, idle/done background hollow ring, compacting, working set, and disabled/neutral silence', () => {
  const other = conv({ id: 50, title: '别处', profileId: 'coder' })
  const bgTarget = { primaryTarget: { kind: 'conversation' as const, conversationId: 50 } }

  const running = (count: number) => ({ count, tone: 'accent', footerText: `${count} Running` })
  const renderRows = (rows: ConversationSummary[], badges?: Parameters<typeof badgesDoc>[0]) => sidebarConvHtml(renderSidebar(sidebarStore({
    ...bgTarget, conversations: [...rows, other],
    uiContributions: badges ? [panelContrib()] : [],
    pluginDocs: badges ? { 'builtin:workflow/run-badges': badgesDoc(badges) } : {},
  })))
  const root = (extra: Partial<ConversationSummary>) => conv({ id: 1, createdAt: 9000, updatedAt: 9000, ...extra })
  const contextUsage = { tokens: 2000, compacting: true }
  for (const [status, dotClass] of [['working', 'status-dot-working'], ['blocked', 'status-dot-blocked'], ['error', 'status-dot-error']] as const) {
    const html = renderRows([root({ title: '主会话', status, doing: status === 'working' ? '正在思考方案' : undefined, lastError: status === 'error' ? 'model_error: boom' : undefined })], { 1: running(3) })
    assert.ok(html.includes(`class="status-dot ${dotClass}"`) && !html.includes('status-dot-background') && !html.includes('background task') && countLights(html) === 1)
  }

  // Idle and completed rows show one hollow light, including when compaction and background jobs overlap.
  for (const [fields, count, tooltip] of [
    [{ title: '主会话' }, 2, 'Idle · background task: 2 Running'],
    [{ title: '主会话', status: 'done' }, 1, 'Completed · background task: 1 Running'],
    [{ contextUsage }, 0, 'Idle · background task: Compacting context'],
    [{ contextUsage, status: 'done' }, 0, 'Completed · background task: Compacting context'],
    [{ contextUsage }, 2, 'Idle · background task: 2 Running · Compacting context'],
  ] as const) {
    const html = renderRows([root(fields)], count ? { 1: running(count) } : undefined)
    assert.ok(html.includes('class="status-dot status-dot-background"') && html.includes(`title="${tooltip}"`), tooltip)
    assert.equal(countLights(html), 1)
    assert.ok(!html.includes('status-dot-working') && !html.includes('status-dot-done'))
  }
  const compactWork = renderRows([root({ status: 'working', doing: '生成回答', contextUsage })])
  assert.ok(compactWork.includes('status-dot-working') && !compactWork.includes('status-dot-background') && !compactWork.includes('Compacting context') && countLights(compactWork) === 1)

  const unread = root({ title: '主会话', status: 'done', unread: true })
  const neutralHtml = renderRows([unread, conv({ id: 2, title: '闲置话题' })], { 1: { count: 5, tone: 'neutral', footerText: '5 条历史' } })
  assert.ok(neutralHtml.includes('class="status-dot status-dot-done"') && !neutralHtml.includes('status-dot-background') && countLights(neutralHtml) === 1)
  assert.ok(!renderRows([root({})]).includes('status-dot-background'))

  // Working set multi-row & root trees
  const multiRows = renderRows([
    unread, conv({ id: 2, title: '后台话题' }), conv({ id: 3, title: '失败话题', status: 'error', lastError: 'model_error: boom' }),
  ], { 2: running(1) })
  assert.ok(multiRows.includes('title="Idle · background task: 1 Running"') && multiRows.includes('status-dot-error') && multiRows.includes('status-dot-done') && countLights(multiRows) === 3 && (multiRows.match(/status-dot-background/g) ?? []).length === 1)

  const rootTrees = renderRows([
    root({ title: '出错话题', status: 'error', lastError: 'model_error: boom' }),
    conv({ id: 2, title: '后台话题', createdAt: 8000, updatedAt: 8000 }),
    conv({ id: 3, title: '阻塞话题', status: 'blocked', createdAt: 7000, updatedAt: 7000 }),
  ], { 2: running(4), 3: running(2) })
  assert.ok(rootTrees.includes('title="Error: model_error: boom"') && rootTrees.includes('status-dot-blocked') && rootTrees.includes('title="Idle · background task: 4 Running"') && (rootTrees.match(/status-dot-background/g) ?? []).length === 1 && countLights(rootTrees) === 3)
})

test('trailing status slot, on-demand badge doc fetch, and live compacting update', async () => {
  const store = sidebarStore({
    conversations: [
      conv({ id: 1, title: '当前在跑', status: 'working', doing: '正在思考方案', createdAt: 9000, updatedAt: 9000 }),
      conv({ id: 10, title: '在跑子会话', parentConversationId: 1, status: 'working', doing: '执行子任务', createdAt: 9100, updatedAt: 9100 }),
      conv({ id: 2, title: 'Completed', status: 'done', unread: true, createdAt: 8000, updatedAt: 8000 }),
      conv({ id: 3, title: '纯空闲', createdAt: 7000, updatedAt: 7000 }),
      conv({ id: 4, title: '后台在跑', createdAt: 6000, updatedAt: 6000 }),
    ],
    primaryTarget: { kind: 'conversation', conversationId: 1 },
    uiContributions: [panelContrib()],
    pluginDocs: { 'builtin:workflow/run-badges': badgesDoc({ '4': { count: 2, tone: 'accent', footerText: '2 Running' } }) },
  })
  const html = renderSidebar(store)
  assert.ok(indicatorAfterLabel(findNavRow(html, '当前在跑'), '.status-dot-working'))
  assert.ok(indicatorAfterLabel(findNavRow(html, 'Completed'), '.status-dot-done'))
  assert.ok(indicatorAfterLabel(findNavRow(html, '后台在跑'), '.status-dot-background'))
  const idleRow = findNavRow(html, '纯空闲')
  assert.ok(idleRow.querySelector('.sidebar-status-slot') === null && idleRow.querySelector('.nav-item-main .nav-status-slot') === null)
  // 空闲且无补充信息的会话单行：更新时间留在标题行，不再有第二行元信息
  assert.ok(idleRow.querySelector('.helmx-working-set-row-meta') === null && idleRow.querySelector('.sidebar-overview-head-meta time') !== null && !idleRow.querySelector('.sidebar-overview-head-meta')?.classList.contains('sidebar-overview-head-meta-actions-only'))
  assert.equal((sidebarConvHtml(html).match(/class="[^"]*\bsidebar-status-slot\b[^"]*"/g) ?? []).length, 3)

  // On-demand ensurePluginDoc on mount
  await withFetchJson({ '/api/plugins/builtin%3Aworkflow/docs/run-badges': { key: 'stub', value: {} } }, async (stub) => {
    const fetchStore = sidebarStore({
      plugins: [makePlugin({ id: 'builtin:workflow', name: 'Workflow', version: '0.0.0' })],
      conversations: [conv({ id: 1, createdAt: 9000, updatedAt: 9000 }), conv({ id: 50, profileId: 'coder' })],
      primaryTarget: { kind: 'conversation', conversationId: 50 },
      uiContributions: [panelContrib()],
    })
    await withStoreRoot(fetchStore, e(Sidebar), () => {
      assert.deepEqual(stub.calls.map((c) => c.pathname), ['/api/plugins/builtin%3Aworkflow/docs/run-badges'])
    })
  })

  // Live compacting false -> true update
  const convIdle = conv({ id: 1, title: '主会话', createdAt: 9000, updatedAt: 9000 })
  const liveStore = sidebarStore({ conversations: [convIdle, conv({ id: 50, profileId: 'coder' })], primaryTarget: { kind: 'conversation', conversationId: 50 }, pluginDocs: {} })
  await withStoreRoot(liveStore, e(Sidebar), async ({ container }) => {
    assert.ok(container.querySelector('.status-dot-background') === null)
    await act(async () => {
      liveStore.updateLive((prev) => ({
        ...prev,
        conversations: [{ ...convIdle, contextUsage: { tokens: 3000, compacting: true } }, ...prev.conversations.filter((c) => c.id !== 1)],
      }))
    })
    const light = mustQuery(container, '.status-dot-background').closest('.helmx-status-light-background')!
    assert.ok(light !== null && light.getAttribute('role') === 'status' && light.getAttribute('title') === 'Idle · background task: Compacting context')
  })
})

test('ViewNavGroup & SettingsNavGroup split double-open, locale wiring, and ActivityRail StatusDot', async () => {
  const viewContribs: PluginUiContribution[] = [
    { pluginId: 'builtin:herdr', surface: 'sidebar.item', spec: { id: 'herdr', label: 'Herdr 终端', icon: 'terminal', target: 'screen:builtin:herdr/overview' } },
    { pluginId: 'builtin:workflow', surface: 'sidebar.item', spec: { id: 'runs', label: '工作流总览', icon: 'activity', target: 'screen:builtin:workflow/runs' } },
  ]
  const assertRowState = (row: Element, expected: { active: boolean; focused: boolean; split: boolean; ariaCurrent: string | null; tag?: string; tagTitle?: string }) => {
    assert.equal(row.classList.contains('nav-item-active'), expected.active)
    assert.equal(row.classList.contains('nav-item-focused'), expected.focused)
    assert.equal(row.classList.contains('nav-item-split'), expected.split)
    assert.equal(row.querySelector('.nav-item-main')?.getAttribute('aria-current'), expected.ariaCurrent)
    if (expected.tag !== undefined) {
      assert.equal(row.querySelector('.nav-pane-tag')?.textContent, expected.tag)
      assert.equal(row.querySelector('.nav-pane-tag')?.getAttribute('title'), expected.tagTitle)
    } else {
      assert.ok(row.querySelector('.nav-pane-tag') === null)
    }
  }

  const mainRow = { active: false, focused: false, split: true, ariaCurrent: null, tag: 'Main', tagTitle: 'Open in main view' }
  const splitRow = { active: true, focused: true, split: false, ariaCurrent: 'page', tag: 'Workbench', tagTitle: 'Open in workbench' }
  const bothRow = { active: true, focused: true, split: false, ariaCurrent: 'page', tag: 'Main·Workbench', tagTitle: 'Open in both main tabs and workbench' }
  const viewSplit = renderSidebar(sidebarStore({
    uiContributions: viewContribs,
    primaryTarget: { kind: 'screen', pluginId: 'builtin:herdr', screenId: 'overview' },
    rightTarget: { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'runs' },
    focusedPanel: 'split',
  }))
  assertRowState(findNavRow(viewSplit, 'Herdr 终端'), mainRow)
  assertRowState(findNavRow(viewSplit, '工作流总览'), splitRow)

  const viewSame = renderSidebar(sidebarStore({
    uiContributions: viewContribs,
    primaryTarget: { kind: 'screen', pluginId: 'builtin:herdr', screenId: 'overview', params: { pane: 'left' } },
    rightTarget: { kind: 'screen', pluginId: 'builtin:herdr', screenId: 'overview', params: { pane: 'right' } },
  }))
  assertRowState(findNavRow(viewSame, 'Herdr 终端'), bothRow)

  const singleSettings = renderSidebar(sidebarStore({ primaryTarget: { kind: 'profiles' }, rightTarget: null }))
  const singleProf = findNavRow(singleSettings, 'Profile')
  assert.ok(singleProf.classList.contains('settings-nav-item') && singleProf.querySelector('.nav-item-meta .sidebar-more-btn') !== null)
  assertRowState(singleProf, { active: true, focused: false, split: false, ariaCurrent: 'page' })

  const splitSettings = renderSidebar(sidebarStore({ primaryTarget: { kind: 'profiles' }, rightTarget: { kind: 'models' }, focusedPanel: 'split' }))
  assertRowState(findNavRow(splitSettings, 'Profile'), mainRow)
  assertRowState(findNavRow(splitSettings, 'Models & credentials'), splitRow)
  const skillsRow = findNavRow(splitSettings, 'Skills')
  assert.ok(skillsRow.querySelector('.nav-item-meta .nav-pane-tag') === null && skillsRow.querySelector('.nav-item-meta .sidebar-more-btn') !== null)

  const sameSettings = renderSidebar(sidebarStore({ primaryTarget: { kind: 'profiles' }, rightTarget: { kind: 'profiles', profileId: 'coder' }, focusedPanel: 'primary' }))
  assertRowState(findNavRow(sameSettings, 'Profile'), bothRow)

  // zh-CN static render & live setLocale switch
  const zhHtml = renderSidebar(sidebarStore({
    locale: 'zh-CN',
    conversations: [conv({ id: 1, title: '活跃会话' }), conv({ id: 77, title: '已归档历史', tags: [ARCHIVED_TAG] })],
  }))
  assert.ok(zhHtml.includes('全部会话') && zhHtml.includes('筛选会话') && !zhHtml.includes('已归档历史'))

  const localeStore = sidebarStore({ locale: 'en', conversations: [conv({ id: 1, title: 'Project' })] })
  try {
    await withStoreRoot(localeStore, e(Sidebar), async ({ host }) => {
      assert.equal(mustQuery(host, '.sidebar-overview-group .sidebar-view-all-btn').textContent, 'All conversations')
      await act(async () => { localeStore.setLocale('zh-CN') })
      assert.ok(localeStore.getPrefsSlice().locale === 'zh-CN' && mustQuery(host, '.sidebar-overview-group .sidebar-view-all-btn').textContent === '全部会话')
      await act(async () => { localeStore.setLocale('en') })
      assert.ok(localeStore.getPrefsSlice().locale === 'en' && mustQuery(host, '.sidebar-overview-group .sidebar-view-all-btn').textContent === 'All conversations')
    })
  } finally {
    localStorage.removeItem('helmx:locale')
  }

  // ActivityRail StatusDot
  const brandOf = (sseConnected: boolean) => renderSidebar(sidebarStore({ sseConnected, locale: 'en' })).match(/<div class="activity-rail-brand"[\s\S]*?<\/div>/)?.[0] ?? ''
  const okBrand = brandOf(true)
  assert.ok(okBrand.includes('class="activity-rail-status-light"') && okBrand.includes('helmx-status-light-sm') && okBrand.includes('role="img"') && okBrand.includes('data-tone="done"') && okBrand.includes('aria-label="Live connection healthy"') && okBrand.includes('title="Live connection healthy"'))
  const lostBrand = brandOf(false)
  assert.ok(lostBrand.includes('role="img"') && lostBrand.includes('data-tone="idle"') && lostBrand.includes('aria-label="Live connection lost, reconnecting"') && lostBrand.includes('title="Live connection lost, reconnecting"'))
})
