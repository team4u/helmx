/**
 * Sidebar "conversation background in-flight" model and rendering tests (single-light semantics),
 * trailing status slot, mount doc hydration, compacting live update, split double-open, locale, and ActivityRail.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act } from 'react'
import { renderToString } from 'react-dom/server'
import type { ConversationSummary, PluginUiContribution, WorkbenchPanelSpec } from '@helmx/protocol'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { groupUiContributions } from '../src/lib/types.js'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { conversationStatusTooltip, type ConversationBackgroundIndex } from '../src/shell/conversation-status-model.js'
import {
  backgroundAwareStatusTooltip,
  collectBackgroundBadgeDocs,
  resolveConversationStatusLight,
  resolveConversationSubtreeBackground,
  resolveStandingStatusIndicator,
  summarizeConversationBackgroundActivity,
} from '../src/shell/background-activity-model.js'
import { actClick, mustQuery } from './helpers/dom-harness.js'
import { withFetchJson } from './helpers/fetch-stub.js'
import { makeConversation, makePlugin } from './helpers/fixtures.js'
import { withStoreRoot } from './helpers/host-store.js'
import { setSidebarBatchMode } from './helpers/overview-harness.js'
import { HelmxExternalStoreContext, makeTestStore, type TestStoreOverrides } from './helpers/store.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'

const e = React.createElement
const enT = createWebTranslator('en')
Object.assign(globalThis, { React, IS_REACT_ACT_ENVIRONMENT: true })

const { Sidebar } = await import('../src/shell/Sidebar.js')

const BASE_PROFILES = [{ id: 'assistant', name: '个人助理' }, { id: 'coder', name: '编码专员' }]
const WORKFLOW_PANEL_SPEC: WorkbenchPanelSpec = { id: 'tasks', label: '工作流与子代理', badge: { doc: 'run-badges', byConversationField: 'byConversation' } }

const conv = (partial: Partial<ConversationSummary> & { id: number }): ConversationSummary =>
  makeConversation(partial.id, {
    title: `会话 ${partial.id}`, profileId: 'assistant', cwd: '/tmp', model: 'zhipu/glm-4.6',
    thinkingLevel: '', completionSeq: 1, createdAt: partial.id * 1000, updatedAt: partial.id * 1000, ...partial,
  })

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
const sidebarConvHtml = (html: string): string => { const idx = html.indexOf('class="sidebar-context"'); return idx === -1 ? html : html.slice(idx) }
const countLights = (html: string): number => (sidebarConvHtml(html).match(/class="status-dot(?: status-dot-(?:working|blocked|done|error|background))?"/g) ?? []).length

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
  const accentIdx = summarize({
    conversations: convs.slice(0, 2),
    pluginDocs: { 'builtin:workflow/run-badges': badgesDoc({ '1': { count: 2, tone: 'accent', footerText: '2 Running' }, '2': { count: 1, tone: 'accent' } }) },
  })
  assert.deepEqual(accentIdx.get(1), { active: true, summary: '2 Running' })
  assert.deepEqual(accentIdx.get(2), { active: true, summary: '' })

  // Bilingual footerText
  const bilingualDocs = { 'builtin:workflow/run-badges': badgesDoc({ '1': { count: 2, tone: 'accent', footerText: { en: '2 working', 'zh-CN': '2 项执行中' } } }) }
  assert.deepEqual(summarize({ conversations: convs.slice(0, 1), pluginDocs: bilingualDocs, locale: 'en' }).get(1), { active: true, summary: '2 working' })
  assert.deepEqual(summarize({ conversations: convs.slice(0, 1), pluginDocs: bilingualDocs, locale: 'zh-CN' }).get(1), { active: true, summary: '2 项执行中' })

  // Neutral/warn never in flight; accent with count=0 is in flight; global badge & missing/out-of-scope docs zero out
  assert.equal(summarize({ conversations: convs, pluginDocs: { 'builtin:workflow/run-badges': badgesDoc({ '1': { count: 7, tone: 'neutral', footerText: '7 条历史' }, '2': { count: 3, tone: 'warn', footerText: '1 失败' } }) } }).size, 0)
  assert.deepEqual(summarize({ conversations: [conv({ id: 1 })], pluginDocs: { 'builtin:workflow/run-badges': badgesDoc({ '1': { count: 0, tone: 'accent' } }) } }).get(1), { active: true, summary: '' })

  const globalContrib = [panelContrib('builtin:workflow', { badge: { doc: 'global-count', countField: 'total', toneField: 'tone' } })]
  assert.equal(summarize({ contributions: globalContrib, conversations: [conv({ id: 1 })], pluginDocs: { 'builtin:workflow/global-count': { total: 5, tone: 'accent' } } }).size, 0)
  assert.deepEqual(collectBackgroundBadgeDocs(groupUiContributions(globalContrib).workbenchPanels, [conv({ id: 1 })]), [])

  assert.equal(summarize({ contributions: [], conversations: [conv({ id: 1 })] }).size, 0)
  assert.equal(summarize({ conversations: [conv({ id: 1 })], pluginDocs: {} }).size, 0)
  assert.equal(summarize({ conversations: [conv({ id: 1 })], pluginDocs: { 'builtin:workflow/run-badges': badgesDoc({ '9': { count: 1, tone: 'accent' } }) } }).size, 0)

  const scopedContrib = [panelContrib('builtin:workflow', { scope: { profileIds: ['superagent'] } })]
  assert.equal(summarize({ contributions: scopedContrib, conversations: [conv({ id: 1 })], pluginDocs: { 'builtin:workflow/run-badges': badgesDoc({ '1': { count: 1, tone: 'accent' } }) } }).size, 0)
  assert.deepEqual(collectBackgroundBadgeDocs(groupUiContributions(scopedContrib).workbenchPanels, [conv({ id: 1 })]), [])
  assert.deepEqual(collectBackgroundBadgeDocs(groupUiContributions([panelContrib()]).workbenchPanels, [conv({ id: 1 })]), [{ pluginId: 'builtin:workflow', doc: 'run-badges' }])

  // Multi-panel dedup
  assert.deepEqual(
    summarize({
      contributions: [panelContrib(), panelContrib('builtin:other', { id: 'jobs' })],
      conversations: [conv({ id: 1 })],
      pluginDocs: {
        'builtin:workflow/run-badges': badgesDoc({ '1': { count: 2, tone: 'accent', footerText: '2 Running' } }),
        'builtin:other/run-badges': badgesDoc({ '1': { count: 3, tone: 'accent', footerText: '2 Running' } }),
      },
    }).get(1),
    { active: true, summary: '2 Running' },
  )

  // contextUsage.compacting=true merges & dedupes with badges
  const compactIdx = summarize({
    contributions: [],
    conversations: [
      conv({ id: 1, contextUsage: { tokens: 1200, compacting: true } }),
      conv({ id: 2, status: 'done', contextUsage: { tokens: null, compacting: true } }),
      conv({ id: 3, contextUsage: { tokens: 800, compacting: false } }),
      conv({ id: 4, status: 'done' }),
    ],
  })
  assert.deepEqual(compactIdx.get(1), { active: true, summary: 'Compacting context' })
  assert.deepEqual(compactIdx.get(2), { active: true, summary: 'Compacting context' })
  assert.ok(compactIdx.get(3) === undefined && compactIdx.get(4) === undefined)

  const combined = summarize({
    conversations: [conv({ id: 1, contextUsage: { tokens: 1200, compacting: true } }), conv({ id: 2, contextUsage: { tokens: 1200, compacting: true } })],
    pluginDocs: { 'builtin:workflow/run-badges': badgesDoc({ '1': { count: 2, tone: 'accent', footerText: '2 Running' }, '2': { count: 1, tone: 'accent', footerText: 'Compacting context' } }) },
  })
  assert.deepEqual(combined.get(1), { active: true, summary: '2 Running · Compacting context' })
  assert.deepEqual(combined.get(2), { active: true, summary: 'Compacting context' })
})

test('standing priority, tooltips, resolveConversationStatusLight, and subtree background aggregation', () => {
  assert.equal(resolveStandingStatusIndicator([conv({ id: 1, status: 'working', updatedAt: 9000 }), conv({ id: 2, status: 'blocked' }), conv({ id: 3, status: 'error' }), conv({ id: 4, status: 'done' })], new Map())?.representative.id, 3)
  assert.equal(resolveStandingStatusIndicator([conv({ id: 1, status: 'done', updatedAt: 9000 }), conv({ id: 2, status: 'working' })], new Map())?.representative.id, 2)
  assert.equal(resolveStandingStatusIndicator([conv({ id: 1, status: 'working', updatedAt: 9000 }), conv({ id: 2, status: 'working' })], new Map())?.representative.id, 1)
  const doneInd = resolveStandingStatusIndicator([conv({ id: 1, updatedAt: 9000 }), conv({ id: 2, status: 'done' })], new Map())
  assert.ok(doneInd?.representative.id === 2 && doneInd.representative.status === 'done')
  assert.equal(resolveStandingStatusIndicator([conv({ id: 1, updatedAt: 9000 }), conv({ id: 2 })], new Map())?.representative.id, 1)
  assert.equal(resolveStandingStatusIndicator([], new Map()), null)

  const nonPrimaryBg = resolveStandingStatusIndicator(
    [conv({ id: 1, updatedAt: 9000 }), conv({ id: 2 }), conv({ id: 3 })],
    new Map([[2, { active: true, summary: '1 Running' }], [3, { active: true, summary: '1 Running' }]]),
  )
  assert.ok(nonPrimaryBg?.representative.id === 1 && nonPrimaryBg.backgroundActive && nonPrimaryBg.backgroundSummary === '1 Running')

  // Tooltips
  const tooltipCases: Array<[Parameters<typeof backgroundAwareStatusTooltip>[0], string]> = [
    [{ status: 'idle', backgroundActive: false, t: enT }, conversationStatusTooltip('idle', undefined, undefined, enT)],
    [{ status: 'idle', backgroundActive: true, backgroundSummary: '2 Running', t: enT }, 'Idle · background task: 2 Running'],
    [{ status: 'done', backgroundActive: true, backgroundSummary: '', t: enT }, 'Completed · background task running'],
    [{ status: 'working', doing: '正在思考方案', backgroundActive: true, backgroundSummary: '2 Running', t: enT }, 'Running: 正在思考方案'],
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

  for (const [status, dotClass] of [['working', 'status-dot-working'], ['blocked', 'status-dot-blocked'], ['error', 'status-dot-error']] as const) {
    const html = renderSidebar(sidebarStore({
      ...bgTarget,
      conversations: [conv({ id: 1, title: '主会话', status, doing: status === 'working' ? '正在思考方案' : undefined, lastError: status === 'error' ? 'model_error: boom' : undefined, createdAt: 9000, updatedAt: 9000 }), other],
      uiContributions: [panelContrib()],
      pluginDocs: { 'builtin:workflow/run-badges': badgesDoc({ '1': { count: 3, tone: 'accent', footerText: '3 Running' } }) },
    }))
    assert.ok(html.includes(`class="status-dot ${dotClass}"`) && !html.includes('status-dot-background') && !html.includes('background task') && countLights(html) === 1)
  }

  const idleBg = renderSidebar(sidebarStore({
    ...bgTarget, conversations: [conv({ id: 1, title: '主会话', createdAt: 9000, updatedAt: 9000 }), other],
    uiContributions: [panelContrib()], pluginDocs: { 'builtin:workflow/run-badges': badgesDoc({ '1': { count: 2, tone: 'accent', footerText: '2 Running' } }) },
  }))
  assert.ok(idleBg.includes('class="status-dot status-dot-background"') && idleBg.includes('title="Idle · background task: 2 Running"') && !idleBg.includes('status-dot-working') && countLights(idleBg) === 1)

  const doneBg = renderSidebar(sidebarStore({
    ...bgTarget, conversations: [conv({ id: 1, title: '主会话', status: 'done', createdAt: 9000, updatedAt: 9000 }), other],
    uiContributions: [panelContrib()], pluginDocs: { 'builtin:workflow/run-badges': badgesDoc({ '1': { count: 1, tone: 'accent', footerText: '1 Running' } }) },
  }))
  assert.ok(doneBg.includes('class="status-dot status-dot-background"') && !sidebarConvHtml(doneBg).includes('class="status-dot status-dot-done"') && doneBg.includes('title="Completed · background task: 1 Running"') && countLights(doneBg) === 1)

  const neutralHtml = renderSidebar(sidebarStore({
    ...bgTarget, conversations: [conv({ id: 1, title: '主会话', status: 'done', unread: true, createdAt: 9000, updatedAt: 9000 }), conv({ id: 2, title: '闲置话题' }), other],
    uiContributions: [panelContrib()], pluginDocs: { 'builtin:workflow/run-badges': badgesDoc({ '1': { count: 5, tone: 'neutral', footerText: '5 条历史' } }) },
  }))
  assert.ok(neutralHtml.includes('class="status-dot status-dot-done"') && !neutralHtml.includes('status-dot-background') && countLights(neutralHtml) === 1)
  assert.ok(!renderSidebar(sidebarStore({ ...bgTarget, conversations: [conv({ id: 1, createdAt: 9000, updatedAt: 9000 }), other], uiContributions: [], pluginDocs: {} })).includes('status-dot-background'))

  // Working set multi-row & root trees
  const multiRows = renderSidebar(sidebarStore({
    ...bgTarget,
    conversations: [
      conv({ id: 1, title: '主会话', status: 'done', unread: true, createdAt: 9000, updatedAt: 9000 }),
      conv({ id: 2, title: '后台话题' }),
      conv({ id: 3, title: '失败话题', status: 'error', lastError: 'model_error: boom' }),
      other,
    ],
    uiContributions: [panelContrib()],
    pluginDocs: { 'builtin:workflow/run-badges': badgesDoc({ '2': { count: 1, tone: 'accent', footerText: '1 Running' } }) },
  }))
  assert.ok(multiRows.includes('title="Idle · background task: 1 Running"') && multiRows.includes('status-dot-error') && multiRows.includes('status-dot-done') && countLights(multiRows) === 3 && (multiRows.match(/status-dot-background/g) ?? []).length === 1)

  const rootTrees = renderSidebar(sidebarStore({
    ...bgTarget,
    conversations: [
      conv({ id: 1, title: '出错话题', status: 'error', lastError: 'model_error: boom', createdAt: 9000, updatedAt: 9000 }),
      conv({ id: 2, title: '后台话题', createdAt: 8000, updatedAt: 8000 }),
      conv({ id: 3, title: '阻塞话题', status: 'blocked', createdAt: 7000, updatedAt: 7000 }),
      other,
    ],
    uiContributions: [panelContrib()],
    pluginDocs: { 'builtin:workflow/run-badges': badgesDoc({ '2': { count: 4, tone: 'accent', footerText: '4 Running' }, '3': { count: 2, tone: 'accent', footerText: '2 Running' } }) },
  }))
  assert.ok(rootTrees.includes('title="Error: model_error: boom"') && rootTrees.includes('status-dot-blocked') && rootTrees.includes('title="Idle · background task: 4 Running"') && (rootTrees.match(/status-dot-background/g) ?? []).length === 1 && countLights(rootTrees) === 3)

  // contextUsage.compacting=true SSR matrix
  const compactIdle = renderSidebar(sidebarStore({ ...bgTarget, conversations: [conv({ id: 1, contextUsage: { tokens: 2000, compacting: true }, createdAt: 9000, updatedAt: 9000 }), other] }))
  assert.ok(compactIdle.includes('status-dot-background') && compactIdle.includes('title="Idle · background task: Compacting context"') && countLights(compactIdle) === 1)
  const compactDone = renderSidebar(sidebarStore({ ...bgTarget, conversations: [conv({ id: 1, status: 'done', contextUsage: { tokens: 2000, compacting: true }, createdAt: 9000, updatedAt: 9000 }), other] }))
  assert.ok(compactDone.includes('status-dot-background') && !sidebarConvHtml(compactDone).includes('status-dot-done') && compactDone.includes('title="Completed · background task: Compacting context"') && countLights(compactDone) === 1)
  const compactWork = renderSidebar(sidebarStore({ ...bgTarget, conversations: [conv({ id: 1, status: 'working', doing: '生成回答', contextUsage: { tokens: 2000, compacting: true }, createdAt: 9000, updatedAt: 9000 }), other] }))
  assert.ok(compactWork.includes('status-dot-working') && !compactWork.includes('status-dot-background') && !compactWork.includes('Compacting context') && countLights(compactWork) === 1)
  const compactCombo = renderSidebar(sidebarStore({
    ...bgTarget, conversations: [conv({ id: 1, contextUsage: { tokens: 2000, compacting: true }, createdAt: 9000, updatedAt: 9000 }), other],
    uiContributions: [panelContrib()], pluginDocs: { 'builtin:workflow/run-badges': badgesDoc({ '1': { count: 2, tone: 'accent', footerText: '2 Running' } }) },
  }))
  assert.ok(compactCombo.includes('status-dot-background') && compactCombo.includes('title="Idle · background task: 2 Running · Compacting context"') && countLights(compactCombo) === 1)
})

test('trailing status slot, descendant/batch DOM interaction, on-demand badge doc fetch, and live compacting update', async () => {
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

  await withStoreRoot(store, e(Sidebar), async ({ container }) => {
    await actClick(mustQuery<HTMLButtonElement>(container, '.sidebar-overview-desc-toggle'))
    assert.ok(indicatorAfterLabel(mustQuery(container, '.sidebar-overview-descendant'), '.status-dot-working'))

    await setSidebarBatchMode(true)
    const batchRow = [...container.querySelectorAll('.sidebar-overview-item')].find((el) => el.textContent?.includes('当前在跑'))!
    assert.ok(batchRow.querySelector('.nav-item-row-actions') === null && batchRow.querySelector('.sidebar-overview-head-meta .sidebar-status-slot .status-dot-working') !== null)
  })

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

  const viewSplit = renderSidebar(sidebarStore({
    uiContributions: viewContribs,
    primaryTarget: { kind: 'screen', pluginId: 'builtin:herdr', screenId: 'overview' },
    rightTarget: { kind: 'screen', pluginId: 'builtin:workflow', screenId: 'runs' },
    focusedPanel: 'split',
  }))
  assertRowState(findNavRow(viewSplit, 'Herdr 终端'), { active: false, focused: false, split: true, ariaCurrent: null, tag: 'Main', tagTitle: 'Open in main view' })
  assertRowState(findNavRow(viewSplit, '工作流总览'), { active: true, focused: true, split: false, ariaCurrent: 'page', tag: 'Split', tagTitle: 'Open in split view' })

  const viewSame = renderSidebar(sidebarStore({
    uiContributions: viewContribs,
    primaryTarget: { kind: 'screen', pluginId: 'builtin:herdr', screenId: 'overview', params: { pane: 'left' } },
    rightTarget: { kind: 'screen', pluginId: 'builtin:herdr', screenId: 'overview', params: { pane: 'right' } },
  }))
  assertRowState(findNavRow(viewSame, 'Herdr 终端'), { active: true, focused: true, split: false, ariaCurrent: 'page', tag: 'Main·Split', tagTitle: 'Open in both main and split views' })

  const singleSettings = renderSidebar(sidebarStore({ primaryTarget: { kind: 'profiles' }, rightTarget: null }))
  const singleProf = findNavRow(singleSettings, 'Profile')
  assert.ok(singleProf.classList.contains('settings-nav-item') && singleProf.querySelector('.nav-item-meta .sidebar-split-btn') !== null)
  assertRowState(singleProf, { active: true, focused: false, split: false, ariaCurrent: 'page' })

  const splitSettings = renderSidebar(sidebarStore({ primaryTarget: { kind: 'profiles' }, rightTarget: { kind: 'models' }, focusedPanel: 'split' }))
  assertRowState(findNavRow(splitSettings, 'Profile'), { active: false, focused: false, split: true, ariaCurrent: null, tag: 'Main', tagTitle: 'Open in main view' })
  assertRowState(findNavRow(splitSettings, 'Models & credentials'), { active: true, focused: true, split: false, ariaCurrent: 'page', tag: 'Split', tagTitle: 'Open in split view' })
  const skillsRow = findNavRow(splitSettings, 'Skills')
  assert.ok(skillsRow.querySelector('.nav-item-meta .nav-pane-tag') === null && skillsRow.querySelector('.nav-item-meta .sidebar-split-btn') !== null)

  const sameSettings = renderSidebar(sidebarStore({ primaryTarget: { kind: 'profiles' }, rightTarget: { kind: 'profiles', profileId: 'coder' }, focusedPanel: 'primary' }))
  assertRowState(findNavRow(sameSettings, 'Profile'), { active: true, focused: true, split: false, ariaCurrent: 'page', tag: 'Main·Split', tagTitle: 'Open in both main and split views' })

  // zh-CN static render & live setLocale switch
  const zhHtml = renderSidebar(sidebarStore({
    locale: 'zh-CN',
    conversations: [conv({ id: 1, title: '活跃会话' }), conv({ id: 77, title: '已归档历史', tags: [ARCHIVED_TAG] })],
  }))
  assert.ok(!zhHtml.includes('sidebar-overview-open-btn') && zhHtml.includes('已归档会话 (1)') && zhHtml.includes('aria-label="管理会话列表"') && zhHtml.includes('筛选会话') && !zhHtml.includes('已归档历史') && !zhHtml.includes('By status') && !zhHtml.includes('sidebar-group-by-btn'))

  const localeStore = sidebarStore({ locale: 'en', conversations: [conv({ id: 1, title: 'Project' })] })
  try {
    await withStoreRoot(localeStore, e(Sidebar), async ({ host }) => {
      assert.equal(mustQuery(host, '.sidebar-overview-group .sidebar-manage-btn').getAttribute('aria-label'), 'Manage conversation list')
      await act(async () => { localeStore.setLocale('zh-CN') })
      assert.ok(localeStore.getPrefsSlice().locale === 'zh-CN' && mustQuery(host, '.sidebar-overview-group .sidebar-manage-btn').getAttribute('aria-label') === '管理会话列表')
      await act(async () => { localeStore.setLocale('en') })
      assert.ok(localeStore.getPrefsSlice().locale === 'en' && mustQuery(host, '.sidebar-overview-group .sidebar-manage-btn').getAttribute('aria-label') === 'Manage conversation list')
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
