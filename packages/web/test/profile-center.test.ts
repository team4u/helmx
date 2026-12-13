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
  buildProfileCategoryCounts,
  buildProfileCategoryTabs,
  filterProfiles,
  formatProfileLocation,
  formatShortModelName,
  isSystemProfile,
  profileIdValid,
  resolveEffectiveProfileModel,
  resolveProfileModel,
  summarizeProfileActivity,
} from '../src/profiles/profile-center-model.js'
import { ProfileCard } from '../src/profiles/ProfileCard.js'
import { ProfileDetailDrawer } from '../src/profiles/ProfileDetailDrawer.js'
import { ProfileCenter } from '../src/profiles/ProfileCenter.js'
import { TemplateDetailDrawer } from '../src/profiles/TemplateDetailDrawer.js'
import {
  buildTemplateSavePayload,
  filterTemplates,
  templateIdValid,
  validateTemplateForm,
} from '../src/profiles/template-form-model.js'
import {
  buildProfileActivityView,
  buildProfileOverviewTarget,
} from '../src/profiles/profile-detail/profile-activity-model.js'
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
const EMOJI_REGEX = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u

const mockProfiles: [Profile, Profile, Profile, Profile, Profile] = [
  {
    id: 'superagent',
    name: 'SuperAgent 中枢',
    description: '系统全局总控与中枢协调路由',
    model: 'claude-3-7-sonnet',
    defaultModel: 'claude-3-7-sonnet',
    managedByPlugin: 'builtin:superagent',
    tags: ['superagent', 'router'],
    system: '你作为超级代理中枢执行总控编排',
    skills: ['search', 'bash'],
  },
  {
    id: 'watchdog',
    name: '巡检看门狗',
    description: '系统健康巡检与自愈守卫',
    model: 'gpt-4o',
    defaultModel: 'gpt-4o',
    tags: ['watchdog', 'monitor'],
    isSystem: true,
  },
  {
    id: 'custom-worker',
    name: '自定义专员',
    description: '通用自定义任务执行角色',
    model: 'claude-3-5-sonnet',
    defaultModel: 'claude-3-5-sonnet',
    tags: ['worker'],
    skills: undefined,
  },
  {
    id: 'code-reviewer',
    name: '代码审查助手',
    description: '严格的代码规范与缺陷审查专家',
    model: 'deepseek-r1',
    defaultModel: 'deepseek-r1',
    tags: ['custom', 'dev'],
    system: '专注进行代码逻辑审查与安全检查',
    skills: ['git-commit'],
  },
  {
    id: 'plugin-bot',
    name: '插件托管机器人',
    description: '由扩展插件动态注册的角色',
    managedByPlugin: 'custom-plugin',
    tags: ['bot'],
  },
]

const mockModels: ModelDescriptor[] = [
  {
    id: 'claude-3-7-sonnet',
    provider: 'anthropic',
    modelId: 'claude-3-7-sonnet-20250219',
    available: true,
    label: 'Claude 3.7 Sonnet',
    thinkingLevels: ['off', 'low', 'medium', 'high'],
  },
  {
    id: 'deepseek-r1',
    provider: 'deepseek',
    modelId: 'deepseek-reasoner',
    available: true,
    label: 'DeepSeek R1',
    thinkingLevels: ['off'],
  },
  {
    id: 'unconfigured-provider/unconfigured-model',
    provider: 'unconfigured-provider',
    modelId: 'unconfigured-model',
    available: false,
    label: 'Unconfigured Model',
    thinkingLevels: ['off'],
  },
]

const mockSkills: SkillSummary[] = [
  { id: 'search', name: '全网检索', description: '执行网络搜索', references: [] },
  { id: 'git-commit', name: 'Git 提交助手', description: '生成规范提交信息', references: [] },
  { id: 'bash', name: 'Bash 命令执行', description: '节点环境命令驱动', references: [] },
]

function renderHtml(element: React.ReactElement, storeOpts?: Parameters<typeof makeTestStore>[0]): string {
  return renderToStaticMarkup(e(HostStoreProviders, { value: makeTestStore(storeOpts) }, element))
}

function drawerEl(props: Partial<ComponentProps<typeof ProfileDetailDrawer>>): React.ReactElement {
  return e(ProfileDetailDrawer, {
    profile: mockProfiles[3],
    isNew: false,
    open: true,
    inline: true,
    onClose: () => {},
    ...props,
  })
}

function makeConv(id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return makeConversation({
    id,
    title: `Conversation #${id}`,
    profileId: 'code-reviewer',
    ownedBy: 'human',
    cwd: '/w',
    model: 'deepseek-r1',
    thinkingLevel: '',
    status: 'done',
    stateChangeSeq: 1,
    completionSeq: 1,
    createdAt: 1000 + id * 10,
    updatedAt: 1000 + id * 10,
    ...overrides,
  })
}

// 1. Pure model unit tests
test('profile-center-model: isSystemProfile classification rules', () => {
  assert.equal(isSystemProfile(mockProfiles[0]), true)
  assert.equal(isSystemProfile(mockProfiles[1]), true)
  assert.equal(isSystemProfile(mockProfiles[4]), true)
  assert.equal(isSystemProfile({ id: 'assistant', name: 'Personal Assistant', managedByPlugin: 'core:profiles' }), true)
  assert.equal(isSystemProfile(mockProfiles[2]), false)
  assert.equal(isSystemProfile(mockProfiles[3]), false)
})

