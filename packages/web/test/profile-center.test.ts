import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import React, { act, type ComponentProps } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { PROFILE_DETAIL_SECTION_SLOT, type Profile, type SkillSummary } from '@helmx/protocol'
import type { ConversationSummary, NodeInfo, PluginUiContribution } from '@helmx/protocol/browser'
import { actClick, actType, buttonByText, ensureHappyDom } from './helpers/dom-harness.js'
import { withFetchStub } from './helpers/fetch-stub.js'
import { deferred, makeConversation, makePlugin } from './helpers/fixtures.js'
import { mountWithTestStore } from './helpers/center-harness.js'
import {
  buildProfileCategoryCounts, buildProfileCategoryTabs, filterProfiles, formatProfileLocation,
  formatShortModelName, isSystemProfile, profileIdValid, resolveEffectiveProfileModel,
  resolveProfileModel, summarizeProfileActivity,
} from '../src/profiles/profile-center-model.js'
import { ProfileCard } from '../src/profiles/ProfileCard.js'
import { ProfileDetailDrawer } from '../src/profiles/ProfileDetailDrawer.js'
import { ProfileCenter } from '../src/profiles/ProfileCenter.js'
import { TemplateDetailDrawer } from '../src/profiles/TemplateDetailDrawer.js'
import { buildTemplateSavePayload, filterTemplates, templateIdValid, validateTemplateForm } from '../src/profiles/template-form-model.js'
import { buildProfileActivityView, buildProfileOverviewTarget } from '../src/profiles/profile-detail/profile-activity-model.js'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { formatLocationHash } from '../src/lib/url-hash-model.js'
import type { ModelDescriptor } from '../src/lib/api.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { seedPluginClientModule } from '../src/lib/plugin-client.js'

ensureHappyDom()

const e = React.createElement
const enT = createWebTranslator('en')
const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u

const mockProfiles: [Profile, Profile, Profile, Profile, Profile] = [
  { id: 'superagent', name: 'SuperAgent 中枢', description: '系统全局总控与中枢协调路由', model: 'claude-3-7-sonnet', defaultModel: 'claude-3-7-sonnet', managedByPlugin: 'builtin:superagent', tags: ['superagent', 'router'], system: '你作为超级代理中枢执行总控编排', skills: ['search', 'bash'] },
  { id: 'watchdog', name: '巡检看门狗', description: '系统健康巡检与自愈守卫', model: 'gpt-4o', defaultModel: 'gpt-4o', tags: ['watchdog', 'monitor'], isSystem: true },
  { id: 'custom-worker', name: '自定义专员', description: '通用自定义任务执行角色', model: 'claude-3-5-sonnet', defaultModel: 'claude-3-5-sonnet', tags: ['worker'], skills: undefined },
  { id: 'code-reviewer', name: '代码审查助手', description: '严格的代码规范与缺陷审查专家', model: 'deepseek-r1', defaultModel: 'deepseek-r1', tags: ['custom', 'dev'], system: '专注进行代码逻辑审查与安全检查', skills: ['git-commit'] },
  { id: 'plugin-bot', name: '插件托管机器人', description: '由扩展插件动态注册的角色', managedByPlugin: 'custom-plugin', tags: ['bot'] },
]

const mockModels: ModelDescriptor[] = [
  { id: 'claude-3-7-sonnet', provider: 'anthropic', modelId: 'claude-3-7-sonnet-20250219', available: true, label: 'Claude 3.7 Sonnet', thinkingLevels: ['off', 'low', 'medium', 'high'] },
  { id: 'deepseek-r1', provider: 'deepseek', modelId: 'deepseek-reasoner', available: true, label: 'DeepSeek R1', thinkingLevels: ['off'] },
  { id: 'unconfigured-provider/unconfigured-model', provider: 'unconfigured-provider', modelId: 'unconfigured-model', available: false, label: 'Unconfigured Model', thinkingLevels: ['off'] },
]

const mockSkills: SkillSummary[] = [
  { id: 'search', name: '全网检索', description: '执行网络搜索', references: [] },
  { id: 'git-commit', name: 'Git 提交助手', description: '生成规范提交信息', references: [] },
  { id: 'bash', name: 'Bash 命令执行', description: '节点环境命令驱动', references: [] },
]

const renderHtml = (element: React.ReactElement, storeOpts?: Parameters<typeof makeTestStore>[0]) =>
  renderToStaticMarkup(e(HostStoreProviders, { value: makeTestStore(storeOpts) }, element))

const renderCardHtml = (el: React.ReactElement, uiContributions: PluginUiContribution[] = []) =>
  renderHtml(el, { uiContributions })

