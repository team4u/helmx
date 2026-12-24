import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import * as React from 'react'
import { act, useRef, useState } from 'react'
import { renderToString } from 'react-dom/server'
import type { ConversationSummary, PluginUiContribution, Profile, SidebarItemSpec, SkillSummary } from '@helmx/protocol'
import { resolveTargetString } from '../src/lib/types.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { ARCHIVED_TAG, archiveConversationTags, isConversationArchived, restoreConversationTags } from '../src/conversation/archive-model.js'
import {
  collectEnabledPluginIds, conversationStatusLabel, conversationStatusTooltip,
  isHumanSelectableProfile, isProfileVisible, isSkillVisible,
} from '../src/shell/conversation-status-model.js'
import {
  activeConversationIdsOf, buildAgentStandings, extractSidebarViews, getConversationPresence,
  isConversationArchivable, isConversationBulkDeletable, isConversationBulkSelectable,
  isConversationDeletable, partitionSidebarUi, resolveSidebarTargetPresence,
} from '../src/shell/sidebar-model.js'
import { buildArchivedOverviewCards } from '../src/overview/overview-model.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { actKey, makeRect, withMountedRoot } from './helpers/dom-harness.js'
import { makeConversation, makeTestStore as makeHostTestStore } from './helpers/fixtures.js'
import type { TestStoreOverrides } from './helpers/store.js'
import type { HelmxExternalStore } from '../src/lib/helmx-store.js'

const enT = createWebTranslator('en')
const e = React.createElement
const { Sidebar } = await import('../src/shell/Sidebar.js')

const conv = (partial: Partial<ConversationSummary> & { id: number }): ConversationSummary =>
  makeConversation({ title: `会话 ${partial.id}`, model: 'zhipu/glm-4.6', completionSeq: 1, createdAt: partial.id * 1000, updatedAt: partial.id * 1000, ...partial })

const conversations: ConversationSummary[] = [
  conv({ id: 1, title: '个人助理', profileId: 'assistant' }),
  conv({ id: 2, title: 'SuperAgent 中枢', profileId: 'superagent', ownedBy: 'helmx' }),
  conv({ id: 3, title: '巡检看门狗', profileId: 'watchdog', ownedBy: 'helmx' }),
  conv({ id: 10, title: '周末计划', profileId: 'assistant' }),
  conv({ id: 11, title: '代码审查随手记', profileId: 'assistant' }),
  conv({ id: 20, title: 'Worker: 重构内核', profileId: 'coder', parentConversationId: 2, tags: ['worker'], ownedBy: 'helmx', status: 'working' }),
  conv({ id: 21, title: 'Worker: 修复测试', profileId: 'coder', parentConversationId: 2, tags: ['worker'], ownedBy: 'helmx', status: 'blocked' }),
  conv({ id: 30, title: 'Worker: 旧任务', profileId: 'coder', parentConversationId: 2, tags: ['worker', 'worker-archived'], ownedBy: 'helmx' }),
  conv({ id: 40, title: '重构方案讨论', profileId: 'coder' }),
]

const sidebarItems: Array<{ pluginId: string; spec: SidebarItemSpec }> = [
  { pluginId: 'builtin:superagent', spec: { id: 'hub', label: 'SuperAgent 中枢', icon: 'network', target: 'conversation:profile:superagent', order: 10 } },
  { pluginId: 'builtin:superagent', spec: { id: 'watchdog', label: '巡检看门狗', icon: 'shield', target: 'conversation:profile:watchdog', order: 11 } },
  { pluginId: 'builtin:demo', spec: { id: 'root', label: '个人助理', icon: 'sparkles', target: 'conversation:1', order: 0 } },
  { pluginId: 'builtin:superagent', spec: { id: 'recall', label: '记忆与订阅图谱', icon: 'git-fork', target: 'screen:builtin:superagent/recall-graph', order: 12 } },
  { pluginId: 'builtin:triggers', spec: { id: 'triggers', label: '触发器', icon: 'zap', target: 'screen:builtin:triggers/overview', order: 40 } },
]

// 默认外露到 Activity Rail 的插件视图：抽屉精简轨道靠它保留视图目录与固定入口。
const HERDR_VIEWS: PluginUiContribution[] = [
  { pluginId: 'builtin:herdr', surface: 'sidebar.item', spec: { id: 'herdr', label: 'Herdr 终端', icon: 'terminal', target: 'screen:builtin:herdr/overview', quickEntry: true } },
  { pluginId: 'builtin:herdr', surface: 'screen', spec: { id: 'overview', label: 'Herdr 终端', icon: 'terminal' } },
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
  profiles, conversations, plugins, sidebarItems, locale: 'en' as const, ...overrides,
})

const makeTestStore = (partial: TestStoreOverrides = {}): HelmxExternalStore => makeHostTestStore({
  conversations: [
    conv({ id: 1, title: '个人助理', profileId: 'assistant' }),
    conv({ id: 10, title: '用户会话1', profileId: 'assistant' }),
    conv({ id: 11, title: '用户会话2', profileId: 'assistant' }),
  ],
  plugins: [{ id: 'builtin:mentions', name: '角色点名', enabled: true, hooks: [], actions: [], tools: [] }],
  profiles: [{ id: 'assistant', name: '个人助理' }],
  models: [{ id: 'zhipu/glm-4.6', provider: 'zhipu', modelId: 'glm-4.6', available: true, thinkingLevels: ['off', 'low', 'high'] }],
  ...partial,
})