test('profile-center-model: base category tabs', () => {
  assert.deepEqual(buildProfileCategoryTabs(enT).map((t) => t.key), ['all', 'system', 'custom'])
})

test('profile-center-model: resolveProfileModel prefers defaultModel and falls back to model', () => {
  assert.equal(resolveProfileModel({ id: 'a', defaultModel: 'm1', model: 'm2' }), 'm1')
  assert.equal(resolveProfileModel({ id: 'b', model: 'm2' }), 'm2')
  assert.equal(resolveProfileModel({ id: 'c' }), undefined)
})

test('profile-center-model: formatShortModelName strips multi-segment path prefixes and keeps the last segment', () => {
  assert.equal(formatShortModelName('openrouter/accounts/fireworks/models/deepseek-r1-0528'), 'deepseek-r1-0528')
  assert.equal(formatShortModelName('anthropic/claude-3-7-sonnet'), 'claude-3-7-sonnet')
  assert.equal(formatShortModelName('tier/scout'), 'tier/scout')
  assert.equal(formatShortModelName('glm-5'), 'glm-5')
  assert.equal(formatShortModelName('provider/'), 'provider/')
  assert.equal(formatShortModelName('  '), undefined)
  assert.equal(formatShortModelName(undefined), undefined)
})

test('profile-center-model: filterProfiles category tab filtering', () => {
  assert.equal(filterProfiles(mockProfiles, { query: '', categoryTab: 'all' }).length, 5)
  assert.deepEqual(
    filterProfiles(mockProfiles, { query: '', categoryTab: 'system' }).map((p) => p.id),
    ['superagent', 'watchdog', 'plugin-bot'],
  )
  assert.deepEqual(
    filterProfiles(mockProfiles, { query: '', categoryTab: 'custom' }).map((p) => p.id),
    ['custom-worker', 'code-reviewer'],
  )
})

test('profile-center-model: filterProfiles multi-dimension fuzzy search', () => {
  for (const [query, categoryTab, expectedIds] of [
    ['reviewer', 'all', ['code-reviewer']],
    ['巡检', 'all', ['watchdog']],
    ['总控与中枢', 'all', ['superagent']],
    ['dev', 'all', ['code-reviewer']],
    ['deepseek', 'all', ['code-reviewer']],
    ['总控编排', 'all', ['superagent']],
    ['git-commit', 'all', ['code-reviewer']],
    ['自定义专员', 'system', []],
  ] as const) {
    assert.deepEqual(
      filterProfiles(mockProfiles, { query, categoryTab }).map((p) => p.id),
      [...expectedIds],
      `${query}/${categoryTab}`,
    )
  }
})

test('profile-center-model: buildProfileCategoryCounts', () => {
  assert.deepEqual(buildProfileCategoryCounts(mockProfiles), { all: 5, system: 3, custom: 2 })
})

test('profile-center-model: profileIdValid rule validation', () => {
  assert.equal(profileIdValid('code-reviewer'), true)
  assert.equal(profileIdValid('agent-1'), true)
  assert.equal(profileIdValid(''), false)
  assert.equal(profileIdValid('new'), false)
  assert.equal(profileIdValid('UPPER'), false)
  assert.equal(profileIdValid('with space'), false)
})

// 2. ProfileCard SSR rendering
function renderCardHtml(el: React.ReactElement, uiContributions: PluginUiContribution[] = []): string {
  return renderHtml(el, { uiContributions })
}

test('ProfileCard: SSR structure, badges, skill pills and zero emoji', () => {
  const systemHtml = renderCardHtml(e(ProfileCard, { profile: mockProfiles[0], selected: true, onSelect: () => {} }))
  for (const re of [
    /class="[^"]*helmx-select-card[^"]*is-selected[^"]*"/,
    /SuperAgent 中枢/,
    /superagent/,
    /系统全局总控与中枢协调路由/,
    /claude-3-7-sonnet/,
    /2 skills/,
    /系统/,
    /helmx-select-card-status[\s\S]*?helmx-status-light/,
    /helmx-card-footer[\s\S]*btn-xs/,
  ]) {
    assert.match(systemHtml, re)
  }
  assert.ok(!systemHtml.split('helmx-select-card-status')[0]!.includes('helmx-status-light'))
  assert.doesNotMatch(systemHtml, /helmx-card-footer[\s\S]*btn-sm/)
  assert.doesNotMatch(systemHtml, EMOJI_REGEX)

  const customHtml = renderCardHtml(e(ProfileCard, { profile: mockProfiles[2], selected: false, onSelect: () => {} }))
  for (const re of [/自定义专员/, /custom-worker/, /All available skills/]) assert.match(customHtml, re)
  assert.doesNotMatch(customHtml, /is-selected/)
  assert.doesNotMatch(customHtml, EMOJI_REGEX)
})

// 3. ProfileDetailDrawer SSR & form assertions
test('ProfileDetailDrawer: edit-existing mode rendering and zero emoji', () => {
  const html = renderHtml(drawerEl({}), { models: mockModels, skills: mockSkills })
  for (const re of [
    /class="[^"]*primary-drawer-content[^"]*"/,
    /代码审查助手/,
    /code-reviewer/,
    /System prompt \(SYSTEM\.md\)/,
    /Available skills allowlist/,
    /Save profile/,
    /class="btn btn-danger btn-sm"[^>]*>[\s\S]*?Delete profile/,
  ]) {
    assert.match(html, re)
  }
  for (const re of [
    /id="profile-form-desc"/,
    /长期记忆 \(MEMORY\.md\)/,
    /text-err/,
    /unconfigured-provider\/unconfigured-model/,
    /Unconfigured Model/,
    EMOJI_REGEX,
  ]) {
    assert.doesNotMatch(html, re)
  }
})

