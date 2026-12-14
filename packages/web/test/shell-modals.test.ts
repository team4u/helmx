import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import * as React from 'react'
import { act, useRef, useState } from 'react'
import { renderToString } from 'react-dom/server'
import type { ConversationSummary, Profile, SidebarItemSpec, SkillSummary } from '@helmx/protocol'
import { resolveTargetString } from '../src/lib/types.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import {
  ARCHIVED_TAG,
  archiveConversationTags,
  isConversationArchived,
  restoreConversationTags,
} from '../src/conversation/archive-model.js'
import {
  collectEnabledPluginIds,
  conversationStatusLabel,
  conversationStatusTooltip,
  isHumanSelectableProfile,
  isProfileVisible,
  isSkillVisible,
} from '../src/shell/conversation-status-model.js'
import {
  activeConversationIdsOf,
  buildAgentStandings,
  extractSidebarViews,
  getConversationPresence,
  isConversationArchivable,
  isConversationBulkDeletable,
  isConversationBulkSelectable,
  isConversationDeletable,
  partitionSidebarUi,
  resolveSidebarTargetPresence,
} from '../src/shell/sidebar-model.js'
import { buildArchivedOverviewCards } from '../src/overview/overview-model.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { actKey, flushMacrotask, withMountedRoot } from './helpers/dom-harness.js'
import { makeConversation, makeTestStore as makeHostTestStore, waitFor } from './helpers/fixtures.js'
import type { TestStoreOverrides } from './helpers/store.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'

const enT = createWebTranslator('en')
const e = React.createElement
const { Sidebar } = await import('../src/shell/Sidebar.js')

const conv = (partial: Partial<ConversationSummary> & { id: number }): ConversationSummary =>
  makeConversation({
    title: `会话 ${partial.id}`,
    model: 'zhipu/glm-4.6',
    completionSeq: 1,
    createdAt: partial.id * 1000,
    updatedAt: partial.id * 1000,
    ...partial,
  })

const conversations: ConversationSummary[] = [
  conv({ id: 1, title: '个人助理', profileId: 'assistant' }),
  conv({ id: 2, title: 'SuperAgent 中枢', profileId: 'superagent', ownedBy: 'helmx' }),
  conv({ id: 3, title: '巡检看门狗', profileId: 'watchdog', ownedBy: 'helmx' }),
  conv({ id: 10, title: '周末计划', profileId: 'assistant' }),
  conv({ id: 11, title: '代码审查随手记', profileId: 'assistant' }),
  conv({ id: 20, title: 'Worker: 重构内核', profileId: 'coder', parentConversationId: 2, tags: ['worker'], ownedBy: 'helmx',
    status: 'working' }),
  conv({ id: 21, title: 'Worker: 修复测试', profileId: 'coder', parentConversationId: 2, tags: ['worker'], ownedBy: 'helmx',
    status: 'blocked' }),
  conv({ id: 30, title: 'Worker: 旧任务', profileId: 'coder', parentConversationId: 2, tags: ['worker', 'worker-archived'],
    ownedBy: 'helmx' }),
  conv({ id: 40, title: '重构方案讨论', profileId: 'coder' }),
]

const sidebarItems: Array<{ pluginId: string; spec: SidebarItemSpec }> = [
  { pluginId: 'builtin:superagent',
    spec: { id: 'hub', label: 'SuperAgent 中枢', icon: 'network', target: 'conversation:profile:superagent',
      order: 10 } },
  { pluginId: 'builtin:superagent',
    spec: { id: 'watchdog', label: '巡检看门狗', icon: 'shield', target: 'conversation:profile:watchdog', order: 11 } },
  { pluginId: 'builtin:demo',
    spec: { id: 'root', label: '个人助理', icon: 'sparkles', target: 'conversation:1', order: 0 } },
  { pluginId: 'builtin:superagent',
    spec: { id: 'recall', label: '记忆与订阅图谱', icon: 'git-fork', target: 'screen:builtin:superagent/recall-graph',
      order: 12 } },
  { pluginId: 'builtin:triggers',
    spec: { id: 'triggers', label: '触发器', icon: 'zap', target: 'screen:builtin:triggers/overview', order: 40 } },
]

const profiles: Profile[] = [
  { id: 'assistant', name: '个人助理' },
  { id: 'superagent', name: 'SuperAgent 中枢', managedByPlugin: 'builtin:superagent' },
  { id: 'watchdog', name: '巡检看门狗', managedByPlugin: 'builtin:superagent' },
  { id: 'coder', name: '编码专员' },
]

const plugins = [
  { id: 'builtin:mentions', enabled: true },
  { id: 'builtin:superagent', enabled: true },
  { id: 'builtin:triggers', enabled: true },
]

const standingsInput = (overrides?: Partial<Parameters<typeof buildAgentStandings>[0]>) => ({
  profiles,
  conversations,
  plugins,
  sidebarItems,
  locale: 'en' as const,
  ...overrides,
})

test('buildAgentStandings 生成独立的一级 Agent 站位（个人助理 / 中枢 / 看门狗 / 专家）', () => {
  const standings = buildAgentStandings(standingsInput())
  assert.deepEqual(standings.map((s) => s.profileId), ['assistant', 'superagent', 'watchdog', 'coder'])
  assert.deepEqual(standings.map((s) => s.label), ['个人助理', 'SuperAgent 中枢', '巡检看门狗', '编码专员'])
  assert.equal(standings[0]!.order, 0)
  assert.ok(standings.every((s) => s.canCreateConversation))
})

test('buildAgentStandings：人类在 assistant 下新建的对话归集到其站位，#1 置顶其余倒序', () => {
  const assistant = buildAgentStandings(standingsInput()).find((s) => s.profileId === 'assistant')!
  assert.deepEqual(assistant.conversations.map((c) => c.id), [1, 11, 10])
  assert.equal(assistant.primaryConversation?.id, 1)
})