test('buildAgentStandings: 站位归集、#1置顶、helmx单例/隔离、screen排除、插件停用、孤儿/未加载/pinMeta/双语与父链过滤', () => {
  const standings = buildAgentStandings(standingsInput())
  assert.deepEqual(standings.map((s) => s.profileId), ['assistant', 'superagent', 'watchdog', 'coder'])
  assert.deepEqual(standings.map((s) => s.label), ['个人助理', 'SuperAgent 中枢', '巡检看门狗', '编码专员'])
  assert.ok(standings[0]!.order === 0 && standings.every((s) => s.canCreateConversation))
  assert.deepEqual(standings.find((s) => s.profileId === 'assistant')!.conversations.map((c) => c.id), [1, 11, 10])
  assert.equal(standings.find((s) => s.profileId === 'assistant')!.primaryConversation?.id, 1)
  assert.deepEqual(standings.find((s) => s.profileId === 'superagent')!.conversations.map((c) => c.id), [2])
  assert.deepEqual(standings.find((s) => s.profileId === 'watchdog')!.conversations.map((c) => c.id), [3])
  assert.deepEqual(standings.find((s) => s.profileId === 'coder')!.conversations.map((c) => c.id), [40])
  assert.equal(standings.some((s) => s.label === '记忆与订阅图谱' || s.label === '触发器'), false)

  const disabled = buildAgentStandings(standingsInput({
    plugins: [{ id: 'builtin:mentions', enabled: true }, { id: 'builtin:triggers', enabled: true }],
    sidebarItems: [sidebarItems[2]!],
  }))
  assert.deepEqual(disabled.map((s) => s.profileId), ['assistant', 'coder'])
  assert.equal(disabled.some((s) => s.conversations.some((c) => c.id === 2 || c.id === 3 || c.tags.includes('worker'))), false)

  const orphan = buildAgentStandings(standingsInput({
    conversations: [conv({ id: 1, profileId: 'assistant' }), conv({ id: 70, title: '旧专家话题', profileId: 'deleted-expert' })],
    sidebarItems: [sidebarItems[2]!],
  })).find((s) => s.profileId === 'deleted-expert')!
  assert.ok(orphan.label === 'deleted-expert' && orphan.order === 200 && !orphan.canCreateConversation && orphan.primaryConversation?.id === 70)
  assert.deepEqual(orphan.conversations.map((c) => c.id), [70])

  const emptyInput = { profiles: [], plugins: [], sidebarItems: [], locale: 'en' as const }
  const loading = buildAgentStandings({ ...emptyInput, conversations: [conv({ id: 80, profileId: 'loading-profile' })] })
  assert.ok(loading.length === 1 && loading[0]!.profileId === 'loading-profile' && loading[0]!.label === 'loading-profile' && !loading[0]!.canCreateConversation && loading[0]!.primaryConversation?.id === 80)
  assert.deepEqual(buildAgentStandings({ ...emptyInput, conversations: [] }), [])

  const pinned = buildAgentStandings({
    locale: 'en', profiles: [], conversations: [conv({ id: 1, title: '个人助理', profileId: 'assistant' })],
    plugins: [{ id: 'builtin:demo', enabled: true }],
    sidebarItems: [{ pluginId: 'builtin:demo', spec: { id: 'root', label: '个人助理', icon: 'sparkles', target: 'conversation:1', order: 0 } }],
  })
  assert.ok(pinned[0]!.label === '个人助理' && pinned[0]!.order === 0 && !('icon' in pinned[0]!))

  const coreBase = {
    profiles: [{ id: 'coder', name: '编码专员' }, { id: 'assistant', name: 'Personal Assistant', managedByPlugin: 'core:profiles' }],
    conversations: [conv({ id: 1, title: 'Main', profileId: 'assistant' })], plugins: [], sidebarItems: [],
  }
  const zh = buildAgentStandings({ ...coreBase, locale: 'zh-CN' })
  const en = buildAgentStandings({ ...coreBase, locale: 'en' })
  assert.deepEqual(zh.map((s) => s.profileId), ['assistant', 'coder'])
  assert.ok(zh[0]!.order === 0 && zh[0]!.label === '个人助理' && en[0]!.order === 0 && en[0]!.label === 'Personal Assistant')

  const childFiltered = buildAgentStandings(standingsInput({
    conversations: [
      conv({ id: 2, title: 'SuperAgent 中枢', profileId: 'superagent', ownedBy: 'helmx' }),
      conv({ id: 21, profileId: 'superagent', parentConversationId: 2, tags: ['worker'], ownedBy: 'helmx' }),
      conv({ id: 22, profileId: 'assistant', parentConversationId: 1 }),
    ],
    sidebarItems: [sidebarItems[0]!, sidebarItems[2]!],
  }))
  assert.deepEqual(childFiltered.find((s) => s.profileId === 'superagent')!.conversations.map((c) => c.id), [2])
  assert.equal(childFiltered.find((s) => s.profileId === 'assistant')!.conversations.some((c) => c.id === 22), false)

  const ordered = buildAgentStandings({
    locale: 'en', profiles: [{ id: 'assistant', name: '个人助理' }],
    conversations: [
      conv({ id: 1, profileId: 'assistant' }),
      conv({ id: 10, profileId: 'assistant', createdAt: 5000, updatedAt: 5000 }),
      conv({ id: 11, profileId: 'assistant', createdAt: 5000, updatedAt: 99999 }),
    ],
    plugins: [{ id: 'builtin:demo', enabled: true }],
    sidebarItems: [{ pluginId: 'builtin:demo', spec: { id: 'pin-10', label: '置顶话题', target: 'conversation:10' } }],
  })
  assert.deepEqual(ordered[0]!.conversations.map((c) => c.id), [10, 11, 1])
})