const drawerEl = (props: Partial<ComponentProps<typeof ProfileDetailDrawer>>) =>
  e(ProfileDetailDrawer, { profile: mockProfiles[3], isNew: false, open: true, inline: true, onClose: () => {}, ...props })

const makeConv = (id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary =>
  makeConversation({
    id, title: `Conversation #${id}`, profileId: 'code-reviewer', ownedBy: 'human', cwd: '/w',
    model: 'deepseek-r1', thinkingLevel: '', status: 'done', stateChangeSeq: 1, completionSeq: 1,
    createdAt: 1000 + id * 10, updatedAt: 1000 + id * 10, ...overrides,
  })

const assertMatches = (text: string, patterns: ReadonlyArray<string | RegExp>) => {
  for (const p of patterns) {
    if (typeof p === 'string') assert.ok(text.includes(p), `missing: ${p}`)
    else assert.match(text, p)
  }
}

// 1. Pure model unit tests

test('profile-center-model: system detection, tabs, model resolution, filtering, counts, IDs, tiers, location, and activity', () => {
  assert.deepEqual(
    [
      isSystemProfile(mockProfiles[0]), isSystemProfile(mockProfiles[1]), isSystemProfile(mockProfiles[4]),
      isSystemProfile({ id: 'assistant', name: 'Personal Assistant', managedByPlugin: 'core:profiles' }),
      isSystemProfile(mockProfiles[2]), isSystemProfile(mockProfiles[3]),
    ],
    [true, true, true, true, false, false],
  )
  assert.deepEqual(buildProfileCategoryTabs(enT).map((t) => t.key), ['all', 'system', 'custom'])
  assert.deepEqual(
    [resolveProfileModel({ id: 'a', defaultModel: 'm1', model: 'm2' }), resolveProfileModel({ id: 'b', model: 'm2' }), resolveProfileModel({ id: 'c' })],
    ['m1', 'm2', undefined],
  )
  for (const [inp, out] of [
    ['openrouter/accounts/fireworks/models/deepseek-r1-0528', 'deepseek-r1-0528'],
    ['anthropic/claude-3-7-sonnet', 'claude-3-7-sonnet'], ['tier/scout', 'tier/scout'],
    ['glm-5', 'glm-5'], ['provider/', 'provider/'], ['  ', undefined], [undefined, undefined],
  ] as const) assert.equal(formatShortModelName(inp), out)

  assert.equal(filterProfiles(mockProfiles, { query: '', categoryTab: 'all' }).length, 5)
  assert.deepEqual(filterProfiles(mockProfiles, { query: '', categoryTab: 'system' }).map((p) => p.id), ['superagent', 'watchdog', 'plugin-bot'])
  assert.deepEqual(filterProfiles(mockProfiles, { query: '', categoryTab: 'custom' }).map((p) => p.id), ['custom-worker', 'code-reviewer'])
  for (const [query, categoryTab, expected] of [
    ['reviewer', 'all', ['code-reviewer']], ['巡检', 'all', ['watchdog']], ['总控与中枢', 'all', ['superagent']],
    ['dev', 'all', ['code-reviewer']], ['deepseek', 'all', ['code-reviewer']], ['总控编排', 'all', ['superagent']],
    ['git-commit', 'all', ['code-reviewer']], ['自定义专员', 'system', []],
  ] as const) assert.deepEqual(filterProfiles(mockProfiles, { query, categoryTab }).map((p) => p.id), [...expected])

  assert.deepEqual(buildProfileCategoryCounts(mockProfiles), { all: 5, system: 3, custom: 2 })
  for (const [id, ok] of [['code-reviewer', true], ['agent-1', true], ['', false], ['new', false], ['UPPER', false], ['with space', false]] as const) {
    assert.equal(profileIdValid(id), ok)
  }

  const tierCatalog = {
    models: [
      { id: 'faux/omni', provider: 'faux', modelId: 'omni', available: true, thinkingLevels: ['high', 'xhigh', 'max'] },
      { id: 'faux/plain', provider: 'faux', modelId: 'plain', available: true, thinkingLevels: ['off', 'low', 'high'] },
    ],
    modelTiers: [
      { id: 'scout', model: 'faux/omni', thinkingLevel: 'max', available: true, thinkingLevels: ['high', 'xhigh', 'max'] },
      { id: 'reviewer', model: 'faux/omni', available: true, thinkingLevels: ['high', 'xhigh'] },
    ],
    modelThinkingLevels: { 'faux/plain': 'high' },
  }
  assert.deepEqual(resolveEffectiveProfileModel({ ...mockProfiles[3], thinkingLevel: 'high' }, { defaultModel: 'openai/gpt-4o', defaultThinkingLevel: 'medium' }), { model: 'deepseek-r1', thinkingLevel: 'high', source: 'bound' })
  assert.deepEqual(resolveEffectiveProfileModel({ id: 'worker', name: 'Worker' }, { defaultModel: 'openai/gpt-4o', defaultThinkingLevel: 'low' }), { model: 'openai/gpt-4o', thinkingLevel: 'low', source: 'global' })
  assert.deepEqual(resolveEffectiveProfileModel({ id: 'worker', name: 'Worker' }, null), { source: 'unset' })
  assert.deepEqual(resolveEffectiveProfileModel({ ...mockProfiles[3], model: 'tier/scout', defaultModel: 'tier/scout', thinkingLevel: 'high' }, null, tierCatalog), { model: 'tier/scout', thinkingLevel: 'max', source: 'bound' })
  assert.deepEqual(resolveEffectiveProfileModel({ id: 'worker', name: 'Worker' }, { defaultModel: 'tier/scout', defaultThinkingLevel: 'high' }, tierCatalog), { model: 'tier/scout', thinkingLevel: 'max', source: 'global' })
  assert.deepEqual(resolveEffectiveProfileModel({ id: 'worker', name: 'Worker' }, { defaultModel: 'tier/reviewer', defaultThinkingLevel: 'max' }, tierCatalog), { model: 'tier/reviewer', thinkingLevel: 'xhigh', source: 'global' })
  assert.deepEqual(resolveEffectiveProfileModel({ id: 'worker', name: 'Worker', model: 'faux/plain', defaultModel: 'faux/plain', thinkingLevel: 'low' }, null, tierCatalog), { model: 'faux/plain', thinkingLevel: 'high', source: 'bound' })
  assert.deepEqual(resolveEffectiveProfileModel({ ...mockProfiles[3], model: 'tier/scout', defaultModel: 'tier/scout', thinkingLevel: 'high' }, null), { model: 'tier/scout', thinkingLevel: undefined, source: 'bound' })

  assert.deepEqual(formatProfileLocation({ id: 'x', nodeId: 'gpu-1', cwd: '/srv/app' }), { nodeId: 'gpu-1', isRemoteNode: true, isPinnedNode: true, cwd: '/srv/app' })
  assert.deepEqual(formatProfileLocation({ id: 'x', nodeId: 'local' }), { nodeId: 'local', isRemoteNode: false, isPinnedNode: true, cwd: undefined })
  assert.deepEqual(formatProfileLocation({ id: 'x' }), { nodeId: 'local', isRemoteNode: false, isPinnedNode: false, cwd: undefined })

  const working = summarizeProfileActivity({ id: 'coder', name: 'Coder' }, [makeConv(1, { title: 'Task 1', profileId: 'coder', cwd: '/tmp', model: 'm', status: 'working', completionSeq: 0 })], [], enT)
  assert.deepEqual([working.conversationCount, working.stateKind, working.stateLabel], [1, 'working', 'Running'])
  const disabled = summarizeProfileActivity({ id: 'herdr-worker', managedByPlugin: 'builtin:herdr' }, [], [makePlugin({ id: 'builtin:herdr', name: 'Herdr', enabled: false })], enT)
  assert.deepEqual([disabled.managingPluginDisabled, disabled.stateKind, disabled.stateLabel], [true, 'plugin-disabled', 'Plugin disabled'])
  const failedPlugin = summarizeProfileActivity({ id: 'herdr-worker', managedByPlugin: 'builtin:herdr' }, [], [makePlugin({ id: 'builtin:herdr', name: 'Herdr', enabled: true, status: 'failed', error: { code: 'plugin_dependency_not_enabled', message: 'dep off', stage: 'enable' } })], enT)
  assert.deepEqual([failedPlugin.managingPluginDisabled, failedPlugin.stateKind], [true, 'plugin-disabled'])
  const coreAssistant = summarizeProfileActivity({ id: 'assistant', name: 'Personal Assistant', managedByPlugin: 'core:profiles' }, [], [], enT)
  assert.ok(!coreAssistant.managingPluginDisabled && coreAssistant.stateKind !== 'plugin-disabled')
})

test('profile-activity-model: honest live counts, priority ordering, limit & overview hash target', () => {
  const conversations: ConversationSummary[] = [
    makeConv(1, { title: 'Old done', status: 'done', updatedAt: 100 }),
    makeConv(2, { title: 'Running task', status: 'working', doing: 'Running tests', updatedAt: 200 }),
    makeConv(3, { title: 'Blocked task', status: 'blocked', pendingAskCount: 1, updatedAt: 150 }),
    makeConv(4, { title: 'Automated cron run', ownedBy: 'helmx', status: 'error', lastError: 'boom', updatedAt: 120 }),
    makeConv(5, { title: 'Newest done', status: 'done', updatedAt: 500 }),
    makeConv(6, { title: 'Recent idle', status: 'idle', updatedAt: 400 }),
    makeConv(7, { title: 'Mid done', status: 'done', updatedAt: 300 }),
    makeConv(8, { title: 'Child of #2', parentConversationId: 2, status: 'done', updatedAt: 999 }),
    makeConv(9, { title: 'Archived', tags: [ARCHIVED_TAG], status: 'done', updatedAt: 950 }),
    makeConv(10, { title: 'Other profile', profileId: 'custom-worker', status: 'working', updatedAt: 999 }),
  ]
  const view = buildProfileActivityView({ profileId: 'code-reviewer', conversations, background: new Map(), profiles: mockProfiles, plugins: [], t: enT })
  assert.deepEqual([view.needsAttentionCount, view.workingCount, view.totalCount, view.recentCards.length], [2, 1, 7, 5])
  assert.deepEqual(view.recentCards.map((c) => c.root.id), [3, 4, 2, 5, 6])
  assert.deepEqual([view.recentCards[1]!.automated, view.recentCards[0]!.automated], [true, false])

  const target = buildProfileOverviewTarget('code-reviewer')
  assert.deepEqual(target, { kind: 'overview', params: { profile: 'code-reviewer', source: 'all' } })
  assert.equal(formatLocationHash({ primaryTarget: target, rightFrame: null, activeModal: null }), '#/overview?sp.profile=code-reviewer&sp.source=all')
})

// 2. ProfileCard SSR & interactive tests

test('ProfileCard: SSR badges/short-model/node-inherit, Conversation stopPropagation, and live locale switch', async () => {
  const sysHtml = renderCardHtml(e(ProfileCard, { profile: mockProfiles[0], selected: true, onSelect: () => {} }))
  assertMatches(sysHtml, [
    /class="[^"]*helmx-select-card[^"]*is-selected[^"]*"/, 'SuperAgent 中枢', 'superagent', '系统全局总控与中枢协调路由',
    'claude-3-7-sonnet', '2 skills', '系统', /helmx-select-card-status[\s\S]*?helmx-status-light/, /helmx-card-footer[\s\S]*btn-xs/,
  ])
  assert.ok(!sysHtml.split('helmx-select-card-status')[0]!.includes('helmx-status-light'))
  assert.doesNotMatch(sysHtml, /helmx-card-footer[\s\S]*btn-sm/)
  assert.doesNotMatch(sysHtml, EMOJI_RE)

  const customHtml = renderCardHtml(e(ProfileCard, { profile: mockProfiles[2], selected: false, onSelect: () => {} }))
  assertMatches(customHtml, ['自定义专员', 'custom-worker', 'All available skills'])
  assert.doesNotMatch(customHtml, /is-selected/)
  assert.doesNotMatch(customHtml, EMOJI_RE)

  const longPath = 'openrouter/accounts/fireworks/models/Qwen3-235B-A22B-Instruct-2507'
  const longHtml = renderCardHtml(e(ProfileCard, { profile: { id: 'architect', name: '架构师', model: longPath, thinkingLevel: 'xhigh' }, onSelect: () => {} }))
  assertMatches(longHtml, [
    'class="profile-card-pill-label">Qwen3-235B-A22B-Instruct-2507</span>',
    'class="profile-card-pill-suffix">· xhigh</span>',
    `title="Bound model: ${longPath} (thinking level: xhigh)"`,
  ])
  assert.doesNotMatch(longHtml, />openrouter\/accounts\/fireworks\/models\//)
  assert.match(renderCardHtml(e(ProfileCard, { profile: { id: 'plain', name: '普通角色' }, defaultModelInfo: null, onSelect: () => {} })), /class="profile-card-pill-label">Follow global default<\/span>/)

  assert.match(renderCardHtml(e(ProfileCard, { profile: { id: 'borrowable', name: 'Borrowable' }, onSelect: () => {} })), /Inherit node · default working directory/)
  const pinnedLocalHtml = renderCardHtml(e(ProfileCard, { profile: { id: 'local-only', name: 'Local Only', nodeId: 'local' }, onSelect: () => {} }))
  assert.match(pinnedLocalHtml, /local · default working directory/)
  assert.doesNotMatch(pinnedLocalHtml, /Inherit node/)

  let selectCalls = 0
  const remoteProfile: Profile = { id: 'remote-dev', name: '远程研发助手', description: '在 GPU 节点运行', nodeId: 'gpu-node-1', cwd: '/data/workspace/helmx', skills: ['helmx-cli'] }
  const mounted = await mountWithTestStore(
    e(ProfileCard, { profile: remoteProfile, defaultModelInfo: { defaultModel: 'anthropic/claude-3-7-sonnet', defaultThinkingLevel: 'high' }, onSelect: () => { selectCalls++ } }),
    { conversations: [makeConv(11, { title: '调试任务', profileId: 'remote-dev', cwd: '/data/workspace/helmx', model: 'anthropic/claude-3-7-sonnet', thinkingLevel: 'high', status: 'blocked', completionSeq: 0, unread: true, pendingAskCount: 1 })] },
  )
  try {
    const { container: host, store } = mounted
    const modelLabel = host.querySelector('.profile-card-pills .profile-card-pill-label')
    assert.equal(modelLabel?.textContent, 'claude-3-7-sonnet')
    assert.equal(host.querySelector('.profile-card-pills .profile-card-pill-suffix')?.textContent, '· high')
    assert.equal(modelLabel?.closest('.badge')?.getAttribute('title'), 'Inherits global default model: anthropic/claude-3-7-sonnet (thinking level: high)')
    assertMatches(host.textContent ?? '', ['Global default', 'gpu-node-1 · /data/workspace/helmx', 'Pending approval', 'Linked to 1 conversations'])
    assert.equal(host.querySelectorAll('[style]').length, 0)
    assert.doesNotMatch(host.innerHTML, EMOJI_RE)

    await actClick(buttonByText(host, 'Conversation')!)
    assert.equal(selectCalls, 0)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'remote-dev' })

    await mounted.rerender(e(ProfileCard, { profile: mockProfiles[0], onSelect: () => {} }))
    assertMatches(host.textContent ?? '', ['2 skills', 'System'])
    await act(async () => { store.setLocale('zh-CN') })
    assertMatches(host.textContent ?? '', ['2 个技能', '系统'])
    assert.doesNotMatch(host.textContent ?? '', /System/)
    await act(async () => { store.setLocale('en') })
    assertMatches(host.textContent ?? '', ['2 skills', 'System'])
  } finally {
    localStorage.removeItem('helmx:locale')
    await mounted.unmount()
  }
})