test('buildAgentStandings：中枢/看门狗常驻会话（ownedBy=helmx）挂在各自单例站位下', () => {
  const standings = buildAgentStandings(standingsInput())
  assert.deepEqual(standings.find((s) => s.profileId === 'superagent')!.conversations.map((c) => c.id), [2])
  assert.deepEqual(standings.find((s) => s.profileId === 'watchdog')!.conversations.map((c) => c.id), [3])
})

test('buildAgentStandings：ownedBy=helmx 后台会话不混入普通 Agent 站位', () => {
  const coder = buildAgentStandings(standingsInput()).find((s) => s.profileId === 'coder')!
  assert.deepEqual(coder.conversations.map((c) => c.id), [40])
})

test('buildAgentStandings：screen: 类型 sidebar.item 不混入 Agent 站位', () => {
  const standings = buildAgentStandings(standingsInput())
  assert.equal(standings.some((s) => s.label === '记忆与订阅图谱' || s.label === '触发器'), false)
})

test('buildAgentStandings：插件停用后其 managedByPlugin 站位与 ownedBy=helmx 会话自动隐藏', () => {
  const standings = buildAgentStandings(
    standingsInput({
      plugins: [{ id: 'builtin:mentions', enabled: true }, { id: 'builtin:triggers', enabled: true }],
      sidebarItems: [sidebarItems[2]!],
    }),
  )
  assert.deepEqual(standings.map((s) => s.profileId), ['assistant', 'coder'])
  assert.equal(standings.some((s) => s.conversations.some((c) => c.id === 2 || c.id === 3 ||
    c.tags.includes('worker'))), false)
})

test('buildAgentStandings：Profile 已删的人类历史对话生成孤儿兜底站位，绝不丢失', () => {
  const standings = buildAgentStandings(
    standingsInput({
      conversations: [conv({ id: 1, profileId: 'assistant' }),
        conv({ id: 70, title: '旧专家话题', profileId: 'deleted-expert' })],
      sidebarItems: [sidebarItems[2]!],
    }),
  )
  const orphan = standings.find((s) => s.profileId === 'deleted-expert')!
  assert.ok(orphan.label === 'deleted-expert' && orphan.order === 200 && !orphan.canCreateConversation)
  assert.deepEqual(orphan.conversations.map((c) => c.id), [70])
  assert.equal(orphan.primaryConversation?.id, 70)
})

test('buildAgentStandings：资产未加载时按真实会话的 profileId 展示，不编造默认 Profile', () => {
  const input = { profiles: [], plugins: [], sidebarItems: [], locale: 'en' as const }
  const standings = buildAgentStandings({ ...input, conversations: [conv({ id: 80, profileId: 'loading-profile' })] })
  assert.equal(standings.length, 1)
  assert.ok(standings[0]!.profileId === 'loading-profile' && standings[0]!.label === 'loading-profile')
  assert.ok(!standings[0]!.canCreateConversation && standings[0]!.primaryConversation?.id === 80)
  assert.deepEqual(buildAgentStandings({ ...input, conversations: [] }), [])
})

test('buildAgentStandings：assistant 站位排序由 sidebar.item pinMeta 驱动（order:0）', () => {
  const standings = buildAgentStandings({
    locale: 'en',
    profiles: [],
    conversations: [conv({ id: 1, title: '个人助理', profileId: 'assistant' })],
    plugins: [{ id: 'builtin:demo', enabled: true }],
    sidebarItems: [{ pluginId: 'builtin:demo',
      spec: { id: 'root', label: '个人助理', icon: 'sparkles', target: 'conversation:1', order: 0 } }],
  })
  assert.ok(standings[0]!.label === '个人助理' && standings[0]!.order === 0 && !('icon' in standings[0]!))
})

test('buildAgentStandings：默认 assistant（core:profiles）无 sidebar.item 仍排在 order:0 且支持双语展示', () => {
  const list: Profile[] = [
    { id: 'coder', name: '编码专员' },
    { id: 'assistant', name: 'Personal Assistant', managedByPlugin: 'core:profiles' },
  ]
  const base = { profiles: list, conversations: [conv({ id: 1, title: 'Main', profileId: 'assistant' })], plugins: [],
    sidebarItems: [] }
  const zh = buildAgentStandings({ ...base, locale: 'zh-CN' })
  assert.deepEqual(zh.map((s) => s.profileId), ['assistant', 'coder'])
  assert.ok(zh[0]!.order === 0 && zh[0]!.label === '个人助理')
  const en = buildAgentStandings({ ...base, locale: 'en' })
  assert.ok(en[0]!.order === 0 && en[0]!.label === 'Personal Assistant')
})

test('buildAgentStandings：子代理派生会话（有父链）不挂 Agent 站位', () => {
  const standings = buildAgentStandings(
    standingsInput({
      conversations: [
        conv({ id: 2, title: 'SuperAgent 中枢', profileId: 'superagent', ownedBy: 'helmx' }),
        conv({ id: 21, profileId: 'superagent', parentConversationId: 2, tags: ['worker'], ownedBy: 'helmx' }),
        conv({ id: 22, profileId: 'assistant', parentConversationId: 1 }),
      ],
      sidebarItems: [sidebarItems[0]!, sidebarItems[2]!],
    }),
  )
  assert.deepEqual(standings.find((s) => s.profileId === 'superagent')!.conversations.map((c) => c.id), [2])
  assert.equal(standings.find((s) => s.profileId === 'assistant')!.conversations.some((c) => c.id === 22), false)
})

test('人工归档 tags 幂等保留其他标签，恢复只移除 archived', () => {
  const tags = ['important', 'worker-note']
  assert.equal(ARCHIVED_TAG, 'helmx:archived')
  assert.deepEqual(archiveConversationTags(tags), [...tags, ARCHIVED_TAG])
  assert.deepEqual(archiveConversationTags([...tags, ARCHIVED_TAG]), [...tags, ARCHIVED_TAG])
  assert.deepEqual(restoreConversationTags([...tags, ARCHIVED_TAG, ARCHIVED_TAG]), tags)
  assert.equal(isConversationArchived(conv({ id: 1, tags: [ARCHIVED_TAG] })), true)
  assert.equal(isConversationArchivable(conv({ id: 1 })), true)
  assert.equal(isConversationArchivable(conv({ id: 2, parentConversationId: 1 })), false)
  assert.equal(isConversationArchivable(conv({ id: 3, ownedBy: 'helmx' })), false)
})