test('归档 tags、批量勾选/删除口径、已归档总览卡片与全选状态计算', () => {
  const tags = ['important', 'worker-note']
  assert.equal(ARCHIVED_TAG, 'helmx:archived')
  assert.deepEqual(archiveConversationTags(tags), [...tags, ARCHIVED_TAG])
  assert.deepEqual(archiveConversationTags([...tags, ARCHIVED_TAG]), [...tags, ARCHIVED_TAG])
  assert.deepEqual(restoreConversationTags([...tags, ARCHIVED_TAG, ARCHIVED_TAG]), tags)
  assert.equal(isConversationArchived(conv({ id: 1, tags: [ARCHIVED_TAG] })), true)
  assert.ok(isConversationArchivable(conv({ id: 1 })) && isConversationArchivable(conv({ id: 1, status: 'working' })))
  assert.ok(!isConversationArchivable(conv({ id: 2, parentConversationId: 1 })) && !isConversationArchivable(conv({ id: 3, ownedBy: 'helmx' })) && !isConversationArchivable(conv({ id: 2, ownedBy: 'helmx', status: 'idle' })))

  for (const [c, del] of [
    [conv({ id: 1, status: 'working' }), true],
    [conv({ id: 2, ownedBy: 'helmx', status: 'idle' }), true],
    [conv({ id: 3, ownedBy: 'helmx', status: 'done' }), true],
    [conv({ id: 4, ownedBy: 'helmx', status: 'working' }), false],
    [conv({ id: 5, ownedBy: 'helmx', status: 'blocked' }), false],
    [conv({ id: 6, parentConversationId: 1, status: 'idle' }), false],
  ] as const) {
    assert.equal(isConversationBulkDeletable(c), del)
  }
  assert.equal(isConversationBulkSelectable(conv({ id: 8, ownedBy: 'helmx', status: 'idle' })), true)
  assert.equal(isConversationBulkSelectable(conv({ id: 9, parentConversationId: 1 })), false)

  for (const [input, expected] of [
    [{ id: 1 }, true], [{ id: 1, ownedBy: 'human' as const }, true],
    [{ id: 3, ownedBy: 'helmx' as const }, false], [{ id: 4, ownedBy: 'helmx' as const, status: 'working' as const }, false],
    [{ id: 5, ownedBy: 'helmx' as const, status: 'blocked' as const }, false], [{ id: 6, ownedBy: 'helmx' as const, status: 'idle' as const }, true],
    [{ id: 7, ownedBy: 'helmx' as const, status: 'done' as const }, true], [{ id: 8, ownedBy: 'helmx' as const, status: 'error' as const }, true],
    [{ id: 10 }, true], [{ id: 11, ownedBy: 'human' as const }, true],
  ] as const) {
    assert.equal(isConversationDeletable(input), expected)
  }

  const archived = [
    conv({ id: 1, profileId: 'assistant', tags: [ARCHIVED_TAG], createdAt: 100 }),
    conv({ id: 2, profileId: 'assistant', tags: [ARCHIVED_TAG], createdAt: 300 }),
    conv({ id: 3, profileId: 'assistant', tags: [ARCHIVED_TAG], parentConversationId: 1 }),
    conv({ id: 4, profileId: 'assistant', tags: [ARCHIVED_TAG], ownedBy: 'helmx' }),
    conv({ id: 6, profileId: 'assistant' }),
  ]
  const cards = buildArchivedOverviewCards({ conversations: archived, background: new Map(), profiles: [{ id: 'assistant', name: '个人助理' }], plugins: [] })
  assert.deepEqual(cards.map((i) => i.root.id), [2, 1])
  assert.ok(cards[0]?.profileLabel === '个人助理' && cards[1]?.descendants.length === 1)
  assert.equal(buildAgentStandings({ locale: 'en', profiles: [{ id: 'assistant', name: '个人助理' }], conversations: archived, plugins: [] })[0]?.conversations.some((i) => i.id === 1), false)

  const allDeletableIds = buildAgentStandings({
    locale: 'en',
    profiles: [{ id: 'assistant', name: '个人助理' }, { id: 'coder', name: '代码助手' }],
    conversations: [
      conv({ id: 1, profileId: 'assistant' }), conv({ id: 10, profileId: 'assistant' }), conv({ id: 11, profileId: 'assistant' }),
      conv({ id: 21, profileId: 'coder', ownedBy: 'helmx', status: 'working' }), conv({ id: 22, profileId: 'coder' }),
    ],
    plugins: [{ id: 'builtin:mentions', enabled: true }], sidebarItems: [],
  }).flatMap((a) => a.conversations).filter(isConversationDeletable).map((c) => c.id)
  assert.deepEqual(allDeletableIds.sort((a, b) => a - b), [1, 10, 11, 22])
  const isAll = (ids: Set<number>) => allDeletableIds.length > 0 && allDeletableIds.every((id) => ids.has(id))
  assert.ok(!isAll(new Set()) && !isAll(new Set([10])) && isAll(new Set(allDeletableIds)))
})