test('ProfileDetailDrawer: system profiles are protected from deletion', () => {
  const html = renderHtml(drawerEl({ profile: mockProfiles[1] }), { models: mockModels, skills: mockSkills })
  assert.match(html, /巡检看门狗/)
  assert.match(html, /System/)
  assert.doesNotMatch(html, /Delete profile/)
  assert.doesNotMatch(html, EMOJI_REGEX)
})

test('ProfileDetailDrawer: create-new mode with editable ID rendering', () => {
  const html = renderHtml(drawerEl({ profile: null, isNew: true }), { models: mockModels, skills: mockSkills })
  assert.match(html, /New agent profile/)
  assert.match(html, /Letters, digits and hyphens/)
  assert.doesNotMatch(html, /Delete profile/)
  assert.doesNotMatch(html, EMOJI_REGEX)
})

test('ProfileDetailDrawer: shared model picker resolves a bound model through its per-model thinking default', async () => {
  const mounted = await mountWithTestStore(
    drawerEl({
      profile: {
        ...mockProfiles[3],
        model: 'claude-3-7-sonnet',
        defaultModel: 'claude-3-7-sonnet',
        thinkingLevel: 'low',
      },
    }),
    {
      models: mockModels,
      modelDefaults: { modelThinkingLevels: { 'claude-3-7-sonnet': 'high' } },
      skills: mockSkills,
    },
  )
  try {
    const trigger = mounted.container.querySelector<HTMLButtonElement>('#profile-form-model')!
    assert.ok(trigger)
    assert.match(trigger.textContent ?? '', /claude-3-7-sonnet/)
    assert.match(trigger.textContent ?? '', /· high/)
    assert.doesNotMatch(trigger.textContent ?? '', /· low/)
  } finally {
    await mounted.unmount()
  }
})

test('ProfileDetailDrawer: model binding renders the shared SDK ModelPickerControl (no private thinking row)', () => {
  const storeOpts = { models: mockModels, skills: mockSkills }
  const html = renderHtml(
    drawerEl({ profile: { ...mockProfiles[3], model: 'claude-3-7-sonnet', defaultModel: 'claude-3-7-sonnet' } }),
    storeOpts,
  )
  const trigger = /<button[^>]*id="profile-form-model"[^>]*>[\s\S]*?<\/button>/.exec(html)?.[0] ?? ''
  assert.ok(trigger !== '')
  assert.match(trigger, /claude-3-7-sonnet/)
  const basicFieldsHtml = html.split('System prompt (SYSTEM.md)')[0] ?? ''
  assert.doesNotMatch(basicFieldsHtml, /composer-thinking-row/)
  assert.doesNotMatch(basicFieldsHtml, /segmented-control-btn/)
  assert.match(html, /helmx-md-root--field/)
  assert.doesNotMatch(html, EMOJI_REGEX)

  const unbound = renderHtml(
    drawerEl({ profile: { ...mockProfiles[3], model: undefined, defaultModel: undefined } }),
    storeOpts,
  )
  assert.match(unbound, /Follow system default/)
  assert.doesNotMatch(unbound.split('System prompt (SYSTEM.md)')[0] ?? '', /segmented-control-btn/)
})

test('ProfileDetailDrawer: default node binding renders existing values with an unknown-node fallback', () => {
  const mockNodes: NodeInfo[] = [
    { id: 'local', kind: 'local', online: true },
    { id: 'dev-box', kind: 'byom', online: true },
    { id: 'standby-box', kind: 'byom', online: false },
  ]
  const storeOpts = { models: mockModels, skills: mockSkills, nodes: mockNodes }

  const bound = renderHtml(drawerEl({ profile: { ...mockProfiles[3], nodeId: 'dev-box' } }), storeOpts)
  assert.match(bound, /Default node/)
  assert.match(bound, /dev-box/)
  assert.doesNotMatch(bound, EMOJI_REGEX)

  const unknown = renderHtml(drawerEl({ profile: { ...mockProfiles[3], nodeId: 'ghost-node' } }), storeOpts)
  assert.match(unknown, /ghost-node \(unknown node\)/)
  assert.doesNotMatch(unknown, EMOJI_REGEX)

  const unboundNode = renderHtml(drawerEl({ profile: mockProfiles[3] }), storeOpts)
  assert.match(unboundNode, /Inherit caller node \(defaults to local\)/)
  assert.match(unboundNode, /Unset inherits the caller/)
  assert.doesNotMatch(unboundNode, /Unknown node/)
  assert.doesNotMatch(unboundNode, EMOJI_REGEX)
})

// 4. ProfileCenter SSR
test('ProfileCenter: top bar, search bar, card grid and zero emoji', () => {
  const html = renderHtml(e(ProfileCenter, { isSplit: false, inlineDrawer: true }), {
    profiles: mockProfiles,
    models: mockModels,
    skills: mockSkills,
    primaryTarget: { kind: 'profiles' },
  })
  for (const re of [
    /data-view="profile-center"/,
    /Agent Profile Center/,
    /New profile/,
    /Search profile name, ID, model, tags or skills…/,
    /All/,
    /Built-in/,
    /Custom/,
    /SuperAgent 中枢/,
    /巡检看门狗/,
    /自定义专员/,
    /代码审查助手/,
  ]) {
    assert.match(html, re)
  }
  assert.doesNotMatch(html, EMOJI_REGEX)
})