test('批量管理勾选口径：人类根会话全放开，空闲自动化根会话仅放开删除', () => {
  assert.equal(isConversationArchivable(conv({ id: 1, status: 'working' })), true)
  assert.equal(isConversationBulkDeletable(conv({ id: 1, status: 'working' })), true)
  assert.equal(isConversationArchivable(conv({ id: 2, ownedBy: 'helmx', status: 'idle' })), false)
  assert.equal(isConversationBulkDeletable(conv({ id: 2, ownedBy: 'helmx', status: 'idle' })), true)
  assert.equal(isConversationBulkDeletable(conv({ id: 3, ownedBy: 'helmx', status: 'done' })), true)
  assert.equal(isConversationBulkDeletable(conv({ id: 4, ownedBy: 'helmx', status: 'working' })), false)
  assert.equal(isConversationBulkDeletable(conv({ id: 5, ownedBy: 'helmx', status: 'blocked' })), false)
  assert.equal(isConversationBulkDeletable(conv({ id: 6, parentConversationId: 1, status: 'idle' })), false)
  assert.equal(isConversationBulkSelectable(conv({ id: 8, ownedBy: 'helmx', status: 'idle' })), true)
  assert.equal(isConversationBulkSelectable(conv({ id: 9, parentConversationId: 1 })), false)
})

test('buildArchivedOverviewCards 只展示人类已归档根会话并按创建时间稳定排序', () => {
  const archived = [
    conv({ id: 1, profileId: 'assistant', tags: [ARCHIVED_TAG], createdAt: 100 }),
    conv({ id: 2, profileId: 'assistant', tags: [ARCHIVED_TAG], createdAt: 300 }),
    conv({ id: 3, profileId: 'assistant', tags: [ARCHIVED_TAG], parentConversationId: 1 }),
    conv({ id: 4, profileId: 'assistant', tags: [ARCHIVED_TAG], ownedBy: 'helmx' }),
    conv({ id: 6, profileId: 'assistant' }),
  ]
  const cards = buildArchivedOverviewCards({
    conversations: archived,
    background: new Map(),
    profiles: [{ id: 'assistant', name: '个人助理' }],
    plugins: [],
  })
  assert.deepEqual(cards.map((i) => i.root.id), [2, 1])
  assert.ok(cards[0]?.profileLabel === '个人助理' && cards[1]?.descendants.length === 1)
  assert.equal(
    buildAgentStandings({ locale: 'en', profiles: [{ id: 'assistant', name: '个人助理' }], conversations: archived,
      plugins: [] })[0]
      ?.conversations.some((i) => i.id === 1),
    false,
  )
})

test('buildAgentStandings：按 createdAt 倒序（updatedAt 推进不重排）；被 sidebar.item 指向的会话置顶', () => {
  const standings = buildAgentStandings({
    locale: 'en',
    profiles: [{ id: 'assistant', name: '个人助理' }],
    conversations: [
      conv({ id: 1, profileId: 'assistant' }),
      conv({ id: 10, profileId: 'assistant', createdAt: 5000, updatedAt: 5000 }),
      conv({ id: 11, profileId: 'assistant', createdAt: 5000, updatedAt: 99999 }),
    ],
    plugins: [{ id: 'builtin:demo', enabled: true }],
    sidebarItems: [{ pluginId: 'builtin:demo', spec: { id: 'pin-10', label: '置顶话题', target: 'conversation:10' } }],
  })
  assert.deepEqual(standings[0]!.conversations.map((c) => c.id), [10, 11, 1])
})

test('extractSidebarViews 提取 screen: 导航项并按 order 排序，不混入 Agent 站位', () => {
  const views = extractSidebarViews(sidebarItems, conversations, 'en')
  assert.deepEqual(views.map((v) => v.key), ['builtin:superagent/recall', 'builtin:triggers/triggers'])
  assert.ok(views[0]!.label === '记忆与订阅图谱' && views[0]!.icon === 'git-fork' && views[0]!.order === 12)
  assert.deepEqual(views[0]!.target, { kind: 'screen', pluginId: 'builtin:superagent', screenId: 'recall-graph' })
  assert.deepEqual(views[1]!.target, { kind: 'screen', pluginId: 'builtin:triggers', screenId: 'overview' })
})

test('extractSidebarViews：无 icon 的视图项兜底 panel-right 图标', () => {
  const views = extractSidebarViews([{ pluginId: 'p', spec: { id: 'x', label: 'X', target: 'screen:p/home' } }], [],
    'en')
  assert.equal(views[0]!.icon, 'panel-right')
})

test('extractSidebarViews 排除 quickEntry 及指向活跃 quickEntry 屏幕的重复导航项', () => {
  const items = [
    { pluginId: 'builtin:notes',
      spec: { id: 'notes-lib', label: '笔记库', target: 'screen:builtin:notes/library', order: 5, quickEntry: true } },
    { pluginId: 'builtin:notes',
      spec: { id: 'notes-dup', label: '笔记库副本', target: 'screen:builtin:notes/library', order: 6 } },
    { pluginId: 'builtin:triggers',
      spec: { id: 'triggers', label: '触发器', target: 'screen:builtin:triggers/overview', order: 15 } },
  ]
  const screens = [
    { pluginId: 'builtin:notes', spec: { id: 'library', label: '笔记库' } },
    { pluginId: 'builtin:triggers', spec: { id: 'overview', label: '触发器' } },
  ]
  assert.deepEqual(extractSidebarViews(items, [], 'en').map((v) => v.key),
    ['builtin:notes/notes-dup', 'builtin:triggers/triggers'])
  assert.deepEqual(extractSidebarViews(items, [], 'en', screens).map((v) => v.key), ['builtin:triggers/triggers'])
})