test('extractSidebarViews、partitionSidebarUi、LocalizedText、状态文案/提示与目标解析/可见性过滤', () => {
  const views = extractSidebarViews(sidebarItems, conversations, 'en')
  assert.deepEqual(views.map((v) => v.key), ['builtin:superagent/recall', 'builtin:triggers/triggers'])
  assert.ok(views[0]!.label === '记忆与订阅图谱' && views[0]!.icon === 'git-fork' && views[0]!.order === 12)
  assert.deepEqual(views[0]!.target, { kind: 'screen', pluginId: 'builtin:superagent', screenId: 'recall-graph' })
  assert.deepEqual(views[1]!.target, { kind: 'screen', pluginId: 'builtin:triggers', screenId: 'overview' })
  assert.equal(extractSidebarViews([{ pluginId: 'p', spec: { id: 'x', label: 'X', target: 'screen:p/home' } }], [], 'en')[0]!.icon, 'panel-right')

  const qeItems = [
    { pluginId: 'builtin:notes', spec: { id: 'notes-lib', label: '笔记库', target: 'screen:builtin:notes/library', order: 5, quickEntry: true } },
    { pluginId: 'builtin:notes', spec: { id: 'notes-dup', label: '笔记库副本', target: 'screen:builtin:notes/library', order: 6 } },
    { pluginId: 'builtin:triggers', spec: { id: 'triggers', label: '触发器', target: 'screen:builtin:triggers/overview', order: 15 } },
  ]
  const qeScreens = [{ pluginId: 'builtin:notes', spec: { id: 'library', label: '笔记库' } }, { pluginId: 'builtin:triggers', spec: { id: 'overview', label: '触发器' } }]
  assert.deepEqual(extractSidebarViews(qeItems, [], 'en').map((v) => v.key), ['builtin:notes/notes-dup', 'builtin:triggers/triggers'])
  assert.deepEqual(extractSidebarViews(qeItems, [], 'en', qeScreens).map((v) => v.key), ['builtin:triggers/triggers'])

  const i18nItems = [
    { pluginId: 'builtin:demo', spec: { id: 'root', label: { en: 'Assistant', 'zh-CN': '个人助理' }, target: 'conversation:1', order: 0 } },
    { pluginId: 'builtin:superagent', spec: { id: 'recall', label: { en: 'Recall graph', 'zh-CN': '召回图谱' }, target: 'screen:builtin:superagent/recall-graph' } },
    { pluginId: 'builtin:triggers', spec: { id: 'triggers', label: '触发器', target: 'screen:builtin:triggers/overview' } },
  ]
  const c1 = [conv({ id: 1, title: '根会话', profileId: 'assistant' })]
  assert.equal(buildAgentStandings({ ...standingsInput({ conversations: c1, sidebarItems: i18nItems }), locale: 'zh-CN' }).find((s) => s.profileId === 'assistant')?.label, '个人助理')
  assert.equal(buildAgentStandings({ ...standingsInput({ conversations: c1, sidebarItems: i18nItems }), locale: 'en' }).find((s) => s.profileId === 'assistant')?.label, 'Assistant')
  assert.equal(extractSidebarViews(i18nItems, c1, 'zh-CN').find((v) => v.key === 'builtin:superagent/recall')?.label, '召回图谱')
  assert.equal(extractSidebarViews(i18nItems, c1, 'zh-CN').find((v) => v.key === 'builtin:triggers/triggers')?.label, '触发器')
  assert.equal(extractSidebarViews(i18nItems, c1, 'en').find((v) => v.key === 'builtin:superagent/recall')?.label, 'Recall graph')

  const part = partitionSidebarUi(sidebarItems)
  assert.deepEqual([...part.pinnedProfileIds].sort(), ['superagent', 'watchdog'])
  assert.deepEqual([...part.pinnedConversationIds], [1])
  const tagPart = partitionSidebarUi([{ pluginId: 'p', spec: { id: 'x', label: 'X', target: 'conversation:tag:worker' } }])
  assert.ok(tagPart.pinnedConversationIds.size === 0 && tagPart.pinnedProfileIds.size === 0)

  for (const [status, expected] of [['working', 'Running'], ['blocked', 'Awaiting confirmation'], ['done', 'Completed'], ['idle', 'Idle'], ['error', 'Error']] as const) {
    assert.equal(conversationStatusLabel(status, enT), expected)
    assert.equal(conversationStatusTooltip(status, undefined, enT), expected)
  }

  const pConvs = [
    conv({ id: 2, title: 'SuperAgent 中枢', profileId: 'superagent' }),
    conv({ id: 20, title: 'Worker: 重构内核', profileId: 'superagent', tags: ['whatever'], parentConversationId: 2 }),
  ]
  assert.deepEqual(resolveTargetString('conversation:profile:superagent', pConvs), { kind: 'conversation', conversationId: 2 })
  assert.deepEqual(resolveTargetString('conversation:profile:superagent', [pConvs[1]!]), { kind: 'conversation', conversationId: 20 })
  assert.deepEqual(resolveTargetString('conversation:profile:superagent', [conv({ id: 21, profileId: 'superagent', parentConversationId: 2 }), conv({ id: 22, profileId: 'superagent' })]), { kind: 'conversation', conversationId: 22 })

  const disabled = new Set(['builtin:mentions'])
  const enabled = new Set(['builtin:mentions', 'builtin:superagent', 'builtin:herdr', 'community:reporter'])
  assert.ok(isProfileVisible({ id: 'coder', name: '编码' }, disabled) && isProfileVisible({ id: 'superagent', name: 'SuperAgent 中枢' }, disabled))
  for (const p of [{ id: 'superagent', managedByPlugin: 'builtin:superagent' }, { id: 'custom-x', managedByPlugin: 'community:reporter' }, { id: 'herdr-tool', managedByPlugin: 'builtin:herdr' }] as Profile[]) {
    assert.ok(!isProfileVisible(p, disabled) && isProfileVisible(p, enabled))
  }
  const assistant: Profile = { id: 'assistant', name: '个人助理', managedByPlugin: 'core:profiles' }
  const hub: Profile = { id: 'superagent', name: 'SuperAgent 中枢', managedByPlugin: 'builtin:superagent' }
  assert.ok(isHumanSelectableProfile(assistant, enabled) && isHumanSelectableProfile(assistant, disabled) && isHumanSelectableProfile(hub, enabled) &&
    isHumanSelectableProfile({ id: 'reporter', name: '周报专员', managedByPlugin: 'community:reporter' }, enabled) &&
    isHumanSelectableProfile({ id: 'superagent', name: '我的自定义角色' }, enabled) && !isHumanSelectableProfile(hub, disabled))

  assert.ok(isSkillVisible({ id: 'weekly-report', name: '周报', references: [] }, disabled) && isSkillVisible({ id: 'watchdog-playbooks', name: '巡检手册', references: [] }, disabled))
  for (const s of [{ id: 'watchdog-playbooks', name: '巡检手册', references: [], managedByPlugin: 'builtin:superagent' }, { id: 'herdr-flow', name: 'Herdr 流程', references: [], managedByPlugin: 'builtin:herdr' }] as SkillSummary[]) {
    assert.ok(!isSkillVisible(s, disabled) && isSkillVisible(s, enabled))
  }

  const activeIds = collectEnabledPluginIds([
    { id: 'builtin:mentions', enabled: true }, { id: 'builtin:herdr', enabled: false }, { id: 'builtin:superagent', enabled: true, status: 'active' },
    { id: 'ext:dep-failed', enabled: true, status: 'failed', error: { code: 'plugin_dependency_not_enabled', message: 'dep off', stage: 'enable' } },
    { id: 'ext:error-only', enabled: true, error: { code: 'plugin_enable_failed', message: 'boom', stage: 'enable' } },
  ])
  assert.deepEqual([...activeIds].sort(), ['builtin:mentions', 'builtin:superagent'])
  assert.ok(!isProfileVisible({ id: 'p-fail', name: 'Fail', managedByPlugin: 'ext:dep-failed' }, activeIds))
  assert.ok(!isSkillVisible({ id: 's-fail', name: 'FailSkill', references: [], managedByPlugin: 'ext:dep-failed' }, activeIds))
  assert.ok(isProfileVisible({ id: 'p-ok', name: 'Ok', managedByPlugin: 'builtin:superagent' }, activeIds))
})