test('ProfileCenter: empty-state rendering', () => {
  const html = renderHtml(e(ProfileCenter, { isSplit: true, inlineDrawer: true }), {
    profiles: [],
    primaryTarget: { kind: 'profiles' },
  })
  for (const re of [
    /screen-pane is-split/,
    /btn-primary/,
    /No matching profiles/,
    /Try adjusting the search keywords or switching category tabs/,
  ]) {
    assert.match(html, re)
  }
  assert.doesNotMatch(html, EMOJI_REGEX)
})

test('ProfileCenter: zh-CN locale renders the localized center copy', () => {
  const html = renderHtml(e(ProfileCenter, { isSplit: false, inlineDrawer: true }), {
    locale: 'zh-CN',
    profiles: mockProfiles,
    models: mockModels,
    skills: mockSkills,
    primaryTarget: { kind: 'profiles' },
  })
  for (const re of [
    /智能体角色中心/,
    /新建角色/,
    /搜索角色名称、ID、模型、标签或技能…/,
    /aria-label="角色分类筛选"/,
    /全部/,
    /自定义/,
    /绑定模型：claude-3-7-sonnet/,
    /技能配置：2 个技能/,
    /暂无关联会话/,
    /个技能/,
    /对话/,
  ]) {
    assert.match(html, re)
  }
  assert.doesNotMatch(html, /Agent Profile Center|New profile/)
  assert.doesNotMatch(html, EMOJI_REGEX)
})

test('ProfileCard: locale switches en -> zh-CN -> en immediately via setLocale', async () => {
  const mounted = await mountWithTestStore(e(ProfileCard, { profile: mockProfiles[0], onSelect: () => {} }), {
    locale: 'en',
  })
  try {
    assert.match(mounted.container.textContent ?? '', /2 skills/)
    assert.match(mounted.container.textContent ?? '', /System/)
    await act(async () => { mounted.store.setLocale('zh-CN') })
    assert.match(mounted.container.textContent ?? '', /2 个技能/)
    assert.match(mounted.container.textContent ?? '', /系统/)
    assert.doesNotMatch(mounted.container.textContent ?? '', /System/)
    await act(async () => { mounted.store.setLocale('en') })
    assert.match(mounted.container.textContent ?? '', /2 skills/)
    assert.match(mounted.container.textContent ?? '', /System/)
  } finally {
    localStorage.removeItem('helmx:locale')
    await mounted.unmount()
  }
})

// builtin:memory slot injection
test('ProfileDetailDrawer: renders the builtin:memory injected section through PluginSlot', () => {
  function ProfileMemorySectionProbe(props: { profileId: string; isNew: boolean; disabled: boolean }) {
    return e(
      'section',
      { className: 'section-flat', 'data-probe': 'memory' },
      e('span', null, `长期记忆 (${props.profileId})`),
      props.isNew ? '请先创建角色' : '启用长期记忆',
    )
  }
  seedPluginClientModule('builtin:memory', 'index.tsx', { ProfileMemorySection: ProfileMemorySectionProbe })

  const html = renderHtml(drawerEl({}), {
    models: mockModels,
    skills: mockSkills,
    uiContributions: [
      {
        pluginId: 'builtin:memory',
        surface: 'plugin.slot',
        spec: {
          id: 'profile-memory-section',
          target: PROFILE_DETAIL_SECTION_SLOT,
          client: { module: 'index.tsx', export: 'ProfileMemorySection' },
        },
      },
    ],
  })
  assert.match(html, /data-probe="memory"/)
  assert.match(html, /长期记忆 \(code-reviewer\)/)
  assert.match(html, /启用长期记忆/)
})

test('ProfileDetailDrawer: no memory section without plugin contributions (host hardcodes nothing)', () => {
  assert.doesNotMatch(renderHtml(drawerEl({}), { models: mockModels, skills: mockSkills }), /长期记忆/)
})