test('LocalizedText 侧栏显示名：站位 pin label 与视图 label 均按 locale 解析', () => {
  const items = [
    { pluginId: 'builtin:demo',
      spec: { id: 'root', label: { en: 'Assistant', 'zh-CN': '个人助理' }, target: 'conversation:1', order: 0 } },
    { pluginId: 'builtin:superagent',
      spec: { id: 'recall', label: { en: 'Recall graph', 'zh-CN': '召回图谱' },
        target: 'screen:builtin:superagent/recall-graph' } },
    { pluginId: 'builtin:triggers',
      spec: { id: 'triggers', label: '触发器', target: 'screen:builtin:triggers/overview' } },
  ]
  const convs = [conv({ id: 1, title: '根会话', profileId: 'assistant' })]
  assert.equal(buildAgentStandings({ ...standingsInput({ conversations: convs, sidebarItems: items }),
    locale: 'zh-CN' }).find((s) => s.profileId === 'assistant')?.label, '个人助理')
  assert.equal(buildAgentStandings({ ...standingsInput({ conversations: convs, sidebarItems: items }),
    locale: 'en' }).find((s) => s.profileId === 'assistant')?.label, 'Assistant')

  const zhViews = extractSidebarViews(items, convs, 'zh-CN')
  assert.equal(zhViews.find((v) => v.key === 'builtin:superagent/recall')?.label, '召回图谱')
  assert.equal(zhViews.find((v) => v.key === 'builtin:triggers/triggers')?.label, '触发器')
  assert.equal(extractSidebarViews(items, convs, 'en').find((v) => v.key === 'builtin:superagent/recall')?.label,
    'Recall graph')
})

test('partitionSidebarUi 提取 profile / 会话置顶去重规则', () => {
  const partition = partitionSidebarUi(sidebarItems)
  assert.deepEqual([...partition.pinnedProfileIds].sort(), ['superagent', 'watchdog'])
  assert.deepEqual([...partition.pinnedConversationIds], [1])
})

test('partitionSidebarUi 跳过 conversation:tag: 前缀目标', () => {
  const partition = partitionSidebarUi([{ pluginId: 'p',
    spec: { id: 'x', label: 'X', target: 'conversation:tag:worker' } }])
  assert.ok(partition.pinnedConversationIds.size === 0 && partition.pinnedProfileIds.size === 0)
})

test('conversationStatusLabel 覆盖五态', () => {
  for (const [status, expected] of [
    ['working', 'Running'], ['blocked', 'Awaiting confirmation'], ['done', 'Completed'], ['idle', 'Idle'], ['error',
      'Error'],
  ] as const) {
    assert.equal(conversationStatusLabel(status, enT), expected)
  }
})

test('conversationStatusTooltip 生成准确悬停提示', () => {
  assert.equal(conversationStatusTooltip('idle', undefined, undefined, enT), 'Idle')
  assert.equal(conversationStatusTooltip('blocked', undefined, undefined, enT), 'Awaiting confirmation')
  assert.equal(conversationStatusTooltip('done', undefined, undefined, enT), 'Completed')
  assert.equal(conversationStatusTooltip('error', undefined, undefined, enT), 'Error')
  assert.equal(conversationStatusTooltip('working', undefined, undefined, enT), 'Running')
  assert.equal(conversationStatusTooltip('working', '正在分析代码', undefined, enT), 'Running: 正在分析代码')
})

test('resolveTargetString conversation:profile: 优先无父链常驻会话，不做标签硬编码', () => {
  const convs: ConversationSummary[] = [
    conv({ id: 2, title: 'SuperAgent 中枢', profileId: 'superagent' }),
    conv({ id: 20, title: 'Worker: 重构内核', profileId: 'superagent', tags: ['whatever'], parentConversationId: 2 }),
  ]
  assert.deepEqual(resolveTargetString('conversation:profile:superagent', convs),
    { kind: 'conversation', conversationId: 2 })
  assert.deepEqual(resolveTargetString('conversation:profile:superagent', [convs[1]!]),
    { kind: 'conversation', conversationId: 20 })
  assert.deepEqual(
    resolveTargetString('conversation:profile:superagent', [
      conv({ id: 21, profileId: 'superagent', parentConversationId: 2 }),
      conv({ id: 22, profileId: 'superagent' }),
    ]),
    { kind: 'conversation', conversationId: 22 },
  )
})

test('isProfileVisible：仅依据 managedByPlugin 字段过滤（不按 id 猜归属），任意插件 id 同样生效', () => {
  const disabled = new Set(['builtin:mentions'])
  const enabled = new Set(['builtin:mentions', 'builtin:superagent', 'builtin:herdr', 'community:reporter'])
  const hubManaged: Profile = { id: 'superagent', name: 'SuperAgent 中枢', managedByPlugin: 'builtin:superagent' }
  const thirdParty: Profile = { id: 'custom-x', managedByPlugin: 'community:reporter' }
  const herdrManaged: Profile = { id: 'herdr-tool', managedByPlugin: 'builtin:herdr' }
  assert.equal(isProfileVisible({ id: 'coder', name: '编码' }, disabled), true)
  assert.equal(isProfileVisible({ id: 'superagent', name: 'SuperAgent 中枢' }, disabled), true)
  for (const p of [hubManaged, thirdParty, herdrManaged]) {
    assert.equal(isProfileVisible(p, disabled), false)
    assert.equal(isProfileVisible(p, enabled), true)
  }
})