test('resolveSidebarTargetPresence / getConversationPresence / activeConversationIdsOf', () => {
  const single = { primaryTarget: { kind: 'conversation' as const, conversationId: 1 }, rightTarget: null, focusedPanel: 'primary' as const }
  assert.deepEqual(getConversationPresence(single, 1), { inPrimary: true, inSplit: false, active: true, splitSecondary: false, focused: false, paneTag: null })
  assert.deepEqual(getConversationPresence(single, 10), { inPrimary: false, inSplit: false, active: false, splitSecondary: false, focused: false, paneTag: null })

  const splitPrimary = { primaryTarget: { kind: 'conversation' as const, conversationId: 1 }, rightTarget: { kind: 'conversation' as const, conversationId: 10 }, focusedPanel: 'primary' as const }
  assert.deepEqual(getConversationPresence(splitPrimary, 1), { inPrimary: true, inSplit: false, active: true, splitSecondary: false, focused: true, paneTag: 'Main' })
  assert.deepEqual(getConversationPresence(splitPrimary, 10), { inPrimary: false, inSplit: true, active: false, splitSecondary: true, focused: false, paneTag: 'Split' })
  assert.deepEqual(getConversationPresence(splitPrimary, 99), { inPrimary: false, inSplit: false, active: false, splitSecondary: false, focused: false, paneTag: null })

  const splitSec = { ...splitPrimary, focusedPanel: 'split' as const }
  assert.deepEqual(getConversationPresence(splitSec, 1), { inPrimary: true, inSplit: false, active: false, splitSecondary: true, focused: false, paneTag: 'Main' })
  assert.deepEqual(getConversationPresence(splitSec, 10), { inPrimary: false, inSplit: true, active: true, splitSecondary: false, focused: true, paneTag: 'Split' })

  for (const focusedPanel of ['primary', 'split'] as const) {
    assert.deepEqual(getConversationPresence({ primaryTarget: { kind: 'conversation', conversationId: 10 }, rightTarget: { kind: 'conversation', conversationId: 10 }, focusedPanel }, 10),
      { inPrimary: true, inSplit: true, active: true, splitSecondary: false, focused: true, paneTag: 'Main·Split' })
  }
  const mixed = { primaryTarget: { kind: 'conversation' as const, conversationId: 1 }, rightTarget: { kind: 'agent' as const, profileId: 'coder' }, focusedPanel: 'split' as const }
  assert.deepEqual(resolveSidebarTargetPresence(mixed, (t) => t.kind === 'agent'), { inPrimary: false, inSplit: true, active: true, splitSecondary: false, focused: true, paneTag: 'Split' })
  assert.deepEqual(resolveSidebarTargetPresence(mixed, (t) => t.kind === 'conversation' && t.conversationId === 1), { inPrimary: true, inSplit: false, active: false, splitSecondary: true, focused: false, paneTag: 'Main' })

  assert.deepEqual([...activeConversationIdsOf({ primaryTarget: { kind: 'conversation', conversationId: 1 }, rightTarget: null })], [1])
  assert.equal(activeConversationIdsOf({ primaryTarget: { kind: 'models' }, rightTarget: null }).size, 0)
  assert.deepEqual([...activeConversationIdsOf({ primaryTarget: { kind: 'conversation', conversationId: 1 }, rightTarget: { kind: 'conversation', conversationId: 40 } })], [1, 40])
  assert.deepEqual([...activeConversationIdsOf({ primaryTarget: { kind: 'conversation', conversationId: 40 }, rightTarget: { kind: 'agent', profileId: 'assistant' } })], [40])
})