test('profile-center-model: effective model / global inheritance, node cwd and activity summary', () => {
  assert.deepEqual(
    resolveEffectiveProfileModel(
      { ...mockProfiles[3], thinkingLevel: 'high' },
      { defaultModel: 'openai/gpt-4o', defaultThinkingLevel: 'medium' },
    ),
    { model: 'deepseek-r1', thinkingLevel: 'high', source: 'bound' },
  )
  assert.deepEqual(
    resolveEffectiveProfileModel(
      { id: 'worker', name: 'Worker' },
      { defaultModel: 'openai/gpt-4o', defaultThinkingLevel: 'low' },
    ),
    { model: 'openai/gpt-4o', thinkingLevel: 'low', source: 'global' },
  )
  assert.deepEqual(resolveEffectiveProfileModel({ id: 'worker', name: 'Worker' }, null), { source: 'unset' })

  const tierCatalog = {
    models: [
      { id: 'faux/omni', provider: 'faux', modelId: 'omni', available: true, thinkingLevels: ['high', 'xhigh', 'max'] },
      { id: 'faux/plain', provider: 'faux', modelId: 'plain', available: true, thinkingLevels: ['off', 'low', 'high'] },
    ],
    modelTiers: [
      {
        id: 'scout',
        model: 'faux/omni',
        thinkingLevel: 'max',
        available: true,
        thinkingLevels: ['high', 'xhigh', 'max'],
      },
      { id: 'reviewer', model: 'faux/omni', available: true, thinkingLevels: ['high', 'xhigh'] },
    ],
    modelThinkingLevels: { 'faux/plain': 'high' },
  }
  assert.deepEqual(
    resolveEffectiveProfileModel(
      { ...mockProfiles[3], model: 'tier/scout', defaultModel: 'tier/scout', thinkingLevel: 'high' },
      null,
      tierCatalog,
    ),
    { model: 'tier/scout', thinkingLevel: 'max', source: 'bound' },
  )
  assert.deepEqual(
    resolveEffectiveProfileModel(
      { id: 'worker', name: 'Worker' },
      { defaultModel: 'tier/scout', defaultThinkingLevel: 'high' },
      tierCatalog,
    ),
    { model: 'tier/scout', thinkingLevel: 'max', source: 'global' },
  )
  assert.deepEqual(
    resolveEffectiveProfileModel(
      { id: 'worker', name: 'Worker' },
      { defaultModel: 'tier/reviewer', defaultThinkingLevel: 'max' },
      tierCatalog,
    ),
    { model: 'tier/reviewer', thinkingLevel: 'xhigh', source: 'global' },
  )
  assert.deepEqual(
    resolveEffectiveProfileModel(
      { id: 'worker', name: 'Worker', model: 'faux/plain', defaultModel: 'faux/plain', thinkingLevel: 'low' },
      null,
      tierCatalog,
    ),
    { model: 'faux/plain', thinkingLevel: 'high', source: 'bound' },
  )
  assert.deepEqual(
    resolveEffectiveProfileModel(
      { ...mockProfiles[3], model: 'tier/scout', defaultModel: 'tier/scout', thinkingLevel: 'high' },
      null,
    ),
    { model: 'tier/scout', thinkingLevel: undefined, source: 'bound' },
  )

  assert.deepEqual(formatProfileLocation({ id: 'x', nodeId: 'gpu-1', cwd: '/srv/app' }), {
    nodeId: 'gpu-1',
    isRemoteNode: true,
    isPinnedNode: true,
    cwd: '/srv/app',
  })
  assert.deepEqual(formatProfileLocation({ id: 'x', nodeId: 'local' }), {
    nodeId: 'local',
    isRemoteNode: false,
    isPinnedNode: true,
    cwd: undefined,
  })
  assert.deepEqual(formatProfileLocation({ id: 'x' }), {
    nodeId: 'local',
    isRemoteNode: false,
    isPinnedNode: false,
    cwd: undefined,
  })

  const workingActivity = summarizeProfileActivity(
    { id: 'coder', name: 'Coder' },
    [makeConv(
      1,
      { title: 'Task 1', profileId: 'coder', cwd: '/tmp', model: 'm', status: 'working', completionSeq: 0 },
    )],
    [],
    enT,
  )
  assert.equal(workingActivity.conversationCount, 1)
  assert.equal(workingActivity.stateKind, 'working')
  assert.equal(workingActivity.stateLabel, 'Running')

  const disabledActivity = summarizeProfileActivity(
    { id: 'herdr-worker', managedByPlugin: 'builtin:herdr' },
    [],
    [makePlugin({ id: 'builtin:herdr', name: 'Herdr', enabled: false })],
    enT,
  )
  assert.equal(disabledActivity.managingPluginDisabled, true)
  assert.equal(disabledActivity.stateKind, 'plugin-disabled')
  assert.equal(disabledActivity.stateLabel, 'Plugin disabled')

  const failedEnabledActivity = summarizeProfileActivity(
    { id: 'herdr-worker', managedByPlugin: 'builtin:herdr' },
    [],
    [
      makePlugin({
        id: 'builtin:herdr',
        name: 'Herdr',
        enabled: true,
        status: 'failed',
        error: { code: 'plugin_dependency_not_enabled', message: 'dep off', stage: 'enable' },
      }),
    ],
    enT,
  )
  assert.equal(failedEnabledActivity.managingPluginDisabled, true)
  assert.equal(failedEnabledActivity.stateKind, 'plugin-disabled')

  const coreAssistant = summarizeProfileActivity(
    { id: 'assistant', name: 'Personal Assistant', managedByPlugin: 'core:profiles' },
    [],
    [],
    enT,
  )
  assert.equal(coreAssistant.managingPluginDisabled, false)
  assert.notEqual(coreAssistant.stateKind, 'plugin-disabled')
})