// 3. ProfileDetailDrawer, ProfileCenter & TemplateDetailDrawer SSR tests

test('ProfileDetailDrawer: SSR edit/system/new, ModelPickerControl, node binding, restrictToCwd, and PluginSlot injection', () => {
  const baseStore = { models: mockModels, skills: mockSkills }
  const editHtml = renderHtml(drawerEl({}), baseStore)
  assertMatches(editHtml, [
    /class="[^"]*primary-drawer-content[^"]*"/, '代码审查助手', 'code-reviewer', 'System prompt (SYSTEM.md)',
    'Available skills allowlist', 'Save profile', /class="btn btn-danger btn-sm"[^>]*>[\s\S]*?Delete profile/,
  ])
  for (const forbidden of [/id="profile-form-desc"/, /长期记忆 \(MEMORY\.md\)/, /长期记忆/, /text-err/, /unconfigured-provider\/unconfigured-model/, /Unconfigured Model/, EMOJI_RE]) {
    assert.doesNotMatch(editHtml, forbidden)
  }

  const sysHtml = renderHtml(drawerEl({ profile: mockProfiles[1] }), baseStore)
  assertMatches(sysHtml, ['巡检看门狗', 'System'])
  assert.doesNotMatch(sysHtml, /Delete profile/)
  assert.doesNotMatch(sysHtml, EMOJI_RE)

  const newHtml = renderHtml(drawerEl({ profile: null, isNew: true }), baseStore)
  assertMatches(newHtml, ['New agent profile', 'Letters, digits and hyphens'])
  assert.doesNotMatch(newHtml, /Delete profile|data-profile-activity/)
  assert.doesNotMatch(newHtml, EMOJI_RE)

  const boundModelHtml = renderHtml(drawerEl({ profile: { ...mockProfiles[3], model: 'claude-3-7-sonnet', defaultModel: 'claude-3-7-sonnet', thinkingLevel: 'xhigh' } }), baseStore)
  const trigger = /<button[^>]*id="profile-form-model"[^>]*>[\s\S]*?<\/button>/.exec(boundModelHtml)?.[0] ?? ''
  assert.match(trigger, /claude-3-7-sonnet/)
  const basicFields = boundModelHtml.split('System prompt (SYSTEM.md)')[0] ?? ''
  assert.doesNotMatch(basicFields, /composer-thinking-row|segmented-control-btn/)
  assertMatches(boundModelHtml, ['helmx-md-root--field', 'btn btn-ghost btn-icon-sm', 'helmx-model-picker-field', 'helmx-model-picker-trigger', 'composer-model-button'])
  assert.doesNotMatch(boundModelHtml, /callout callout-warn/)
  assert.doesNotMatch(boundModelHtml, EMOJI_RE)

  const unboundModelHtml = renderHtml(drawerEl({ profile: { ...mockProfiles[3], model: undefined, defaultModel: undefined } }), baseStore)
  assert.match(unboundModelHtml, /Follow system default/)
  assert.doesNotMatch(unboundModelHtml.split('System prompt (SYSTEM.md)')[0] ?? '', /segmented-control-btn/)

  const nodeStore = { ...baseStore, nodes: [{ id: 'local', kind: 'local', online: true }, { id: 'dev-box', kind: 'byom', online: true }, { id: 'standby-box', kind: 'byom', online: false }] as NodeInfo[] }
  assertMatches(renderHtml(drawerEl({ profile: { ...mockProfiles[3], nodeId: 'dev-box' } }), nodeStore), ['Default node', 'dev-box'])
  assert.match(renderHtml(drawerEl({ profile: { ...mockProfiles[3], nodeId: 'ghost-node' } }), nodeStore), /ghost-node \(unknown node\)/)
  const unboundNodeHtml = renderHtml(drawerEl({ profile: mockProfiles[3] }), nodeStore)
  assertMatches(unboundNodeHtml, ['Inherit caller node (defaults to local)', 'Unset inherits the caller'])
  assert.doesNotMatch(unboundNodeHtml, /Unknown node/)
  assert.doesNotMatch(unboundNodeHtml, EMOJI_RE)

  const cwdHtml = renderHtml(drawerEl({ profile: { id: 'restricted-worker', name: '受限工作角色', cwd: '/srv/work', restrictToCwd: true, tags: [] } }), baseStore)
  assertMatches(cwdHtml, ['Restrict to working directory', 'profile-form-restrict-cwd', 'guardrail, not a sandbox'])
  assert.doesNotMatch(cwdHtml, EMOJI_RE)

  seedPluginClientModule('builtin:memory', 'index.tsx', {
    ProfileMemorySection: (props: { profileId: string; isNew: boolean; disabled: boolean }) =>
      e('section', { className: 'section-flat', 'data-probe': 'memory' }, e('span', null, `长期记忆 (${props.profileId})`), props.isNew ? '请先创建角色' : '启用长期记忆'),
  })
  const slotHtml = renderHtml(drawerEl({}), {
    ...baseStore,
    uiContributions: [{ pluginId: 'builtin:memory', surface: 'plugin.slot', spec: { id: 'profile-memory-section', target: PROFILE_DETAIL_SECTION_SLOT, client: { module: 'index.tsx', export: 'ProfileMemorySection' } } }],
  })
  assertMatches(slotHtml, ['data-probe="memory"', '长期记忆 (code-reviewer)', '启用长期记忆'])
})