test('SSR 渲染回归：Sidebar 控件、无 Emoji、状态圆点、Activity Rail、设置空间与待命/分屏高亮', () => {
  const html = renderToString(e(HostStoreProviders, { value: makeTestStore() }, e(Sidebar)))
  for (const s of [
    'aria-label="Conversation overview"', 'sidebar-new-topic-btn', 'aria-label="Filter conversations"', 'aria-label="Manage conversation list"',
    'activity-rail', 'aria-label="Conversations space"', 'aria-label="Views space"', 'aria-label="Settings space"',
    'sidebar-overview-group', 'rail-more-toggle', 'data-testid="rail-more-toggle"', 'aria-label="More tools"',
  ]) assert.ok(html.includes(s), `missing ${s}`)
  // 轨道底部只保留一个「更多工具」菜单触发器：不再并排快捷键 / 偏好 / 版本三个重复按钮，菜单项在打开时才渲染；侧栏列表的分组 / 定位 / 批量入口收进单个「管理会话列表」菜单。
  for (const s of ['activity-rail-centers', '>视图</div>', 'settings-nav', 'sidebar-search-input', 'sidebar-footer', 'sidebar-appearance-toggle', 'sidebar-shortcuts-toggle', 'sidebar-changelog-toggle', 'aria-label="Preferences"', 'rail-tools-menu', 'sidebar-group-by-btn', 'sidebar-batch-toggle']) assert.ok(!html.includes(s), `unexpected ${s}`)
  assert.equal((html.match(/class="activity-rail-footer"[\s\S]*?<\/div>/)?.[0].match(/<button/g) ?? []).length, 1)
  const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE0F}\u{2190}-\u{21FF}\u{2700}-\u{27BF}]/u
  assert.ok(!EMOJI_RE.test(html) && !html.includes('✓') && !html.includes('✗') && !html.includes('▸'))
  const railHtml = html.match(/<nav[^>]*class="activity-rail"[\s\S]*?<\/nav>/)?.[0] ?? ''
  const headerHtml = html.match(/<div class="sidebar-header">[\s\S]*?<div class="sidebar-scroll">/)?.[0] ?? ''
  assert.ok(railHtml.includes('rail-search-btn') && (railHtml.includes('aria-label="Open global search and command palette (Ctrl+K)"') || railHtml.includes('aria-label="Open global search and command palette (⌘K)"')))
  assert.ok(!headerHtml.includes('Open global search and command palette'))

  const dotHtml = renderToString(e(HostStoreProviders, {
    value: makeTestStore({
      conversations: [
        conv({ id: 1, title: '个人助理', profileId: 'assistant' }),
        conv({ id: 2, title: '任务 A', profileId: 'assistant', status: 'working', doing: '正在思考方案', updatedAt: 6000 }),
        conv({ id: 10, title: '空闲 E', profileId: 'assistant', status: 'idle', updatedAt: 2000 }),
        conv({ id: 20, title: '代码重构', profileId: 'coder', status: 'working', doing: '重构中' }),
        conv({ id: 21, title: '审批 B', profileId: 'reviewer', status: 'blocked' }),
        conv({ id: 22, title: '异常 C', profileId: 'auditor', status: 'error' }),
        conv({ id: 23, title: '完成 D', profileId: 'reporter', status: 'done', unread: true }),
      ],
      profiles: [{ id: 'assistant', name: '个人助理' }, { id: 'coder', name: '编码专员' }, { id: 'reviewer', name: '审阅专员' }, { id: 'auditor', name: '审计专员' }, { id: 'reporter', name: '报告专员' }],
    }),
  }, e(Sidebar)))
  assert.ok(!dotHtml.includes('status-dot-idle'))
  for (const s of ['class="status-dot status-dot-working"', 'title="Running"', 'aria-label="Running"', 'role="status"', 'class="status-dot status-dot-blocked"', 'title="Awaiting confirmation"', 'class="status-dot status-dot-error"', 'title="Error"', 'class="status-dot status-dot-done"', 'title="Completed"']) {
    assert.ok(dotHtml.includes(s), `missing ${s}`)
  }

  const settingsHtml = renderToString(e(HostStoreProviders, { value: makeTestStore({ primaryTarget: { kind: 'models' } }) }, e(Sidebar)))
  assert.ok(settingsHtml.includes('settings-nav') && !settingsHtml.includes('sidebar-overview-group'))
  for (const label of ['Profile', 'Models &amp; credentials', 'Skills', 'Compute nodes', 'Plugin Center']) assert.ok(settingsHtml.includes(`>${label}</span>`))
  const idx = settingsHtml.indexOf('>Models &amp; credentials</span>')
  assert.ok(idx > 0 && settingsHtml.lastIndexOf('nav-item-active', idx) > 0)

  const convs = [conv({ id: 1, title: '个人助理', profileId: 'assistant' }), conv({ id: 10, title: '周末计划', profileId: 'assistant' }), conv({ id: 11, title: '代码审查', profileId: 'assistant' })]
  const convHtml = renderToString(e(HostStoreProviders, { value: makeTestStore({ conversations: convs, profiles: [{ id: 'assistant', name: '个人助理' }] }) }, e(Sidebar)))
  assert.ok(convHtml.includes('sidebar-overview-item sidebar-overview-item-quiet sidebar-overview-item-single nav-item-active') && !convHtml.includes('sidebar-new-topic-btn is-active'))
  const standbyHtml = renderToString(e(HostStoreProviders, { value: makeTestStore({ conversations: convs, profiles: [{ id: 'assistant', name: '个人助理' }], primaryTarget: { kind: 'agent', profileId: 'assistant' } }) }, e(Sidebar)))
  assert.ok(standbyHtml.includes('sidebar-new-topic-btn is-active') && !standbyHtml.includes('sidebar-overview-item-quiet sidebar-overview-item-single nav-item-active'))

  const splitHtml = renderToString(e(HostStoreProviders, {
    value: makeTestStore({
      conversations: [conv({ id: 1, title: '主屏会话', profileId: 'assistant' }), conv({ id: 40, title: '编码历史', profileId: 'coder' })],
      profiles: [{ id: 'assistant', name: '个人助理' }, { id: 'coder', name: '编码专员' }],
      primaryTarget: { kind: 'conversation', conversationId: 1 }, rightTarget: { kind: 'agent', profileId: 'coder' }, focusedPanel: 'split',
    }),
  }, e(Sidebar)))
  assert.ok(splitHtml.includes('sidebar-overview-item-quiet nav-item-split') && !splitHtml.includes('nav-pane-tag') && splitHtml.includes('sidebar-new-topic-btn is-active nav-item-focused'))
  const start = splitHtml.indexOf('sidebar-new-topic-btn is-active nav-item-focused')
  assert.ok(splitHtml.slice(start, splitHtml.indexOf('>', start)).includes('aria-current="page"'))
})