test('isHumanSelectableProfile：与 isProfileVisible 一致，启用插件的托管与普通 Profile 均可选', () => {
  const enabled = new Set(['builtin:mentions', 'builtin:superagent', 'community:reporter'])
  const disabled = new Set(['builtin:mentions'])
  const assistant: Profile = { id: 'assistant', name: '个人助理', managedByPlugin: 'core:profiles' }
  const hub: Profile = { id: 'superagent', name: 'SuperAgent 中枢', managedByPlugin: 'builtin:superagent' }
  assert.equal(isHumanSelectableProfile(assistant, enabled), true)
  assert.equal(isHumanSelectableProfile(assistant, disabled), true)
  assert.equal(isHumanSelectableProfile(hub, enabled), true)
  assert.equal(isHumanSelectableProfile({ id: 'reporter', name: '周报专员', managedByPlugin: 'community:reporter' },
    enabled), true)
  assert.equal(isHumanSelectableProfile({ id: 'superagent', name: '我的自定义角色' }, enabled), true)
  assert.equal(isHumanSelectableProfile(hub, disabled), false)
})

test('isSkillVisible：仅依据 managedByPlugin 字段过滤（任意插件 id），不按 skill id 猜', () => {
  const disabled = new Set(['builtin:mentions'])
  const enabled = new Set(['builtin:mentions', 'builtin:superagent', 'builtin:herdr'])
  const managedPlaybooks: SkillSummary = { id: 'watchdog-playbooks', name: '巡检手册', references: [],
    managedByPlugin: 'builtin:superagent' }
  const herdrManaged: SkillSummary = { id: 'herdr-flow', name: 'Herdr 流程', references: [],
    managedByPlugin: 'builtin:herdr' }
  assert.equal(isSkillVisible({ id: 'weekly-report', name: '周报', references: [] }, disabled), true)
  assert.equal(isSkillVisible({ id: 'watchdog-playbooks', name: '巡检手册', references: [] }, disabled), true)
  for (const s of [managedPlaybooks, herdrManaged]) {
    assert.equal(isSkillVisible(s, disabled), false)
    assert.equal(isSkillVisible(s, enabled), true)
  }
})

test('collectEnabledPluginIds 仅收集处于活跃运行态的插件（排除 disabled 与 enabled=true 但 status=failed/带 error）', () => {
  const ids = collectEnabledPluginIds([
    { id: 'builtin:mentions', enabled: true },
    { id: 'builtin:herdr', enabled: false },
    { id: 'builtin:superagent', enabled: true, status: 'active' },
    { id: 'ext:dep-failed', enabled: true, status: 'failed',
      error: { code: 'plugin_dependency_not_enabled', message: 'dep off', stage: 'enable' } },
    { id: 'ext:error-only', enabled: true, error: { code: 'plugin_enable_failed', message: 'boom', stage: 'enable' } },
  ])
  assert.deepEqual([...ids].sort(), ['builtin:mentions', 'builtin:superagent'])
  assert.equal(isProfileVisible({ id: 'p-fail', name: 'Fail', managedByPlugin: 'ext:dep-failed' }, ids), false)
  assert.equal(isSkillVisible({ id: 's-fail', name: 'FailSkill', references: [], managedByPlugin: 'ext:dep-failed' },
    ids), false)
  assert.equal(isProfileVisible({ id: 'p-ok', name: 'Ok', managedByPlugin: 'builtin:superagent' }, ids), true)
})

test('isConversationDeletable 正确判定会话是否允许人类删除', () => {
  for (const [input, expected] of [
    [{ id: 1 }, true],
    [{ id: 1, ownedBy: 'human' as const }, true],
    [{ id: 3, ownedBy: 'helmx' as const }, false],
    [{ id: 4, ownedBy: 'helmx' as const, status: 'working' as const }, false],
    [{ id: 5, ownedBy: 'helmx' as const, status: 'blocked' as const }, false],
    [{ id: 6, ownedBy: 'helmx' as const, status: 'idle' as const }, true],
    [{ id: 7, ownedBy: 'helmx' as const, status: 'done' as const }, true],
    [{ id: 8, ownedBy: 'helmx' as const, status: 'error' as const }, true],
    [{ id: 10 }, true],
    [{ id: 11, ownedBy: 'human' as const }, true],
  ] as const) {
    assert.equal(isConversationDeletable(input), expected)
  }
})

test('resolveSidebarTargetPresence / getConversationPresence 覆盖单屏、分屏双开、焦点切换与同目标双开', () => {
  const single = { primaryTarget: { kind: 'conversation' as const, conversationId: 1 }, rightTarget: null,
    focusedPanel: 'primary' as const }
  assert.deepEqual(getConversationPresence(single, 1),
    { inPrimary: true, inSplit: false, active: true, splitSecondary: false, focused: false, paneTag: null })
  assert.deepEqual(getConversationPresence(single, 10),
    { inPrimary: false, inSplit: false, active: false, splitSecondary: false, focused: false, paneTag: null })

  const splitPrimary = {
    primaryTarget: { kind: 'conversation' as const, conversationId: 1 },
    rightTarget: { kind: 'conversation' as const, conversationId: 10 },
    focusedPanel: 'primary' as const,
  }
  assert.deepEqual(getConversationPresence(splitPrimary, 1),
    { inPrimary: true, inSplit: false, active: true, splitSecondary: false, focused: true, paneTag: 'Main' })
  assert.deepEqual(getConversationPresence(splitPrimary, 10),
    { inPrimary: false, inSplit: true, active: false, splitSecondary: true, focused: false, paneTag: 'Split' })
  assert.deepEqual(getConversationPresence(splitPrimary, 99),
    { inPrimary: false, inSplit: false, active: false, splitSecondary: false, focused: false, paneTag: null })

  const splitSecondary = { ...splitPrimary, focusedPanel: 'split' as const }
  assert.deepEqual(getConversationPresence(splitSecondary, 1),
    { inPrimary: true, inSplit: false, active: false, splitSecondary: true, focused: false, paneTag: 'Main' })
  assert.deepEqual(getConversationPresence(splitSecondary, 10),
    { inPrimary: false, inSplit: true, active: true, splitSecondary: false, focused: true, paneTag: 'Split' })

  for (const focusedPanel of ['primary', 'split'] as const) {
    assert.deepEqual(
      getConversationPresence({
        primaryTarget: { kind: 'conversation', conversationId: 10 },
        rightTarget: { kind: 'conversation', conversationId: 10 },
        focusedPanel,
      }, 10),
      { inPrimary: true, inSplit: true, active: true, splitSecondary: false, focused: true, paneTag: 'Main·Split' },
    )
  }

  const mixed = {
    primaryTarget: { kind: 'conversation' as const, conversationId: 1 },
    rightTarget: { kind: 'agent' as const, profileId: 'coder' },
    focusedPanel: 'split' as const,
  }
  assert.deepEqual(resolveSidebarTargetPresence(mixed, (t) => t.kind === 'agent'),
    { inPrimary: false, inSplit: true, active: true, splitSecondary: false, focused: true, paneTag: 'Split' })
  assert.deepEqual(resolveSidebarTargetPresence(mixed, (t) => t.kind === 'conversation' &&
    t.conversationId === 1), { inPrimary: true, inSplit: false, active: false, splitSecondary: true, focused: false,
      paneTag: 'Main' })
})