test('ProfileCenter & TemplateDetailDrawer: SSR en/empty/zh-CN, dual tabs, template validation/payload, zero emoji & zero <select>', () => {
  const enCenter = renderHtml(e(ProfileCenter, { isSplit: false, inlineDrawer: true }), { profiles: mockProfiles, models: mockModels, skills: mockSkills, primaryTarget: { kind: 'profiles' } })
  assertMatches(enCenter, ['data-view="profile-center"', 'Agent Profile Center', 'New profile', 'Search profile name, ID, model, tags or skills…', 'All', 'Built-in', 'Custom', 'SuperAgent 中枢', '巡检看门狗', '自定义专员', '代码审查助手'])
  assert.doesNotMatch(enCenter, EMOJI_RE)

  const emptyCenter = renderHtml(e(ProfileCenter, { isSplit: true, inlineDrawer: true }), { profiles: [], primaryTarget: { kind: 'profiles' } })
  assertMatches(emptyCenter, ['screen-pane is-split', 'btn-primary', 'No matching profiles', 'Try adjusting the search keywords or switching category tabs'])
  assert.doesNotMatch(emptyCenter, EMOJI_RE)

  const zhCenter = renderHtml(e(ProfileCenter, { isSplit: false, inlineDrawer: true }), { locale: 'zh-CN', profiles: mockProfiles, models: mockModels, skills: mockSkills, primaryTarget: { kind: 'profiles' } })
  assertMatches(zhCenter, ['智能体角色中心', '新建角色', '搜索角色名称、ID、模型、标签或技能…', 'aria-label="角色分类筛选"', '全部', '自定义', '绑定模型：claude-3-7-sonnet', '技能配置：2 个技能', '暂无关联会话', '个技能', '对话'])
  assert.doesNotMatch(zhCenter, /Agent Profile Center|New profile/)
  assert.doesNotMatch(zhCenter, EMOJI_RE)

  const sampleTemplates = [
    { id: 'code-review', label: '深度代码评审', prompt: '检查 {{目录@directory}}，重点关注 {{风险?}}', model: 'openai/gpt-4o', thinkingLevel: 'high' },
    { id: 'daily-note', label: '每日总结', prompt: '汇总今日关键进展' },
  ]
  assert.deepEqual([templateIdValid('code-review'), templateIdValid('new'), templateIdValid('Bad_ID')], [true, false, false])
  assert.equal(filterTemplates(sampleTemplates, 'gpt-4o').length, 1)
  assert.ok(validateTemplateForm({ id: '', label: 'T', prompt: 'P', autoSend: false, model: '', thinkingLevel: '', modelScope: 'nextTurn' }, true, enT) !== null)
  assert.ok(validateTemplateForm({ id: 'bad-auto', label: 'T', prompt: 'Check {{topic}}', autoSend: true, model: '', thinkingLevel: '', modelScope: 'nextTurn' }, true, enT) !== null)
  assert.deepEqual(
    buildTemplateSavePayload({ id: ' quick_check ', label: ' 快速检查 ', prompt: '检查 {{文件@file}}', autoSend: false, model: 'openai/gpt-4o', thinkingLevel: '', modelScope: 'nextTurn' }),
    { id: 'quick_check', label: '快速检查', prompt: '检查 {{文件@file}}', model: 'openai/gpt-4o', modelScope: 'nextTurn' },
  )
  assert.deepEqual(
    buildTemplateSavePayload({ id: 'no-model', label: '无模型', prompt: '纯提示词', autoSend: true, model: '', thinkingLevel: '', modelScope: 'session' }),
    { id: 'no-model', label: '无模型', prompt: '纯提示词', autoSend: true },
  )

  const zhTplOpts = { locale: 'zh-CN' as const, profiles: mockProfiles, templates: sampleTemplates, models: mockModels, primaryTarget: { kind: 'profiles' as const, tab: 'templates' as const } }
  const tplCenter = renderHtml(e(ProfileCenter, { inlineDrawer: true }), zhTplOpts)
  assertMatches(tplCenter, ['角色', '通用模板', '新建模板', '深度代码评审', 'code-review', '2 个变量', '每日总结'])
  assert.doesNotMatch(tplCenter, /<select\b/i)
  assert.doesNotMatch(tplCenter, EMOJI_RE)

  const tplEdit = renderHtml(e(TemplateDetailDrawer, { template: sampleTemplates[0]!, isNew: false, open: true, inline: true, onClose: () => {} }), zhTplOpts)
  assertMatches(tplEdit, ['深度代码评审', '删除模板', '保存模板', '@directory'])
  assert.doesNotMatch(tplEdit, /<select\b/i)
  assert.doesNotMatch(tplEdit, EMOJI_RE)

  const tplNew = renderHtml(e(TemplateDetailDrawer, { template: null, isNew: true, open: true, inline: true, onClose: () => {} }), { locale: 'en', models: mockModels })
  assertMatches(tplNew, ['New global template', 'Save template'])
  assert.doesNotMatch(tplNew, /Delete template|<select\b/i)
  assert.doesNotMatch(tplNew, EMOJI_RE)
})