test('ProfileCard: inherited model, node and cwd, conversation count, bottom-right conversation action with stopPropagation', async () => {
  let selectCalls = 0
  const profileWithNode: Profile = {
    id: 'remote-dev',
    name: '远程研发助手',
    description: '在 GPU 节点运行',
    nodeId: 'gpu-node-1',
    cwd: '/data/workspace/helmx',
    skills: ['helmx-cli'],
  }
  const mounted = await mountWithTestStore(
    e(ProfileCard, {
      profile: profileWithNode,
      defaultModelInfo: { defaultModel: 'anthropic/claude-3-7-sonnet', defaultThinkingLevel: 'high' },
      onSelect: () => { selectCalls++ },
    }),
    {
      conversations: [
        makeConv(11, {
          title: '调试任务',
          profileId: 'remote-dev',
          cwd: '/data/workspace/helmx',
          model: 'anthropic/claude-3-7-sonnet',
          thinkingLevel: 'high',
          status: 'blocked',
          completionSeq: 0,
          unread: true,
          pendingAskCount: 1,
        }),
      ],
    },
  )
  const { container: host, store } = mounted
  try {
    const text = host.textContent ?? ''
    const modelLabel = host.querySelector('.profile-card-pills .profile-card-pill-label')
    const modelSuffix = host.querySelector('.profile-card-pills .profile-card-pill-suffix')
    assert.equal(modelLabel?.textContent, 'claude-3-7-sonnet')
    assert.equal(modelSuffix?.textContent, '· high')
    assert.equal(
      modelLabel?.closest('.badge')?.getAttribute('title'),
      'Inherits global default model: anthropic/claude-3-7-sonnet (thinking level: high)',
    )
    assert.match(text, /Global default/)
    assert.match(text, /gpu-node-1 · \/data\/workspace\/helmx/)
    assert.match(text, /Pending approval/)
    assert.match(text, /Linked to 1 conversations/)
    assert.equal(host.querySelectorAll('[style]').length, 0)
    assert.doesNotMatch(host.innerHTML, EMOJI_REGEX)

    const chatBtn = buttonByText(host, 'Conversation')!
    assert.ok(chatBtn)
    await actClick(chatBtn)
    assert.equal(selectCalls, 0)
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'remote-dev' })
  } finally {
    localStorage.removeItem('helmx:locale')
    await mounted.unmount()
  }
})

test('ProfileCard: long full-path model shows only the short name plus a level suffix; the full path stays in the title', () => {
  const longPathModel = 'openrouter/accounts/fireworks/models/Qwen3-235B-A22B-Instruct-2507'
  const html = renderCardHtml(
    e(ProfileCard, {
      profile: { id: 'architect', name: '架构师', model: longPathModel, thinkingLevel: 'xhigh' },
      onSelect: () => {},
    }),
  )
  assert.match(html, /class="profile-card-pill-label">Qwen3-235B-A22B-Instruct-2507<\/span>/)
  assert.match(html, /class="profile-card-pill-suffix">· xhigh<\/span>/)
  assert.match(html, new RegExp(`title="Bound model: ${longPathModel} \\(thinking level: xhigh\\)"`))
  assert.doesNotMatch(html, />openrouter\/accounts\/fireworks\/models\//)

  const unsetHtml = renderCardHtml(
    e(ProfileCard, { profile: { id: 'plain', name: '普通角色' }, defaultModelInfo: null, onSelect: () => {} }),
  )
  assert.match(unsetHtml, /class="profile-card-pill-label">Follow global default<\/span>/)
})

test('ProfileDetailDrawer: close button uses .btn-icon-sm and shared ModelPickerControl', () => {
  const html = renderHtml(drawerEl({ profile: { ...mockProfiles[3], thinkingLevel: 'xhigh' } }), {
    models: mockModels,
    skills: mockSkills,
  })
  assert.match(html, /btn btn-ghost btn-icon-sm/)
  assert.doesNotMatch(html, /callout callout-warn/)
  assert.match(html, /helmx-model-picker-field/)
  assert.match(html, /helmx-model-picker-trigger/)
  assert.match(html, /composer-model-button/)
})

test('ProfileDetailDrawer: restrict-to-cwd switch renders with localized label and hint', () => {
  const html = renderHtml(
    drawerEl({
      profile: { id: 'restricted-worker', name: '受限工作角色', cwd: '/srv/work', restrictToCwd: true, tags: [] },
    }),
    { models: mockModels, skills: mockSkills },
  )
  assert.match(html, /Restrict to working directory/)
  assert.match(html, /profile-form-restrict-cwd/)
  assert.match(html, /guardrail, not a sandbox/)
  assert.doesNotMatch(html, EMOJI_REGEX)
})

test('ProfileDetailDrawer: same profile.id SSE refresh keeps edits, and typing during async save is never clobbered', async () => {
  const firstGet = deferred<Response>()
  const putGate = deferred<Response>()
  let getCount = 0
  let putCalled = false

  await withFetchStub(
    async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const method = (init?.method ?? 'GET').toUpperCase()
      if (method === 'GET' && url.includes('/api/profiles/custom-worker')) {
        return ++getCount === 1 ? firstGet.promise : new Response(JSON.stringify(mockProfiles[2]), { status: 200 })
      }
      if (method === 'PUT' && url.includes('/api/profiles/custom-worker')) {
        putCalled = true
        return putGate.promise
      }
      return new Response(JSON.stringify({}), { status: 200 })
    },
    async () => {
      const baseProfile: Profile = { ...mockProfiles[2], name: '初始名', system: 'initial sys' }
      const mounted = await mountWithTestStore(drawerEl({ profile: baseProfile }), {
        models: mockModels,
        skills: mockSkills,
      })
      const { container: host } = mounted
      try {
        await act(async () => {
          firstGet.resolve(new Response(JSON.stringify(baseProfile), { status: 200 }))
          await Promise.resolve()
        })
        const nameInput = host.querySelector<HTMLInputElement>('#profile-form-name')!
        await actType(nameInput, '编辑后名称')
        await mounted.rerender(drawerEl({ profile: { ...baseProfile, cwd: '/sse/updated' } }))
        assert.equal(nameInput.value, '编辑后名称')

        await actClick(buttonByText(host, 'Save profile')!)
        assert.equal(putCalled, true)
        await actType(nameInput, '保存途中继续编辑')

        await act(async () => {
          putGate.resolve(new Response(JSON.stringify({ ...baseProfile, name: '编辑后名称' }), { status: 200 }))
          await Promise.resolve()
        })
        assert.equal(nameInput.value, '保存途中继续编辑')
      } finally {
        await mounted.unmount()
      }
    },
  )
})