test('activeConversationIdsOf 收集主分屏活跃会话 ID', () => {
  assert.deepEqual([...activeConversationIdsOf({ primaryTarget: { kind: 'conversation', conversationId: 1 },
    rightTarget: null })], [1])
  assert.equal(activeConversationIdsOf({ primaryTarget: { kind: 'models' }, rightTarget: null }).size, 0)
  assert.deepEqual([...activeConversationIdsOf({ primaryTarget: { kind: 'conversation', conversationId: 1 },
    rightTarget: { kind: 'conversation', conversationId: 40 } })], [1, 40])
  assert.deepEqual([...activeConversationIdsOf({ primaryTarget: { kind: 'conversation', conversationId: 40 },
    rightTarget: { kind: 'agent', profileId: 'assistant' } })], [40])
})

function makeTestStore(partial: TestStoreOverrides = {}): HelmxExternalStore {
  return makeHostTestStore({
    conversations: [
      conv({ id: 1, title: '个人助理', profileId: 'assistant' }),
      conv({ id: 10, title: '用户会话1', profileId: 'assistant' }),
      conv({ id: 11, title: '用户会话2', profileId: 'assistant' }),
    ],
    plugins: [{ id: 'builtin:mentions', name: '角色点名', enabled: true, hooks: [], actions: [], tools: [] }],
    profiles: [{ id: 'assistant', name: '个人助理' }],
    models: [{ id: 'zhipu/glm-4.6', provider: 'zhipu', modelId: 'glm-4.6', available: true,
      thinkingLevels: ['off', 'low', 'high'] }],
    ...partial,
  })
}

test('批量选择状态计算：全选、反选与单选切换', () => {
  const standings = buildAgentStandings({
    locale: 'en',
    profiles: [{ id: 'assistant', name: '个人助理' }, { id: 'coder', name: '代码助手' }],
    conversations: [
      conv({ id: 1, title: '根会话', profileId: 'assistant' }),
      conv({ id: 10, title: '会话 10', profileId: 'assistant' }),
      conv({ id: 11, title: '会话 11', profileId: 'assistant' }),
      conv({ id: 21, title: '系统中枢', profileId: 'coder', ownedBy: 'helmx', status: 'working' }),
      conv({ id: 22, title: '会话 22', profileId: 'coder' }),
    ],
    plugins: [{ id: 'builtin:mentions', enabled: true }],
    sidebarItems: [],
  })
  const allDeletableIds = standings.flatMap((a) => a.conversations).filter(isConversationDeletable).map((c) => c.id)
  assert.deepEqual(allDeletableIds.sort((a, b) => a - b), [1, 10, 11, 22])

  const isAll = (ids: Set<number>) => allDeletableIds.length > 0 && allDeletableIds.every((id) => ids.has(id))
  let sel = new Set<number>()
  assert.ok(!isAll(sel) && sel.size === 0)
  sel = new Set(sel).add(10)
  assert.ok(!isAll(sel) && sel.size === 1)
  sel = new Set(allDeletableIds)
  assert.ok(isAll(sel) && sel.size === 4)
  sel = new Set()
  assert.ok(!isAll(sel) && sel.size === 0)
})

test('SSR 渲染回归：Sidebar 会话总览、新话题、工作集与无 Emoji 验证', () => {
  const html = renderToString(e(HostStoreProviders, { value: makeTestStore() }, e(Sidebar)))
  for (const present of ['aria-label="Conversation overview"', 'sidebar-new-topic-btn', 'aria-label="Filter conversations"',
    'aria-label="Manage conversations in bulk"']) {
    assert.ok(html.includes(present), `missing ${present}`)
  }
  const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{2190}-\u{21FF}\u{2700}-\u{27BF}]/u
  assert.ok(!EMOJI_RE.test(html) && !html.includes('✓') && !html.includes('✗') && !html.includes('▸'))
})

test('Sidebar 状态圆点渲染验证：工作集各态圆点与提示', () => {
  const store = makeTestStore({
    conversations: [
      conv({ id: 1, title: '个人助理', profileId: 'assistant' }),
      conv({ id: 2, title: '任务 A', profileId: 'assistant', status: 'working', doing: '正在思考方案', updatedAt: 6000 }),
      conv({ id: 10, title: '空闲 E', profileId: 'assistant', status: 'idle', updatedAt: 2000 }),
      conv({ id: 20, title: '代码重构', profileId: 'coder', status: 'working', doing: '重构中' }),
      conv({ id: 21, title: '审批 B', profileId: 'reviewer', status: 'blocked' }),
      conv({ id: 22, title: '异常 C', profileId: 'auditor', status: 'error' }),
      conv({ id: 23, title: '完成 D', profileId: 'reporter', status: 'done', unread: true }),
    ],
    profiles: [
      { id: 'assistant', name: '个人助理' }, { id: 'coder', name: '编码专员' },
      { id: 'reviewer', name: '审阅专员' }, { id: 'auditor', name: '审计专员' }, { id: 'reporter', name: '报告专员' },
    ],
  })
  const html = renderToString(e(HostStoreProviders, { value: store }, e(Sidebar)))
  assert.ok(!html.includes('status-dot-idle'))
  for (const snippet of [
    'class="status-dot status-dot-working"', 'title="Running: 正在思考方案"', 'aria-label="Running: 正在思考方案"', 'role="status"',
    'class="status-dot status-dot-blocked"', 'title="Awaiting confirmation"',
    'class="status-dot status-dot-error"', 'title="Error"',
    'class="status-dot status-dot-done"', 'title="Completed"', 'title="Running: 重构中"',
  ]) {
    assert.ok(html.includes(snippet), `missing ${snippet}`)
  }
})