test('ToastOverlay：悬停和模态窗口暂停计时，恢复后保留撤销时间', async () => {
  const [{ HelmxExternalStore }, { parseLocationHash }, { ToastOverlay }, { ModalDialog, ConfirmDialog }] = await Promise.all([
    import('../src/lib/helmx-store.js'), import('../src/lib/url-hash-model.js'),
    import('../src/shell/ToastOverlay.js'), import('@helmx/ui'),
  ])

  const s1 = new HelmxExternalStore(parseLocationHash('#/c/1'), { infoNoticeDurationMs: 90 })
  try {
    await withMountedRoot(e(HostStoreProviders, { value: s1 }, e(ToastOverlay)), async ({ container }) => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
      try {
        await act(async () => s1.pushNotice({ type: 'notification', level: 'info', title: 'Build finished', body: 'All green' }))
        const toastEl = container.querySelector<HTMLElement>('.toast-item')!
        assert.ok(toastEl !== null)
        await act(async () => toastEl.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse' })))
        await act(async () => vi.advanceTimersByTime(140))
        assert.equal(s1.getNotices().length, 1)
        await act(async () => toastEl.dispatchEvent(new PointerEvent('pointerout', { bubbles: true, pointerType: 'mouse' })))
        await act(async () => vi.advanceTimersByTime(90))
        assert.ok(s1.getNotices().length === 0 && container.querySelector('.toast-item') === null)
      } finally { vi.useRealTimers() }
    })
  } finally { s1.dispose() }

  const s2 = new HelmxExternalStore(parseLocationHash('#/c/1'))
  function OverlayHarness({ modalOpen, confirmOpen }: { modalOpen: boolean; confirmOpen: boolean }) {
    return e(HostStoreProviders, { value: s2 }, e(React.Fragment, null,
      e(ModalDialog, { open: modalOpen, onClose: () => {}, title: 'Details', children: 'Body' }),
      e(ConfirmDialog, { open: confirmOpen, onOpenChange: () => {}, title: 'Confirm', description: 'Confirm details', onConfirm: () => {} }),
      e(ToastOverlay),
    ))
  }
  try {
    await withMountedRoot(e(OverlayHarness, { modalOpen: false, confirmOpen: false }), async ({ container, rerender }) => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
      try {
        await act(async () => s2.pushNotice({
          type: 'notification', level: 'success', title: 'Archived', durationMs: 7000,
          action: { label: 'Undo', onAction: () => {} },
        }))
        await act(async () => vi.advanceTimersByTime(2000))
        const overlay = container.querySelector<HTMLElement>('.toast-overlay')!
        const undo = overlay.querySelector<HTMLButtonElement>('.toast-custom-action-btn')!
        await rerender(e(OverlayHarness, { modalOpen: true, confirmOpen: false }))
        assert.ok(overlay.hidden && overlay.hasAttribute('inert') && overlay.getAttribute('aria-live') === 'off')
        await rerender(e(OverlayHarness, { modalOpen: true, confirmOpen: true }))
        await rerender(e(OverlayHarness, { modalOpen: true, confirmOpen: false }))
        assert.ok(overlay.hidden && overlay.hasAttribute('inert'))
        await act(async () => vi.advanceTimersByTime(20_000))
        assert.equal(s2.getNotices().length, 1)
        await rerender(e(OverlayHarness, { modalOpen: false, confirmOpen: false }))
        assert.ok(!overlay.hidden && !overlay.hasAttribute('inert') && overlay.getAttribute('aria-live') === 'polite')
        assert.ok(overlay.querySelector('.toast-custom-action-btn') === undo)
        await act(async () => vi.advanceTimersByTime(4999))
        assert.equal(s2.getNotices().length, 1)
        await act(async () => vi.advanceTimersByTime(1))
        assert.equal(s2.getNotices().length, 0)
      } finally { vi.useRealTimers() }
    })
  } finally { s2.dispose() }
})