test('ProfileCenter dual tabs (Profiles | Global templates) and TemplateDetailDrawer SSR render with zero emoji and zero native <select>', () => {
  const sampleTemplates = [
    {
      id: 'code-review',
      label: '深度代码评审',
      prompt: '检查 {{目录@directory}}，重点关注 {{风险?}}',
      model: 'openai/gpt-4o',
      thinkingLevel: 'high',
    },
    { id: 'daily-note', label: '每日总结', prompt: '汇总今日关键进展' },
  ]

  assert.equal(templateIdValid('code-review'), true)
  assert.equal(templateIdValid('new'), false)
  assert.equal(templateIdValid('Bad_ID'), false)
  assert.equal(filterTemplates(sampleTemplates, 'gpt-4o').length, 1)
  assert.ok(
    validateTemplateForm(
      { id: '', label: 'T', prompt: 'P', autoSend: false, model: '', thinkingLevel: '', modelScope: 'nextTurn' },
      true,
      enT,
    ) !== null,
  )
  assert.ok(
    validateTemplateForm(
      {
        id: 'bad-auto',
        label: 'T',
        prompt: 'Check {{topic}}',
        autoSend: true,
        model: '',
        thinkingLevel: '',
        modelScope: 'nextTurn',
      },
      true,
      enT,
    ) !== null,
  )
  assert.deepEqual(
    buildTemplateSavePayload({
      id: ' quick_check ',
      label: ' 快速检查 ',
      prompt: '检查 {{文件@file}}',
      autoSend: false,
      model: 'openai/gpt-4o',
      thinkingLevel: '',
      modelScope: 'nextTurn',
    }),
    { id: 'quick_check', label: '快速检查', prompt: '检查 {{文件@file}}', model: 'openai/gpt-4o', modelScope: 'nextTurn' },
  )
  assert.deepEqual(
    buildTemplateSavePayload({
      id: 'no-model',
      label: '无模型',
      prompt: '纯提示词',
      autoSend: true,
      model: '',
      thinkingLevel: '',
      modelScope: 'session',
    }),
    { id: 'no-model', label: '无模型', prompt: '纯提示词', autoSend: true },
  )

  const zhStoreOpts = {
    locale: 'zh-CN' as const,
    profiles: mockProfiles,
    templates: sampleTemplates,
    models: mockModels,
    primaryTarget: { kind: 'profiles' as const, tab: 'templates' as const },
  }
  const centerHtml = renderHtml(e(ProfileCenter, { inlineDrawer: true }), zhStoreOpts)
  for (const re of [/角色/, /通用模板/, /新建模板/, /深度代码评审/, /code-review/, /2 个变量/, /每日总结/]) {
    assert.match(centerHtml, re)
  }
  assert.doesNotMatch(centerHtml, /<select\b/i)
  assert.doesNotMatch(centerHtml, EMOJI_REGEX)

  const drawerEditHtml = renderHtml(
    e(
      TemplateDetailDrawer,
      { template: sampleTemplates[0]!, isNew: false, open: true, inline: true, onClose: () => {} },
    ),
    zhStoreOpts,
  )
  for (const re of [/深度代码评审/, /删除模板/, /保存模板/, /@directory/]) assert.match(drawerEditHtml, re)
  assert.doesNotMatch(drawerEditHtml, /<select\b/i)
  assert.doesNotMatch(drawerEditHtml, EMOJI_REGEX)

  const drawerNewHtml = renderHtml(
    e(TemplateDetailDrawer, { template: null, isNew: true, open: true, inline: true, onClose: () => {} }),
    { locale: 'en', models: mockModels },
  )
  assert.match(drawerNewHtml, /New global template/)
  assert.match(drawerNewHtml, /Save template/)
  assert.doesNotMatch(drawerNewHtml, /Delete template/)
  assert.doesNotMatch(drawerNewHtml, /<select\b/i)
  assert.doesNotMatch(drawerNewHtml, EMOJI_REGEX)
})

// 5. Profile Activity section, #/overview deep link & honest nodeId display
test('profile-activity-model: honest live counts, priority ordering (needs_attention > running > newest), limit & overview target', () => {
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

  const view = buildProfileActivityView({
    profileId: 'code-reviewer',
    conversations,
    background: new Map(),
    profiles: mockProfiles,
    plugins: [],
    t: enT,
  })
  assert.equal(view.needsAttentionCount, 2)
  assert.equal(view.workingCount, 1)
  assert.equal(view.totalCount, 7)
  assert.equal(view.recentCards.length, 5)
  assert.deepEqual(view.recentCards.map((c) => c.root.id), [3, 4, 2, 5, 6])
  assert.equal(view.recentCards[1]!.automated, true)
  assert.equal(view.recentCards[0]!.automated, false)

  const target = buildProfileOverviewTarget('code-reviewer')
  assert.deepEqual(target, { kind: 'overview', params: { profile: 'code-reviewer', source: 'all' } })
  assert.equal(
    formatLocationHash({ primaryTarget: target, rightFrame: null, activeModal: null }),
    '#/overview?sp.profile=code-reviewer&sp.source=all',
  )
})