// 4. Interactive ProfileDetailDrawer tests

test('ProfileDetailDrawer: per-model thinking default, SSE refresh preservation, and typing during async save', async () => {
  const m1 = await mountWithTestStore(
    drawerEl({ profile: { ...mockProfiles[3], model: 'claude-3-7-sonnet', defaultModel: 'claude-3-7-sonnet', thinkingLevel: 'low' } }),
    { models: mockModels, modelDefaults: { modelThinkingLevels: { 'claude-3-7-sonnet': 'high' } }, skills: mockSkills },
  )
  try {
    const trigger = m1.container.querySelector<HTMLButtonElement>('#profile-form-model')!
    assertMatches(trigger.textContent ?? '', ['claude-3-7-sonnet', '· high'])
    assert.doesNotMatch(trigger.textContent ?? '', /· low/)
  } finally {
    await m1.unmount()
  }

  const firstGet = deferred<Response>()
  const putGate = deferred<Response>()
  let getCount = 0
  let putCalled = false
  await withFetchStub(
    async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'GET' && url.includes('/api/profiles/custom-worker')) return ++getCount === 1 ? firstGet.promise : new Response(JSON.stringify(mockProfiles[2]), { status: 200 })
      if (method === 'PUT' && url.includes('/api/profiles/custom-worker')) { putCalled = true; return putGate.promise }
      return new Response(JSON.stringify({}), { status: 200 })
    },
    async () => {
      const baseProfile: Profile = { ...mockProfiles[2], name: '初始名', system: 'initial sys' }
      const mounted = await mountWithTestStore(drawerEl({ profile: baseProfile }), { models: mockModels, skills: mockSkills })
      try {
        await act(async () => { firstGet.resolve(new Response(JSON.stringify(baseProfile), { status: 200 })); await Promise.resolve() })
        const nameInput = mounted.container.querySelector<HTMLInputElement>('#profile-form-name')!
        await actType(nameInput, '编辑后名称')
        await mounted.rerender(drawerEl({ profile: { ...baseProfile, cwd: '/sse/updated' } }))
        assert.equal(nameInput.value, '编辑后名称')

        await actClick(buttonByText(mounted.container, 'Save profile')!)
        assert.equal(putCalled, true)
        await actType(nameInput, '保存途中继续编辑')
        await act(async () => { putGate.resolve(new Response(JSON.stringify({ ...baseProfile, name: '编辑后名称' }), { status: 200 })); await Promise.resolve() })
        assert.equal(nameInput.value, '保存途中继续编辑')
      } finally {
        await mounted.unmount()
      }
    },
  )
})