test('Sidebar 双层导航：Activity Rail 空间切换与系统中心直达（SSR）', () => {
  const html = renderToString(e(HostStoreProviders, { value: makeTestStore() }, e(Sidebar)))
  for (const present of [
    'activity-rail', 'aria-label="Conversations space"', 'aria-label="Views space"', 'aria-label="Settings space"',
    'aria-label="Preferences"', 'sidebar-overview-group', 'aria-label="Filter conversations"', 'sidebar-appearance-toggle',
    'sidebar-changelog-toggle',
  ]) {
    assert.ok(html.includes(present), `missing ${present}`)
  }
  for (const absent of ['activity-rail-centers', '>视图</div>', 'settings-nav', 'sidebar-search-input',
    'sidebar-footer']) {
    assert.ok(!html.includes(absent), `unexpected ${absent}`)
  }
  const railHtml = html.match(/<nav[^>]*class="activity-rail"[\s\S]*?<\/nav>/)?.[0] ?? ''
  const headerHtml = html.match(/<div class="sidebar-header">[\s\S]*?<div class="sidebar-scroll">/)?.[0] ?? ''
  assert.ok(
    railHtml.includes('rail-search-btn') &&
      (railHtml.includes('aria-label="Open global search and command palette (Ctrl+K)"') ||
        railHtml.includes('aria-label="Open global search and command palette (⌘K)"')),
  )
  assert.ok(!headerHtml.includes('Open global search and command palette'))
})

test('Sidebar 设置空间：系统中心纵向列表与激活高亮（SSR）', () => {
  const html = renderToString(e(HostStoreProviders, { value: makeTestStore({ primaryTarget: { kind: 'models' } }) },
    e(Sidebar)))
  assert.ok(html.includes('settings-nav') && !html.includes('sidebar-overview-group'))
  for (const label of ['Profile', 'Models &amp; credentials', 'Skills', 'Compute nodes', 'Plugin Center']) {
    assert.ok(html.includes(`>${label}</span>`))
  }
  const idx = html.indexOf('>Models &amp; credentials</span>')
  assert.ok(idx > 0 && html.lastIndexOf('nav-item-active', idx) > 0)
})

test('Sidebar 会话态 vs 待命态高亮（SSR）', () => {
  const convs = [
    conv({ id: 1, title: '个人助理', profileId: 'assistant' }),
    conv({ id: 10, title: '周末计划', profileId: 'assistant' }),
    conv({ id: 11, title: '代码审查', profileId: 'assistant' }),
  ]
  const profs = [{ id: 'assistant', name: '个人助理' }]
  const convHtml = renderToString(e(HostStoreProviders,
    { value: makeTestStore({ conversations: convs, profiles: profs }) }, e(Sidebar)))
  assert.ok(convHtml.includes('sidebar-overview-item sidebar-overview-item-quiet nav-item-active') &&
    !convHtml.includes('sidebar-new-topic-btn is-active'))

  const standbyHtml = renderToString(
    e(HostStoreProviders,
      { value: makeTestStore({ conversations: convs, profiles: profs,
        primaryTarget: { kind: 'agent', profileId: 'assistant' } }) }, e(Sidebar)),
  )
  assert.ok(standbyHtml.includes('sidebar-new-topic-btn is-active') &&
    !standbyHtml.includes('sidebar-overview-item-quiet nav-item-active'))
})

test('Sidebar 分屏混开 SSR 回归：主屏会话 + 分屏待命且聚焦分屏时高亮与主/分微标准确呈现', () => {
  const store = makeTestStore({
    conversations: [conv({ id: 1, title: '主屏会话', profileId: 'assistant' }),
      conv({ id: 40, title: '编码历史', profileId: 'coder' })],
    profiles: [{ id: 'assistant', name: '个人助理' }, { id: 'coder', name: '编码专员' }],
    primaryTarget: { kind: 'conversation', conversationId: 1 },
    rightTarget: { kind: 'agent', profileId: 'coder' },
    focusedPanel: 'split',
  })
  const html = renderToString(e(HostStoreProviders, { value: store }, e(Sidebar)))
  assert.ok(html.includes('sidebar-overview-item-quiet nav-item-split'))
  assert.ok(html.includes('<span class="nav-pane-tag" title="Open in main view">Main</span>'))
  assert.ok(html.includes('sidebar-new-topic-btn is-active nav-item-focused'))
  const start = html.indexOf('sidebar-new-topic-btn is-active nav-item-focused')
  assert.ok(html.slice(start, html.indexOf('>', start)).includes('aria-current="page"'))
})

test('ToastOverlay：悬停或聚焦暂停自动关闭计时器，移开后恢复自动关闭', async () => {
  const { HelmxExternalStore } = await import('../src/lib/helmx-store.js')
  const { parseLocationHash } = await import('../src/lib/url-hash-model.js')
  const { ToastOverlay } = await import('../src/shell/ToastOverlay.js')
  const store = new HelmxExternalStore(parseLocationHash('#/c/1'), { infoNoticeDurationMs: 90 })
  try {
    await withMountedRoot(e(HostStoreProviders, { value: store }, e(ToastOverlay)), async ({ container }) => {
      await act(async () => store.pushNotice({ type: 'notification', level: 'info', title: 'Build finished',
        body: 'All green' }))
      const toastEl = container.querySelector<HTMLElement>('.toast-item')!
      assert.ok(toastEl !== null && container.querySelector('.toast-overlay[data-helmx-toast-overlay="true"]') !== null)

      await act(async () => toastEl.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })))
      await new Promise((r) => setTimeout(r, 140))
      assert.equal(store.getNotices().length, 1)

      await act(async () => toastEl.dispatchEvent(new MouseEvent('mouseout', { bubbles: true })))
      await waitFor(() => store.getNotices().length === 0, { timeoutMs: 2000, intervalMs: 15 })
      assert.ok(container.querySelector('.toast-item') === null)
    })
  } finally {
    store.dispose()
  }
})