test('ProfileDetailDrawer: Activity section renders live counts, navigates to conversation & #/overview with profile filter, and hides on create', async () => {
  const conversations: ConversationSummary[] = [
    makeConv(21, { title: 'Review PR #42', status: 'blocked', pendingAskCount: 1, updatedAt: 300 }),
    makeConv(22, { title: 'Nightly audit', ownedBy: 'helmx', status: 'working', doing: 'Scanning', updatedAt: 400 }),
    makeConv(23, { title: 'Completed check', status: 'done', updatedAt: 200 }),
  ]

  const mounted = await mountWithTestStore(drawerEl({}), {
    locale: 'en',
    profiles: mockProfiles,
    models: mockModels,
    skills: mockSkills,
    conversations,
    primaryTarget: { kind: 'profiles', profileId: 'code-reviewer' },
  })
  const { container: host, store } = mounted
  try {
    const section = host.querySelector('[data-profile-activity="code-reviewer"]')!
    assert.ok(section !== null)
    const text = section.textContent ?? ''
    for (const re of [
      /Activity/,
      /Needs attention 1/,
      /Working 1/,
      /Total 3/,
      /Review PR #42/,
      /Nightly audit/,
      /Automated/,
      /Human/,
    ]) {
      assert.match(text, re)
    }
    assert.doesNotMatch(text, EMOJI_REGEX)

    await actClick(section.querySelector<HTMLButtonElement>('[data-profile-activity-conv-id="21"] .helmx-list-row-trigger')!)
    assert.deepEqual(store.getSnapshot().primaryTarget, { kind: 'conversation', conversationId: 21 })

    await actClick(buttonByText(section, 'View all in Overview')!)
    assert.deepEqual(store.getSnapshot().primaryTarget, {
      kind: 'overview',
      params: { profile: 'code-reviewer', source: 'all' },
    })

    await act(async () => { store.setLocale('zh-CN') })
    const zhText = host.textContent ?? ''
    for (const re of [/近期运行/, /在总览中查看全部/, /需处理 1/, /运行中 1/, /总会话 3/, /继承调用方节点（默认本机）/]) {
      assert.match(zhText, re)
    }
    assert.doesNotMatch(zhText, EMOJI_REGEX)
  } finally {
    localStorage.removeItem('helmx:locale')
    await mounted.unmount()
  }

  assert.doesNotMatch(
    renderHtml(drawerEl({ profile: null, isNew: true }), { profiles: mockProfiles, conversations }),
    /data-profile-activity/,
  )
})

test('ProfileCard: distinguishes unset inherit node vs explicitly pinned local node', () => {
  const inheritHtml = renderCardHtml(e(
    ProfileCard,
    { profile: { id: 'borrowable', name: 'Borrowable' }, onSelect: () => {} },
  ))
  assert.match(inheritHtml, /Inherit node · default working directory/)

  const pinnedLocalHtml = renderCardHtml(
    e(ProfileCard, { profile: { id: 'local-only', name: 'Local Only', nodeId: 'local' }, onSelect: () => {} }),
  )
  assert.match(pinnedLocalHtml, /local · default working directory/)
  assert.doesNotMatch(pinnedLocalHtml, /Inherit node/)
})

test('Direction 9: ProfileDetailDrawer visualizes 4-layer override chain, validates duplicate ID & relative cwd/offline node, and filters settings via toggleable search', async () => {
  localStorage.clear()
  const mounted = await mountWithTestStore(
    drawerEl({
      profile: { id: 'assistant', name: 'Assistant', nodeId: 'gpu-offline', cwd: 'relative/path' },
      isNew: false,
    }),
    {
      locale: 'en',
      models: mockModels,
      skills: mockSkills,
      profiles: [{ id: 'assistant', name: 'Assistant' }, { id: 'existing-id', name: 'Existing' }],
      nodes: [
        { id: 'local', kind: 'local', online: true },
        { id: 'gpu-offline', kind: 'byom', online: false },
      ],
      modelDefaults: { defaultModel: 'openai/gpt-4o', defaultThinkingLevel: 'medium' },
    },
  )
  const { container } = mounted
  try {
    // 1. Override chain strip shows global inheritance + relative cwd & offline node hints
    const text = container.textContent ?? ''
    assert.match(text, /Effective model & override chain/)
    assert.match(text, /openai\/gpt-4o/)
    assert.match(text, /Relative path detected/)
    assert.match(text, /Node "gpu-offline" is currently offline/)

    // 2. Settings search hidden initially (preserving profile-skills invariant), opens on button click
    assert.ok(container.querySelector('.center-drawer-search') === null)
    await actClick(buttonByText(container, 'Search settings')!)
    const searchInput = container.querySelector<HTMLInputElement>('.center-drawer-search .search-box input')!
    await actType(searchInput, 'guardrail')
    assert.ok(container.querySelector('#profile-form-restrict-cwd') !== null)
    assert.ok((container.textContent ?? '').includes('Advanced workspace guardrails'))

    // 3. Duplicate ID check when creating new profile blocks save
    await mounted.rerender(drawerEl({ profile: null, isNew: true }))
    const idInput = container.querySelector<HTMLInputElement>('#profile-form-id')!
    await actType(idInput, 'existing-id')
    assert.match(container.textContent ?? '', /already exists/)
    assert.equal(buttonByText(container, 'Save profile')!.disabled, true)
  } finally {
    localStorage.clear()
    await mounted.unmount()
  }
})