test('SplitResizeHandle & split-ratio-model：拖拽、双击重置、键盘步进与持久化夹逼', async () => {
  const { clampSplitRatio, DEFAULT_SPLIT_RATIO, loadSplitRatio, MAX_SPLIT_RATIO, MIN_SPLIT_RATIO, saveSplitRatio, SPLIT_RATIO_STORAGE_KEY, stepSplitRatio } = await import('../src/shell/split-ratio-model.js')
  const { SplitResizeHandle } = await import('../src/ui/SplitResizeHandle.js')

  assert.ok(clampSplitRatio(Number.NaN) === DEFAULT_SPLIT_RATIO && clampSplitRatio(0.1) === MIN_SPLIT_RATIO && clampSplitRatio(0.95) === MAX_SPLIT_RATIO)
  assert.ok(stepSplitRatio(0.5, 0.05) === 0.55 && stepSplitRatio(MIN_SPLIT_RATIO, -0.1) === MIN_SPLIT_RATIO)

  const mem = new Map<string, string>()
  const fakeStorage = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v) } }
  assert.ok(loadSplitRatio(fakeStorage) === DEFAULT_SPLIT_RATIO && saveSplitRatio(0.62, fakeStorage) === 0.62 && mem.get(SPLIT_RATIO_STORAGE_KEY) === '0.62' && loadSplitRatio(fakeStorage) === 0.62)

  const committed: number[] = []
  let draggingState = false
  function Harness() {
    const ref = useRef<HTMLDivElement | null>(null)
    const [ratio, setRatio] = useState(DEFAULT_SPLIT_RATIO)
    return e('div', { ref, className: 'helmx-panes has-split', style: { width: '1000px' } },
      e(SplitResizeHandle, { ratio, containerRef: ref, onChange: setRatio, onCommit: (n: number) => { setRatio(n); committed.push(n) }, onDraggingChange: (d: boolean) => { draggingState = d } }))
  }

  await withMountedRoot(e(HostStoreProviders, { value: makeTestStore({ locale: 'en' }) }, e(Harness)), async ({ container }) => {
    const panes = container.querySelector<HTMLDivElement>('.helmx-panes')!
    const handle = container.querySelector<HTMLDivElement>('.helmx-split-resizer')!
    panes.getBoundingClientRect = () => makeRect({ left: 0, top: 0, width: 1000, height: 600 })
    assert.ok(handle.getAttribute('role') === 'separator' && handle.getAttribute('aria-orientation') === 'vertical' && handle.getAttribute('aria-valuenow') === '50')

    await act(async () => handle.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, clientX: 500 })))
    assert.ok(draggingState && handle.getAttribute('data-dragging') === 'true')
    await act(async () => handle.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientX: 650 })))
    assert.equal(handle.getAttribute('aria-valuenow'), '65')
    await act(async () => handle.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientX: 650 })))
    assert.ok(!draggingState && committed.at(-1) === 0.65)

    for (const [key, expected] of [['ArrowLeft', '60'], ['Home', '28'], ['End', '72']] as const) {
      await actKey(handle, key)
      assert.equal(handle.getAttribute('aria-valuenow'), expected)
    }
    await act(async () => handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true })))
    assert.ok(handle.getAttribute('aria-valuenow') === '50' && committed.at(-1) === DEFAULT_SPLIT_RATIO)
  })
})

test('移动端抽屉轨道：底栏可见时只保留视图目录与固定视图，底栏隐藏时恢复完整入口，无视图时整条轨道不渲染', async () => {
  const mountDrawer = (store: HelmxExternalStore, bottomNavVisible: boolean, fn: (container: HTMLElement) => Promise<void> | void) =>
    withMountedRoot(e(HostStoreProviders, { value: store }, e(Sidebar as React.ComponentType<{ drawerMode: boolean; drawerOpen: boolean; mobileBottomNavVisible: boolean }>, { drawerMode: true, drawerOpen: true, mobileBottomNavVisible: bottomNavVisible })), async () => {
      // 抽屉内容经 Radix Portal 挂载，宿主容器之外也要能找到打开的抽屉。
      const aside = document.querySelector<HTMLElement>('aside.helmx-sidebar')!
      assert.ok(aside !== null)
      await fn(aside)
    })
  const viewsStore = () => makeTestStore({ uiContributions: HERDR_VIEWS })
  await mountDrawer(viewsStore(), true, (aside) => {
    assert.ok(aside.querySelector('button[aria-label="Views space"]') !== null && aside.querySelector('.rail-quick-btn[aria-label="Herdr 终端"]') !== null)
    for (const selector of ['.rail-search-btn', '.activity-rail-footer', '.rail-more-toggle', 'button[aria-label="Conversations space"]', 'button[aria-label="Settings space"]', 'button[aria-label="Preferences"]', '.sidebar-appearance-toggle']) {
      assert.ok(aside.querySelector(selector) === null, `compact drawer should not render ${selector}`)
    }
    assert.equal(aside.querySelectorAll('.activity-rail button').length, 2)
  })
  await mountDrawer(viewsStore(), false, (aside) => {
    for (const selector of ['.rail-search-btn', 'button[aria-label="Conversations space"]', 'button[aria-label="Views space"]', 'button[aria-label="Settings space"]', '.activity-rail-footer .rail-more-toggle']) {
      assert.ok(aside.querySelector(selector) !== null, `full drawer missing ${selector}`)
    }
  })
  // 没有任何视图 / 固定项：精简轨道整体不渲染，抽屉正文占满宽度；底栏隐藏时仍保留完整轨道。
  await mountDrawer(makeTestStore(), true, (aside) => {
    assert.ok(aside.querySelector('.activity-rail') === null && aside.querySelector('.sidebar-overview-group') !== null)
  })
  await mountDrawer(makeTestStore(), false, (aside) => {
    assert.ok(aside.querySelector('.activity-rail') !== null && aside.querySelector('.rail-search-btn') !== null && aside.querySelector('.rail-quick-btn') === null)
  })
})