test('ToastOverlay：在 Radix DetailDrawer 打开时点击关闭 Toast 不触发抽屉关闭', async () => {
  const { DetailDrawer } = await import('@helmx/ui')
  const { HelmxExternalStore } = await import('../src/lib/helmx-store.js')
  const { parseLocationHash } = await import('../src/lib/url-hash-model.js')
  const { ToastOverlay } = await import('../src/shell/ToastOverlay.js')

  const store = new HelmxExternalStore(parseLocationHash('#/c/1'))
  let drawerCloseCount = 0
  try {
    await withMountedRoot(
      e(
        HostStoreProviders,
        { value: store },
        e(
          React.Fragment,
          null,
          e(DetailDrawer,
            { open: true, onClose: () => { drawerCloseCount += 1 }, title: 'Drawer title',
              children: e('div', null, 'Body') }),
          e(ToastOverlay),
        ),
      ),
      async ({ container }) => {
        await flushMacrotask(0)
        await act(async () => store.pushNotice({ type: 'notification', level: 'info', title: 'Configuration updated' }))
        const closeBtn = container.querySelector<HTMLButtonElement>(
          '.toast-overlay[data-helmx-toast-overlay="true"] .toast-close-btn')!
        assert.ok(closeBtn !== null)
        await act(async () => {
          closeBtn.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }))
          closeBtn.click()
        })
        assert.ok(store.getNotices().length === 0 && drawerCloseCount === 0)
      },
    )
  } finally {
    store.dispose()
  }
})

test('SplitResizeHandle & split-ratio-model：拖拽、双击重置、键盘步进与持久化夹逼', async () => {
  const {
    clampSplitRatio, DEFAULT_SPLIT_RATIO, loadSplitRatio, MAX_SPLIT_RATIO,
    MIN_SPLIT_RATIO, saveSplitRatio, SPLIT_RATIO_STORAGE_KEY, stepSplitRatio,
  } = await import('../src/shell/split-ratio-model.js')
  const { SplitResizeHandle } = await import('../src/ui/SplitResizeHandle.js')

  assert.equal(clampSplitRatio(Number.NaN), DEFAULT_SPLIT_RATIO)
  assert.equal(clampSplitRatio(0.1), MIN_SPLIT_RATIO)
  assert.equal(clampSplitRatio(0.95), MAX_SPLIT_RATIO)
  assert.equal(stepSplitRatio(0.5, 0.05), 0.55)
  assert.equal(stepSplitRatio(MIN_SPLIT_RATIO, -0.1), MIN_SPLIT_RATIO)

  const mem = new Map<string, string>()
  const fakeStorage = { getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => { mem.set(k, v) } }
  assert.equal(loadSplitRatio(fakeStorage), DEFAULT_SPLIT_RATIO)
  assert.equal(saveSplitRatio(0.62, fakeStorage), 0.62)
  assert.equal(mem.get(SPLIT_RATIO_STORAGE_KEY), '0.62')
  assert.equal(loadSplitRatio(fakeStorage), 0.62)

  const committed: number[] = []
  let draggingState = false
  function Harness() {
    const ref = useRef<HTMLDivElement | null>(null)
    const [ratio, setRatio] = useState(DEFAULT_SPLIT_RATIO)
    return e(
      'div',
      { ref, className: 'helmx-panes has-split', style: { width: '1000px' } },
      e(SplitResizeHandle, {
        ratio,
        containerRef: ref,
        onChange: setRatio,
        onCommit: (next: number) => { setRatio(next); committed.push(next) },
        onDraggingChange: (d: boolean) => { draggingState = d },
      }),
    )
  }

  const store = makeTestStore({ locale: 'en' })
  await withMountedRoot(e(HostStoreProviders, { value: store }, e(Harness)), async ({ container }) => {
    const panes = container.querySelector<HTMLDivElement>('.helmx-panes')!
    const handle = container.querySelector<HTMLDivElement>('.helmx-split-resizer')!
    panes.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 1000, height: 600, right: 1000, bottom: 600, x: 0, y: 0,
        toJSON: () => ({}) }) as DOMRect

    assert.ok(handle.getAttribute('role') === 'separator' && handle.getAttribute('aria-orientation') === 'vertical' &&
      handle.getAttribute('aria-valuenow') === '50')

    await act(async () => handle.dispatchEvent(new PointerEvent('pointerdown',
      { bubbles: true, button: 0, pointerId: 1, clientX: 500 })))
    assert.ok(draggingState && handle.getAttribute('data-dragging') === 'true')
    await act(async () => handle.dispatchEvent(new PointerEvent('pointermove',
      { bubbles: true, pointerId: 1, clientX: 650 })))
    assert.equal(handle.getAttribute('aria-valuenow'), '65')
    await act(async () => handle.dispatchEvent(new PointerEvent('pointerup',
      { bubbles: true, pointerId: 1, clientX: 650 })))
    assert.ok(!draggingState && committed.at(-1) === 0.65)

    for (const [key, expected] of [['ArrowLeft', '60'], ['Home', '28'], ['End', '72']] as const) {
      await actKey(handle, key)
      assert.equal(handle.getAttribute('aria-valuenow'), expected)
    }
    await act(async () => handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
    assert.ok(handle.getAttribute('aria-valuenow') === '50' && committed.at(-1) === DEFAULT_SPLIT_RATIO)
  })
})