test('ProfileDetailDrawer: Activity section navigation & zh-CN switch, override chain, settings search, and duplicate ID guard', async () => {
  localStorage.clear()
  const conversations: ConversationSummary[] = [
    makeConv(21, { title: 'Review PR #42', status: 'blocked', pendingAskCount: 1, updatedAt: 300 }),
    makeConv(22, { title: 'Nightly audit', ownedBy: 'helmx', status: 'working', doing: 'Scanning', updatedAt: 400 }),
    makeConv(23, { title: 'Completed check', status: 'done', updatedAt: 200 }),
  ]

  const mounted = await mountWithTestStore(drawerEl({}), {
    locale: 'en', profiles: [...mockProfiles, { id: 'existing-id', name: 'Existing' }],
    models: mockModels, skills: mockSkills, conversations,
    nodes: [{ id: 'local', kind: 'local', online: true }, { id: 'gpu-offline', kind: 'byom', online: false }],
    modelDefaults: { defaultModel: 'openai/gpt-4o', defaultThinkingLevel: 'medium' },
    primaryTarget: { kind: 'profiles', profileId: 'code-reviewer' },
  })
  const { container: host, store } = mounted
  try {
    const section = host.querySelector('[data-profile-activity="code-reviewer"]')!
    assert.ok(section !== null)
    assertMatches(section.textContent ?? '', ['Activity', 'Needs attention 1', 'Working 1', 'Total 3', 'Review PR #42', 'Nightly audit', 'Automated', 'Human'])
    assert.doesNotMatch(section.textContent ?? '', EMOJI_RE)

    await actClick(section.querySelector<HTMLButtonElement>('[data-profile-activity-conv-id="21"] .helmx-list-row-trigger')!)
    assert.deepEqual(store.getSnapshot().primaryTarget, { kind: 'conversation', conversationId: 21 })

    await actClick(buttonByText(section, 'View all in Overview')!)
    assert.deepEqual(store.getSnapshot().primaryTarget, { kind: 'overview', params: { profile: 'code-reviewer', source: 'all' } })

    await act(async () => { store.setLocale('zh-CN') })
    assertMatches(host.textContent ?? '', ['近期运行', '在总览中查看全部', '需处理 1', '运行中 1', '总会话 3', '继承调用方节点（默认本机）'])
    assert.doesNotMatch(host.textContent ?? '', EMOJI_RE)

    // Direction 9: override chain, relative cwd & offline node hints, toggleable settings search, duplicate ID guard
    await act(async () => { store.setLocale('en') })
    await mounted.rerender(drawerEl({ profile: { id: 'assistant', name: 'Assistant', nodeId: 'gpu-offline', cwd: 'relative/path' }, isNew: false }))
    assertMatches(host.textContent ?? '', ['Effective model & override chain', 'openai/gpt-4o', 'Relative path detected', 'Node "gpu-offline" is currently offline'])

    assert.ok(host.querySelector('.center-drawer-search') === null)
    await actClick(buttonByText(host, 'Search settings')!)
    await actType(host.querySelector<HTMLInputElement>('.center-drawer-search .search-box input')!, 'guardrail')
    assert.ok(host.querySelector('#profile-form-restrict-cwd') !== null && (host.textContent ?? '').includes('Advanced workspace guardrails'))

    await mounted.rerender(drawerEl({ profile: null, isNew: true }))
    await actType(host.querySelector<HTMLInputElement>('#profile-form-id')!, 'existing-id')
    assert.match(host.textContent ?? '', /already exists/)
    assert.equal(buttonByText(host, 'Save profile')!.disabled, true)
  } finally {
    localStorage.clear()
    await mounted.unmount()
  }
})
