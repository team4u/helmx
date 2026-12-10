import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test } from 'vitest'
import React, { act } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Profile, SkillSummary } from '@helmx/protocol'
import { ensureHappyDom, typeIntoControl, waitForCondition } from './helpers/dom-harness.js'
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
import {
  buildProfileActivityView,
  buildProfileOverviewTarget,
} from '../src/profiles/profile-detail/profile-activity-model.js'
import { ARCHIVED_TAG } from '../src/conversation/archive-model.js'
import { formatLocationHash } from '../src/lib/url-hash-model.js'
import type { ConversationSummary, NodeInfo, PluginSummary, PluginUiContribution } from '@helmx/protocol/browser'
import type { ModelDescriptor } from '../src/lib/api.js'
import { makeTestStore } from './helpers/store.js'
import { HostStoreProviders } from './helpers/host-store.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { seedPluginClientModule } from '../src/lib/plugin-client.js'
import { groupUiContributions } from '../src/lib/types.js'
import { PROFILE_DETAIL_SECTION_SLOT } from '@helmx/protocol'

ensureHappyDom()

const e = React.createElement
const enT = createWebTranslator('en')

const EMOJI_REGEX = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u

// ---------------------------------------------------------------------------
// Mock profiles and asset fixtures
// ---------------------------------------------------------------------------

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
    skills: undefined, // follows all available skills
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

// ---------------------------------------------------------------------------
// 1. Pure model unit tests
// ---------------------------------------------------------------------------

test('profile-center-model: isSystemProfile classification rules', () => {
  assert.equal(isSystemProfile(mockProfiles[0]), true, 'superagent counts as a system profile')
  assert.equal(isSystemProfile(mockProfiles[1]), true, 'watchdog / isSystem=true counts as a system profile')
  assert.equal(isSystemProfile(mockProfiles[4]), true, 'managedByPlugin counts as a protected system profile')
  assert.equal(isSystemProfile({ id: 'assistant', name: 'Personal Assistant', managedByPlugin: 'core:profiles' }), true, 'core:profiles-managed assistant counts as a system profile')
  assert.equal(isSystemProfile(mockProfiles[2]), false, 'custom-worker is a custom / non-system profile')
  assert.equal(isSystemProfile(mockProfiles[3]), false, 'code-reviewer is a custom profile')
})

test('profile-center-model: base category tabs', () => {
  const baseTabs = buildProfileCategoryTabs(enT)
  assert.deepEqual(baseTabs.map((t) => t.key), ['all', 'system', 'custom'])
})

test('profile-center-model: resolveProfileModel prefers defaultModel and falls back to model', () => {
  assert.equal(resolveProfileModel({ id: 'a', defaultModel: 'm1', model: 'm2' }), 'm1')
  assert.equal(resolveProfileModel({ id: 'b', model: 'm2' }), 'm2')
  assert.equal(resolveProfileModel({ id: 'c' }), undefined)
})

test('profile-center-model: formatShortModelName strips multi-segment path prefixes and keeps the last segment', () => {
  assert.equal(
    formatShortModelName('openrouter/accounts/fireworks/models/deepseek-r1-0528'),
    'deepseek-r1-0528',
  )
  assert.equal(formatShortModelName('anthropic/claude-3-7-sonnet'), 'claude-3-7-sonnet')
  assert.equal(formatShortModelName('tier/scout'), 'tier/scout')
  assert.equal(formatShortModelName('glm-5'), 'glm-5')
  assert.equal(formatShortModelName('provider/'), 'provider/')
  assert.equal(formatShortModelName('  '), undefined)
  assert.equal(formatShortModelName(undefined), undefined)
})

test('profile-center-model: filterProfiles category tab filtering', () => {
  const all = filterProfiles(mockProfiles, { query: '', categoryTab: 'all' })
  assert.equal(all.length, 5)

  const system = filterProfiles(mockProfiles, { query: '', categoryTab: 'system' })
  assert.equal(system.length, 3)
  assert.deepEqual(system.map((p) => p.id), ['superagent', 'watchdog', 'plugin-bot'])

  const custom = filterProfiles(mockProfiles, { query: '', categoryTab: 'custom' })
  assert.equal(custom.length, 2)
  assert.deepEqual(custom.map((p) => p.id), ['custom-worker', 'code-reviewer'])
})

test('profile-center-model: filterProfiles multi-dimension fuzzy search', () => {
  // 1. Match by ID
  const resId = filterProfiles(mockProfiles, { query: 'reviewer', categoryTab: 'all' })
  assert.equal(resId.length, 1)
  assert.equal(resId[0]!.id, 'code-reviewer')

  // 2. Match by name
  const resName = filterProfiles(mockProfiles, { query: '巡检', categoryTab: 'all' })
  assert.equal(resName.length, 1)
  assert.equal(resName[0]!.id, 'watchdog')

  // 3. Match by description
  const resDesc = filterProfiles(mockProfiles, { query: '总控与中枢', categoryTab: 'all' })
  assert.equal(resDesc.length, 1)
  assert.equal(resDesc[0]!.id, 'superagent')

  // 4. Match by tags
  const resTag = filterProfiles(mockProfiles, { query: 'dev', categoryTab: 'all' })
  assert.equal(resTag.length, 1)
  assert.equal(resTag[0]!.id, 'code-reviewer')

  // 5. Match by model / defaultModel
  const resModel = filterProfiles(mockProfiles, { query: 'deepseek', categoryTab: 'all' })
  assert.equal(resModel.length, 1)
  assert.equal(resModel[0]!.id, 'code-reviewer')

  // 6. Match the full system prompt text
  const resSystem = filterProfiles(mockProfiles, { query: '总控编排', categoryTab: 'all' })
  assert.equal(resSystem.length, 1)
  assert.equal(resSystem[0]!.id, 'superagent')

  // 7. Match by skill names
  const resSkills = filterProfiles(mockProfiles, { query: 'git-commit', categoryTab: 'all' })
  assert.equal(resSkills.length, 1)
  assert.equal(resSkills[0]!.id, 'code-reviewer')

  // 8. Search and category intersection gating
  const resCross = filterProfiles(mockProfiles, { query: '自定义专员', categoryTab: 'system' })
  assert.equal(resCross.length, 0, 'searching a custom profile under the system tab must not match')
})

test('profile-center-model: buildProfileCategoryCounts', () => {
  const baseCounts = buildProfileCategoryCounts(mockProfiles)
  assert.deepEqual(baseCounts, {
    all: 5,
    system: 3,
    custom: 2,
  })
})

test('profile-center-model: profileIdValid rule validation', () => {
  assert.equal(profileIdValid('code-reviewer'), true)
  assert.equal(profileIdValid('agent-1'), true)
  assert.equal(profileIdValid(''), false)
  assert.equal(profileIdValid('new'), false, "'new' is reserved for the create drawer route segment")
  assert.equal(profileIdValid('UPPER'), false)
  assert.equal(profileIdValid('with space'), false)
})

// ---------------------------------------------------------------------------
// 2. ProfileCard SSR rendering and zero-emoji assertions
// ---------------------------------------------------------------------------

function renderCardElement(
  props: React.ReactElement,
  uiContributions: PluginUiContribution[] = [],
): React.ReactElement {
  return e(HostStoreProviders, { value: makeTestStore({ uiContributions }) }, props)
}

test('ProfileCard: SSR structure, badges, skill pills and zero emoji', () => {
  // 1. System profile card
  const systemHtml = renderToStaticMarkup(
    renderCardElement(
      e(ProfileCard, {
        profile: mockProfiles[0],
        selected: true,
        onSelect: () => {},
      }),
    ),
  )

  assert.match(systemHtml, /class="[^"]*helmx-select-card[^"]*is-selected[^"]*"/)
  assert.match(systemHtml, /SuperAgent 中枢/)
  assert.match(systemHtml, /superagent/)
  assert.match(systemHtml, /系统全局总控与中枢协调路由/)
  assert.match(systemHtml, /claude-3-7-sonnet/)
  assert.match(systemHtml, /2 skills/)
  assert.match(systemHtml, /系统/) // system lock pill (zh fixture name)
  assert.match(systemHtml, /helmx-select-card-status[\s\S]*?helmx-status-light/, 'ProfileCard renders StatusLight in right-aligned status slot')
  assert.ok(!systemHtml.split('helmx-select-card-status')[0]!.includes('helmx-status-light'), 'ProfileCard keeps StatusLight out of static badges slot')
  assert.match(systemHtml, /helmx-card-footer[\s\S]*btn-xs/, 'ProfileCard footer conversation button must use size="xs"')
  assert.doesNotMatch(systemHtml, /helmx-card-footer[\s\S]*btn-sm/, 'ProfileCard footer must not use size="sm"')
  assert.doesNotMatch(systemHtml, EMOJI_REGEX, 'system profile card output must contain no emoji')

  // 2. Custom profile following all skills
  const customHtml = renderToStaticMarkup(
    renderCardElement(
      e(ProfileCard, {
        profile: mockProfiles[2],
        selected: false,
        onSelect: () => {},
      }),
    ),
  )
  assert.match(customHtml, /自定义专员/)
  assert.match(customHtml, /custom-worker/)
  assert.match(customHtml, /All available skills/)
  assert.doesNotMatch(customHtml, /is-selected/)
  assert.doesNotMatch(customHtml, EMOJI_REGEX, 'Custom card output must contain no emoji')
})

// ---------------------------------------------------------------------------
// 3. ProfileDetailDrawer SSR rendering and form assertions
// ---------------------------------------------------------------------------

test('ProfileDetailDrawer: edit-existing mode rendering and zero emoji', () => {
  const store = makeTestStore({
    models: mockModels,
    skills: mockSkills,
  })

  const html = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(ProfileDetailDrawer, {
        profile: mockProfiles[3], // code-reviewer (custom)
        isNew: false,
        open: true,
        inline: true,
        onClose: () => {},
      }),
    ),
  )

  assert.match(html, /class="[^"]*primary-drawer-content[^"]*"/)
  assert.match(html, /代码审查助手/)
  assert.match(html, /code-reviewer/)
  assert.doesNotMatch(html, /id="profile-form-desc"/, 'non-persisted description textarea must not render in ProfileDetailDrawer')
  assert.match(html, /System prompt \(SYSTEM\.md\)/)
  // The memory section is injected by the builtin:memory slot (absent without plugin contributions; the host hardcodes nothing)
  assert.doesNotMatch(html, /长期记忆 \(MEMORY\.md\)/)
  assert.match(html, /Available skills allowlist/)
  assert.match(html, /Save profile/)
  assert.match(html, /class="btn btn-danger btn-sm"[^>]*>[\s\S]*?Delete profile/, 'custom profiles render the unified danger sm delete button')
  assert.doesNotMatch(html, /text-err/, 'ProfileDetailDrawer delete button no longer uses ghost + text-err')
  assert.doesNotMatch(html, /unconfigured-provider\/unconfigured-model/, 'unconfigured models must never appear in the profile drawer model options')
  assert.doesNotMatch(html, /Unconfigured Model/, 'unconfigured model names must never appear in the profile drawer model options')
  assert.doesNotMatch(html, EMOJI_REGEX, 'edit drawer output must contain no emoji')
})

test('ProfileDetailDrawer: system profiles are protected from deletion', () => {
  const store = makeTestStore({ models: mockModels, skills: mockSkills })

  const html = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(ProfileDetailDrawer, {
        profile: mockProfiles[1], // watchdog (system)
        isNew: false,
        open: true,
        inline: true,
        onClose: () => {},
      }),
    ),
  )

  assert.match(html, /巡检看门狗/)
  assert.match(html, /System/) // system lock pill
  assert.doesNotMatch(html, /Delete profile/, 'built-in system profiles must not show the delete button')
  assert.doesNotMatch(html, EMOJI_REGEX, 'system profile drawer output must contain no emoji')
})

test('ProfileDetailDrawer: create-new mode with editable ID rendering', () => {
  const store = makeTestStore({ models: mockModels, skills: mockSkills })

  const html = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(ProfileDetailDrawer, {
        profile: null,
        isNew: true,
        open: true,
        inline: true,
        onClose: () => {},
      }),
    ),
  )

  assert.match(html, /New agent profile/)
  assert.match(html, /Letters, digits and hyphens/)
  assert.doesNotMatch(html, /Delete profile/, 'create-new drawer must not show the delete button')
  assert.doesNotMatch(html, EMOJI_REGEX, 'create-new drawer output must contain no emoji')
})

test('ProfileDetailDrawer: shared model picker resolves a bound model through its per-model thinking default', async () => {
  const mounted = await mountWithTestStore(
    e(ProfileDetailDrawer, {
      profile: {
        ...mockProfiles[3]!,
        model: 'claude-3-7-sonnet',
        defaultModel: 'claude-3-7-sonnet',
        thinkingLevel: 'low',
      },
      isNew: false,
      open: true,
      inline: true,
      onClose: () => {},
    }),
    {
      models: mockModels,
      modelDefaults: { modelThinkingLevels: { 'claude-3-7-sonnet': 'high' } },
      skills: mockSkills,
    },
  )
  try {
    const trigger = mounted.container.querySelector<HTMLButtonElement>('#profile-form-model')
    assert.ok(trigger)
    assert.match(trigger.textContent ?? '', /claude-3-7-sonnet/)
    assert.match(trigger.textContent ?? '', /· high/)
    assert.doesNotMatch(trigger.textContent ?? '', /· low/)
  } finally {
    await mounted.unmount()
  }
})

test('ProfileDetailDrawer: model binding renders the shared SDK ModelPickerControl (no private thinking row)', () => {
  // Explicitly bound to claude-3-7-sonnet (thinkingLevels: off/low/medium/high):
  // the unified shared picker trigger carries the model (and effective level);
  // thinking chips live inside the picker popover, not a separate segmented row.
  const store = makeTestStore({ models: mockModels, skills: mockSkills })
  const html = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(ProfileDetailDrawer, {
        profile: { ...mockProfiles[3]!, model: 'claude-3-7-sonnet', defaultModel: 'claude-3-7-sonnet' },
        isNew: false,
        open: true,
        inline: true,
        onClose: () => {},
      }),
    ),
  )
  const trigger = /<button[^>]*id="profile-form-model"[^>]*>[\s\S]*?<\/button>/.exec(html)?.[0] ?? ''
  assert.ok(trigger !== '', 'the shared ModelPickerControl trigger button renders (id=profile-form-model)')
  assert.match(trigger, /claude-3-7-sonnet/)
  // The private ThinkingLevelControl segmented row is gone (single shared implementation);
  // basic fields card has zero segmented-control-btn while MarkdownEditor keeps its mode switch.
  const basicFieldsHtml = html.split('System prompt (SYSTEM.md)')[0] ?? ''
  assert.doesNotMatch(basicFieldsHtml, /composer-thinking-row/)
  assert.doesNotMatch(basicFieldsHtml, /segmented-control-btn/)
  assert.match(html, /helmx-md-root--field/)
  assert.doesNotMatch(html, EMOJI_REGEX)

  // Unbound model form: the trigger falls back to the follow-system-default copy
  const unbound = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(ProfileDetailDrawer, {
        profile: { ...mockProfiles[3]!, model: undefined, defaultModel: undefined },
        isNew: false,
        open: true,
        inline: true,
        onClose: () => {},
      }),
    ),
  )
  const unboundBasicHtml = unbound.split('System prompt (SYSTEM.md)')[0] ?? ''
  assert.match(unbound, /Follow system default/)
  assert.doesNotMatch(unboundBasicHtml, /segmented-control-btn/)
})

test('ProfileDetailDrawer: default node binding renders existing values with an unknown-node fallback', () => {
  const mockNodes: NodeInfo[] = [
    { id: 'local', kind: 'local', online: true },
    { id: 'dev-box', kind: 'byom', online: true },
    { id: 'standby-box', kind: 'byom', online: false },
  ]
  const store = makeTestStore({ models: mockModels, skills: mockSkills, nodes: mockNodes })

  // Existing binding: the form echoes the bound node ID
  const bound = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(ProfileDetailDrawer, {
        profile: { ...mockProfiles[3]!, nodeId: 'dev-box' },
        isNew: false,
        open: true,
        inline: true,
        onClose: () => {},
      }),
    ),
  )
  assert.match(bound, /Default node/)
  assert.match(bound, /dev-box/)

  // Unknown existing value (node deregistered): an unknown-node fallback entry is added — no value loss, no error
  const unknown = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(ProfileDetailDrawer, {
        profile: { ...mockProfiles[3]!, nodeId: 'ghost-node' },
        isNew: false,
        open: true,
        inline: true,
        onClose: () => {},
      }),
    ),
  )
  assert.match(unknown, /ghost-node \(unknown node\)/)

  // Unbound: the first entry is the empty option meaning unbound (local machine)
  const unboundNode = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(ProfileDetailDrawer, {
        profile: mockProfiles[3],
        isNew: false,
        open: true,
        inline: true,
        onClose: () => {},
      }),
    ),
  )
  assert.match(unboundNode, /Inherit caller node \(defaults to local\)/)
  assert.match(unboundNode, /Unset inherits the caller/)
  assert.doesNotMatch(unboundNode, /Unknown node/)
  assert.doesNotMatch(bound, EMOJI_REGEX, 'bound-node drawer output must contain no emoji')
  assert.doesNotMatch(unknown, EMOJI_REGEX, 'unknown-node fallback output must contain no emoji')
  assert.doesNotMatch(unboundNode, EMOJI_REGEX, 'unbound-node drawer output must contain no emoji')
})

// ---------------------------------------------------------------------------
// 4. ProfileCenter primary full-screen center SSR rendering tests
// ---------------------------------------------------------------------------

test('ProfileCenter: top bar, search bar, card grid and zero emoji', () => {
  const store = makeTestStore({
    profiles: mockProfiles,
    models: mockModels,
    skills: mockSkills,
    primaryTarget: { kind: 'profiles' },
  })

  const html = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(ProfileCenter, {
        isSplit: false,
        inlineDrawer: true,
      }),
    ),
  )

  // 1. Top bar essentials
  assert.match(html, /data-view="profile-center"/)
  assert.match(html, /Agent Profile Center/)
  assert.match(html, /New profile/)

  // 2. Toolbar search and base category tabs
  assert.match(html, /Search profile name, ID, model, tags or skills…/)
  assert.match(html, /All/)
  assert.match(html, /Built-in/)
  assert.match(html, /Custom/)

  // 3. Card grid flow
  assert.match(html, /SuperAgent 中枢/)
  assert.match(html, /巡检看门狗/)
  assert.match(html, /自定义专员/)
  assert.match(html, /代码审查助手/)

  assert.doesNotMatch(html, EMOJI_REGEX, 'ProfileCenter output must contain no emoji anywhere')
})

test('ProfileCenter: empty-state rendering', () => {
  const store = makeTestStore({
    profiles: [],
    primaryTarget: { kind: 'profiles' },
  })

  const html = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(ProfileCenter, {
        isSplit: true,
        inlineDrawer: true,
      }),
    ),
  )

  assert.match(html, /screen-pane is-split/)
  assert.match(html, /btn-primary/)
  assert.match(html, /No matching profiles/)
  assert.match(html, /Try adjusting the search keywords or switching category tabs/)
  assert.doesNotMatch(html, EMOJI_REGEX, 'empty state output must contain no emoji')
})

test('ProfileCenter: zh-CN locale renders the localized center copy', () => {
  const store = makeTestStore({
    locale: 'zh-CN',
    profiles: mockProfiles,
    models: mockModels,
    skills: mockSkills,
    primaryTarget: { kind: 'profiles' },
  })

  const html = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(ProfileCenter, {
        isSplit: false,
        inlineDrawer: true,
      }),
    ),
  )

  assert.match(html, /智能体角色中心/)
  assert.match(html, /新建角色/)
  assert.match(html, /搜索角色名称、ID、模型、标签或技能…/)
  assert.match(html, /aria-label="角色分类筛选"/)
  assert.match(html, /全部/)
  assert.match(html, /自定义/)
  assert.match(html, /绑定模型：claude-3-7-sonnet/)
  assert.match(html, /技能配置：2 个技能/)
  assert.match(html, /暂无关联会话/)
  assert.match(html, /个技能/)
  assert.match(html, /对话/)
  assert.doesNotMatch(html, /Agent Profile Center/)
  assert.doesNotMatch(html, /New profile/)
  assert.doesNotMatch(html, EMOJI_REGEX, 'zh-CN ProfileCenter output must contain no emoji')
})

test('ProfileCard: locale switches en -> zh-CN -> en immediately via setLocale', async () => {
  const mounted = await mountWithTestStore(
    React.createElement(ProfileCard, { profile: mockProfiles[0], onSelect: () => {} }),
    { locale: 'en' },
  )
  const { container: host, store } = mounted
  try {
    assert.match(host.textContent ?? '', /2 skills/)
    assert.match(host.textContent ?? '', /System/)

    await act(async () => {
      store.setLocale('zh-CN')
    })
    assert.match(host.textContent ?? '', /2 个技能/)
    assert.match(host.textContent ?? '', /系统/)
    assert.doesNotMatch(host.textContent ?? '', /System/)

    await act(async () => {
      store.setLocale('en')
    })
    assert.match(host.textContent ?? '', /2 skills/)
    assert.match(host.textContent ?? '', /System/)
  } finally {
    localStorage.removeItem('helmx:locale')
    await mounted.unmount()
  }
})

// ---------------------------------------------------------------------------
// builtin:memory slot injection (the ProfileDetailDrawer host hardcodes no memory business logic)
// ---------------------------------------------------------------------------

test('ProfileDetailDrawer: renders the builtin:memory injected section through PluginSlot', () => {
  function ProfileMemorySectionProbe(props: { profileId: string; isNew: boolean; disabled: boolean }) {
    return React.createElement(
      'section',
      { className: 'section-flat', 'data-probe': 'memory' },
      React.createElement('span', null, `长期记忆 (${props.profileId})`),
      props.isNew ? '请先创建角色' : '启用长期记忆',
    )
  }
  seedPluginClientModule('builtin:memory', 'index.tsx', { ProfileMemorySection: ProfileMemorySectionProbe })

  const store = makeTestStore({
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

  const html = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(ProfileDetailDrawer, {
        profile: mockProfiles[3], // code-reviewer (custom)
        isNew: false,
        open: true,
        inline: true,
        onClose: () => {},
      }),
    ),
  )
  assert.match(html, /data-probe="memory"/, 'the memory plugin slot must render through PluginSlot')
  assert.match(html, /长期记忆 \(code-reviewer\)/, 'the slot receives the profileId prop (zh fixture text)')
  assert.match(html, /启用长期记忆/, 'slot content actually renders (not the fallback)')
})

test('ProfileDetailDrawer: no memory section without plugin contributions (host hardcodes nothing)', () => {
  const store = makeTestStore({ models: mockModels, skills: mockSkills })
  const html = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(ProfileDetailDrawer, {
        profile: mockProfiles[3],
        isNew: false,
        open: true,
        inline: true,
        onClose: () => {},
      }),
    ),
  )
  assert.doesNotMatch(html, /长期记忆/, 'no memory section may appear without plugin contributions')
})

test('profile-center-model: effective model / global inheritance, node cwd and activity summary', () => {
  const bound = resolveEffectiveProfileModel(
    { ...mockProfiles[3], thinkingLevel: 'high' },
    { defaultModel: 'openai/gpt-4o', defaultThinkingLevel: 'medium' },
  )
  assert.deepEqual(bound, { model: 'deepseek-r1', thinkingLevel: 'high', source: 'bound' })

  const inherited = resolveEffectiveProfileModel(
    { id: 'worker', name: 'Worker' },
    { defaultModel: 'openai/gpt-4o', defaultThinkingLevel: 'low' },
  )
  assert.deepEqual(inherited, { model: 'openai/gpt-4o', thinkingLevel: 'low', source: 'global' })

  const unset = resolveEffectiveProfileModel({ id: 'worker', name: 'Worker' }, null)
  assert.deepEqual(unset, { source: 'unset' })

  // Tier bindings mirror the kernel's default chain: the tier's own preset outranks the
  // Profile/global level saved beside it and converges (clamps) to the target's levels.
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
  // A tier without a preset keeps the configured level, converged like the kernel clamps it.
  assert.deepEqual(
    resolveEffectiveProfileModel({ id: 'worker', name: 'Worker' }, { defaultModel: 'tier/reviewer', defaultThinkingLevel: 'max' }, tierCatalog),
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
  // Without the catalog a tier's preset is unknown and outranks the configured level, so the
  // level stays hidden rather than displaying a value the kernel may not run.
  assert.deepEqual(
    resolveEffectiveProfileModel({ ...mockProfiles[3], model: 'tier/scout', defaultModel: 'tier/scout', thinkingLevel: 'high' }, null),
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
    [
      {
        id: 1,
        title: 'Task 1',
        profileId: 'coder',
        tags: [],
        cwd: '/tmp',
        model: 'm',
        thinkingLevel: '',
        status: 'working',
        stateChangeSeq: 1,
        completionSeq: 0,
        unread: false,
        pinned: false,
        pendingAskCount: 0,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
    [],
    enT,
  )
  assert.equal(workingActivity.conversationCount, 1)
  assert.equal(workingActivity.stateKind, 'working')
  assert.equal(workingActivity.stateLabel, 'Running')

  const disabledActivity = summarizeProfileActivity(
    { id: 'herdr-worker', managedByPlugin: 'builtin:herdr' },
    [],
    [
      {
        id: 'builtin:herdr',
        name: 'Herdr',
        enabled: false,
        tools: [],
        actions: [],
        hooks: [],
      },
    ],
    enT,
  )
  assert.equal(disabledActivity.managingPluginDisabled, true)
  assert.equal(disabledActivity.stateKind, 'plugin-disabled')
  assert.equal(disabledActivity.stateLabel, 'Plugin disabled')

  // enabled=true 但 status=failed 同样视为托管插件未活跃
  const failedEnabledActivity = summarizeProfileActivity(
    { id: 'herdr-worker', managedByPlugin: 'builtin:herdr' },
    [],
    [
      {
        id: 'builtin:herdr',
        name: 'Herdr',
        enabled: true,
        status: 'failed',
        error: { code: 'plugin_dependency_not_enabled', message: 'dep off', stage: 'enable' },
        tools: [],
        actions: [],
        hooks: [],
      },
    ],
    enT,
  )
  assert.equal(failedEnabledActivity.managingPluginDisabled, true)
  assert.equal(failedEnabledActivity.stateKind, 'plugin-disabled')

  // core:profiles 由内核常驻托管，即使 plugins 为空也始终可见且不报 plugin-disabled
  const coreAssistantActivity = summarizeProfileActivity(
    { id: 'assistant', name: 'Personal Assistant', managedByPlugin: 'core:profiles' },
    [],
    [],
    enT,
  )
  assert.equal(coreAssistantActivity.managingPluginDisabled, false)
  assert.notEqual(coreAssistantActivity.stateKind, 'plugin-disabled')
})

test('ProfileCard: inherited model, node and cwd, conversation count, bottom-right conversation action with stopPropagation', async () => {
  const { act } = await import('react')
  const ReactDOMClient = await import('react-dom/client')
  const openedTargets: unknown[] = []
  let selectCalls = 0

  const profileWithNode: Profile = {
    id: 'remote-dev',
    name: '远程研发助手',
    description: '在 GPU 节点运行',
    nodeId: 'gpu-node-1',
    cwd: '/data/workspace/helmx',
    skills: ['helmx-cli'],
  }

  const store = makeTestStore({
    conversations: [
      {
        id: 11,
        title: '调试任务',
        profileId: 'remote-dev',
        tags: [],
        cwd: '/data/workspace/helmx',
        model: 'anthropic/claude-3-7-sonnet',
        thinkingLevel: 'high',
        status: 'blocked',
        stateChangeSeq: 1,
        completionSeq: 0,
        unread: true,
        pinned: false,
        pendingAskCount: 1,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  })

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)

  try {
    await act(async () => {
      root.render(
        e(
          HostStoreProviders,
          { value: store },
          e(ProfileCard, {
            profile: profileWithNode,
            // 按生产接线显式传入全局默认模型（ProfileCenter 经 /api/models/default 获取后下发）
            defaultModelInfo: { defaultModel: 'anthropic/claude-3-7-sonnet', defaultThinkingLevel: 'high' },
            onSelect: () => {
              selectCalls++
            },
          }),
        ),
      )
    })

    const text = host.textContent ?? ''
    const modelLabel = host.querySelector('.profile-card-pills .profile-card-pill-label')
    const modelSuffix = host.querySelector('.profile-card-pills .profile-card-pill-suffix')
    const modelPill = modelLabel?.closest('.badge')
    assert.equal(modelLabel?.textContent, 'claude-3-7-sonnet')
    assert.equal(modelSuffix?.textContent, '· high')
    assert.equal(
      modelPill?.getAttribute('title'),
      'Inherits global default model: anthropic/claude-3-7-sonnet (thinking level: high)',
    )
    assert.match(text, /Global default/)
    assert.match(text, /gpu-node-1 · \/data\/workspace\/helmx/)
    assert.match(text, /Pending approval/)
    assert.match(text, /Linked to 1 conversations/)
    assert.equal(host.querySelectorAll('[style]').length, 0, 'ProfileCard must keep zero inline styles')
    assert.doesNotMatch(host.innerHTML, EMOJI_REGEX, 'ProfileCard must contain no emoji')

    const chatBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Conversation'),
    )
    assert.ok(chatBtn, 'ProfileCard must render the bottom-right conversation button')
    await act(async () => {
      chatBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    })
    assert.equal(selectCalls, 0, 'clicking the conversation button must stopPropagation without selecting the card')
    assert.deepEqual(store.getPrimaryTarget(), { kind: 'agent', profileId: 'remote-dev' })
  } finally {
    localStorage.removeItem('helmx:locale')
    await act(async () => {
      root.unmount()
    })
    host.remove()
  }
})

test('ProfileCard: long full-path model shows only the short name plus a level suffix; the full path stays in the title', () => {
  const longPathModel = 'openrouter/accounts/fireworks/models/Qwen3-235B-A22B-Instruct-2507'
  const html = renderToStaticMarkup(
    renderCardElement(
      e(ProfileCard, {
        profile: {
          id: 'architect',
          name: '架构师',
          model: longPathModel,
          thinkingLevel: 'xhigh',
        },
        onSelect: () => {},
      }),
    ),
  )
  assert.match(html, /class="profile-card-pill-label">Qwen3-235B-A22B-Instruct-2507<\/span>/)
  assert.match(html, /class="profile-card-pill-suffix">· xhigh<\/span>/)
  assert.match(html, new RegExp(`title="Bound model: ${longPathModel} \\(thinking level: xhigh\\)"`))
  assert.doesNotMatch(html, />openrouter\/accounts\/fireworks\/models\//)

  // No bound model and no global default: show the follow-global-default pill
  const unsetHtml = renderToStaticMarkup(
    renderCardElement(
      e(ProfileCard, {
        profile: { id: 'plain', name: '普通角色' },
        defaultModelInfo: null,
        onSelect: () => {},
      }),
    ),
  )
  assert.match(unsetHtml, /class="profile-card-pill-label">Follow global default<\/span>/)
})

test('ProfileDetailDrawer: close button uses .btn-icon-sm and shared ModelPickerControl', () => {
  const store = makeTestStore({ models: mockModels, skills: mockSkills })
  const html = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(ProfileDetailDrawer, {
        profile: { ...mockProfiles[3], thinkingLevel: 'xhigh' },
        isNew: false,
        open: true,
        inline: true,
        onClose: () => {},
      }),
    ),
  )
  assert.match(html, /btn btn-ghost btn-icon-sm/, 'the close button must use the fixed-size .btn-icon-sm')
  // 思考档位不再有独立提示行：统一进共享 ModelPickerControl（不支持档位由选择器收敛，无 callout）
  assert.doesNotMatch(html, /callout callout-warn/, 'the private thinking-level hint row is gone (unified picker)')
  assert.match(html, /helmx-model-picker-field/, 'ModelPickerControl renders in field variant inside forms')
  assert.match(html, /helmx-model-picker-trigger/, 'field variant uses bordered trigger')
  assert.match(html, /composer-model-button/, 'the shared ModelPickerControl trigger renders')
})

test('ProfileDetailDrawer: restrict-to-cwd switch renders with localized label and hint', () => {
  const store = makeTestStore({ models: mockModels, skills: mockSkills })
  const profile: Profile = {
    id: 'restricted-worker',
    name: '受限工作角色',
    cwd: '/srv/work',
    restrictToCwd: true,
    tags: [],
  }
  const html = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: store },
      e(ProfileDetailDrawer, { profile, isNew: false, open: true, inline: true, onClose: () => {} }),
    ),
  )
  assert.match(html, /Restrict to working directory/)
  assert.match(html, /profile-form-restrict-cwd/)
  assert.match(html, /guardrail, not a sandbox/, 'the guardrail-not-sandbox hint keeps the honesty wording')
  assert.doesNotMatch(html, EMOJI_REGEX)
})

test('ProfileDetailDrawer: same profile.id SSE refresh keeps edits, and typing during async save is never clobbered', async () => {
  const { act } = await import('react')
  const ReactDOMClient = await import('react-dom/client')
  const originalFetch = globalThis.fetch
  let resolvePut!: (res: Response) => void
  const putStarted = new Promise<void>((r) => {
    void r
  })
  void putStarted

  let resolveFirstGet!: (res: Response) => void
  let getCount = 0
  let putCalled = false

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString()
    const method = (init?.method ?? 'GET').toUpperCase()
    if (method === 'GET' && url.includes('/api/profiles/custom-worker')) {
      getCount += 1
      if (getCount === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirstGet = resolve
        })
      }
      return new Response(JSON.stringify(mockProfiles[2]!), { status: 200 })
    }
    if (method === 'PUT' && url.includes('/api/profiles/custom-worker')) {
      putCalled = true
      return new Promise<Response>((resolve) => {
        resolvePut = resolve
      })
    }
    return new Response(JSON.stringify({}), { status: 200 })
  }) as typeof fetch

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = ReactDOMClient.createRoot(host)
  try {
    const baseProfile: Profile = {
      ...mockProfiles[2]!,
      name: '初始名',
      system: 'initial sys',
    }
    await act(async () => {
      root.render(
        e(
          HostStoreProviders,
          { value: makeTestStore({ models: mockModels, skills: mockSkills }) },
          e(ProfileDetailDrawer, {
            profile: baseProfile,
            isNew: false,
            open: true,
            inline: true,
            onClose: () => {},
          }),
        ),
      )
    })

    // Resolve initial GET with server detail
    await act(async () => {
      resolveFirstGet(new Response(JSON.stringify(baseProfile), { status: 200 }))
      await Promise.resolve()
    })

    const nameInput = host.querySelector<HTMLInputElement>('#profile-form-name')!
    assert.ok(nameInput)
    await act(async () => {
      typeIntoControl(nameInput, '编辑后名称')
    })

    // Re-render with a fresh object reference for the SAME profile.id -> edits stay intact
    await act(async () => {
      root.render(
        e(
          HostStoreProviders,
          { value: makeTestStore({ models: mockModels, skills: mockSkills }) },
          e(ProfileDetailDrawer, {
            profile: { ...baseProfile, cwd: '/sse/updated' },
            isNew: false,
            open: true,
            inline: true,
            onClose: () => {},
          }),
        ),
      )
    })
    assert.equal(nameInput.value, '编辑后名称', 'same profile.id SSE refresh must not wipe unsaved edits')

    // Click save -> edit name WHILE PUT is in flight -> resolve PUT -> typed edit survives!
    const saveBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('Save profile'),
    )!
    assert.ok(saveBtn)
    await act(async () => {
      saveBtn.click()
    })
    assert.equal(putCalled, true)

    await act(async () => {
      typeIntoControl(nameInput, '保存途中继续编辑')
    })

    await act(async () => {
      resolvePut(
        new Response(JSON.stringify({ ...baseProfile, name: '编辑后名称' }), { status: 200 }),
      )
      await Promise.resolve()
    })
    assert.equal(
      nameInput.value,
      '保存途中继续编辑',
      'handleSave completion must not clobber edits made while save was in flight',
    )
  } finally {
    globalThis.fetch = originalFetch
    await act(async () => {
      root.unmount()
    })
    host.remove()
  }
})

test('ProfileCenter dual tabs (Profiles | Global templates) and TemplateDetailDrawer SSR render with zero emoji and zero native <select>', async () => {
  const { TemplateDetailDrawer } = await import('../src/profiles/TemplateDetailDrawer.js')
  const {
    buildTemplateSavePayload,
    filterTemplates,
    templateIdValid,
    validateTemplateForm,
  } = await import('../src/profiles/template-form-model.js')

  const sampleTemplates = [
    {
      id: 'code-review',
      label: '深度代码评审',
      prompt: '检查 {{目录@directory}}，重点关注 {{风险?}}',
      model: 'openai/gpt-4o',
      thinkingLevel: 'high',
    },
    {
      id: 'daily-note',
      label: '每日总结',
      prompt: '汇总今日关键进展',
    },
  ]

  // Pure model checks
  assert.equal(templateIdValid('code-review'), true)
  assert.equal(templateIdValid('new'), false, 'reserved create segment "new" must be rejected')
  assert.equal(templateIdValid('Bad_ID'), false)
  assert.equal(filterTemplates(sampleTemplates, 'gpt-4o').length, 1)
  assert.equal(
    validateTemplateForm({ id: '', label: 'T', prompt: 'P', autoSend: false, model: '', thinkingLevel: '', modelScope: 'nextTurn' }, true, enT) !== null,
    true,
  )
  assert.equal(
    validateTemplateForm({ id: 'bad-auto', label: 'T', prompt: 'Check {{topic}}', autoSend: true, model: '', thinkingLevel: '', modelScope: 'nextTurn' }, true, enT) !== null,
    true,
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

  // ProfileCenter rendered on Templates tab (zh-CN)
  const templatesStore = makeTestStore({
    locale: 'zh-CN',
    profiles: mockProfiles,
    templates: sampleTemplates,
    models: mockModels,
    primaryTarget: { kind: 'profiles', tab: 'templates' },
  })
  const centerHtml = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: templatesStore },
      e(ProfileCenter, { inlineDrawer: true }),
    ),
  )
  assert.match(centerHtml, /角色/)
  assert.match(centerHtml, /通用模板/)
  assert.match(centerHtml, /新建模板/)
  assert.match(centerHtml, /深度代码评审/)
  assert.match(centerHtml, /code-review/)
  assert.match(centerHtml, /2 个变量/)
  assert.match(centerHtml, /每日总结/)
  assert.doesNotMatch(centerHtml, /<select\b/i, 'zero native <select>')
  assert.doesNotMatch(centerHtml, EMOJI_REGEX, 'zero emoji')

  // TemplateDetailDrawer create & edit SSR
  const drawerEditHtml = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: templatesStore },
      e(TemplateDetailDrawer, {
        template: sampleTemplates[0]!,
        isNew: false,
        open: true,
        inline: true,
        onClose: () => {},
      }),
    ),
  )
  assert.match(drawerEditHtml, /深度代码评审/)
  assert.match(drawerEditHtml, /删除模板/)
  assert.match(drawerEditHtml, /保存模板/)
  assert.match(drawerEditHtml, /@directory/)
  assert.doesNotMatch(drawerEditHtml, /<select\b/i)
  assert.doesNotMatch(drawerEditHtml, EMOJI_REGEX)

  const drawerNewHtml = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: makeTestStore({ locale: 'en', models: mockModels }) },
      e(TemplateDetailDrawer, {
        template: null,
        isNew: true,
        open: true,
        inline: true,
        onClose: () => {},
      }),
    ),
  )
  assert.match(drawerNewHtml, /New global template/)
  assert.match(drawerNewHtml, /Save template/)
  assert.doesNotMatch(drawerNewHtml, /Delete template/)
  assert.doesNotMatch(drawerNewHtml, /<select\b/i)
  assert.doesNotMatch(drawerNewHtml, EMOJI_REGEX)
})

// ---------------------------------------------------------------------------
// 5. Profile Activity section, #/overview deep link & honest nodeId display
// ---------------------------------------------------------------------------

function makeConv(id: number, overrides: Partial<ConversationSummary> = {}): ConversationSummary {
  return {
    id,
    title: `Conversation #${id}`,
    profileId: 'code-reviewer',
    ownedBy: 'human',
    tags: [],
    cwd: '/w',
    model: 'deepseek-r1',
    thinkingLevel: '',
    status: 'done',
    stateChangeSeq: 1,
    completionSeq: 1,
    unread: false,
    pinned: false,
    pendingAskCount: 0,
    createdAt: 1_000 + id * 10,
    updatedAt: 1_000 + id * 10,
    ...overrides,
  }
}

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

  assert.equal(view.needsAttentionCount, 2, 'blocked (#3) + error (#4)')
  assert.equal(view.workingCount, 1, 'working (#2)')
  assert.equal(view.totalCount, 7, 'non-archived root conversations for code-reviewer (excludes child #8, archived #9, other profile #10)')
  assert.equal(view.recentCards.length, 5, 'capped at default limit 5')
  assert.deepEqual(
    view.recentCards.map((c) => c.root.id),
    [3, 4, 2, 5, 6],
    'prioritizes needs_attention (newest first), then running, then newest remaining',
  )
  assert.equal(view.recentCards[1]!.automated, true)
  assert.equal(view.recentCards[0]!.automated, false)

  const target = buildProfileOverviewTarget('code-reviewer')
  assert.deepEqual(target, { kind: 'overview', params: { profile: 'code-reviewer', source: 'all' } })
  const hash = formatLocationHash({ primaryTarget: target, rightFrame: null, activeModal: null })
  assert.equal(hash, '#/overview?sp.profile=code-reviewer&sp.source=all')
})

test('ProfileDetailDrawer: Activity section renders live counts, navigates to conversation & #/overview with profile filter, and hides on create', async () => {
  const conversations: ConversationSummary[] = [
    makeConv(21, { title: 'Review PR #42', status: 'blocked', pendingAskCount: 1, updatedAt: 300 }),
    makeConv(22, { title: 'Nightly audit', ownedBy: 'helmx', status: 'working', doing: 'Scanning', updatedAt: 400 }),
    makeConv(23, { title: 'Completed check', status: 'done', updatedAt: 200 }),
  ]

  const mounted = await mountWithTestStore(
    e(ProfileDetailDrawer, {
      profile: mockProfiles[3]!, // code-reviewer
      isNew: false,
      open: true,
      inline: true,
      onClose: () => {},
    }),
    {
      locale: 'en',
      profiles: mockProfiles,
      models: mockModels,
      skills: mockSkills,
      conversations,
      primaryTarget: { kind: 'profiles', profileId: 'code-reviewer' },
    },
  )
  const { container: host, store } = mounted
  try {
    const section = host.querySelector('[data-profile-activity="code-reviewer"]')
    assert.ok(section !== null, 'Activity section renders in edit mode')
    const text = section.textContent ?? ''
    assert.match(text, /Activity/)
    assert.match(text, /Needs attention 1/)
    assert.match(text, /Working 1/)
    assert.match(text, /Total 3/)
    assert.match(text, /Review PR #42/)
    assert.match(text, /Nightly audit/)
    assert.match(text, /Automated/)
    assert.match(text, /Human/)
    assert.doesNotMatch(text, EMOJI_REGEX, 'Activity section must contain no emoji')

    // Click conversation row -> navigates via store openTarget to conversation
    const convBtn = section.querySelector<HTMLButtonElement>(
      '[data-profile-activity-conv-id="21"] .helmx-list-row-trigger',
    )
    assert.ok(convBtn !== null)
    await act(async () => {
      convBtn.click()
    })
    assert.deepEqual(store.getSnapshot().primaryTarget, { kind: 'conversation', conversationId: 21 })

    // Click "View all in Overview" -> navigates via single Hash model to #/overview with profile filter
    const viewAllBtn = [...section.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      (b.textContent ?? '').includes('View all in Overview'),
    )
    assert.ok(viewAllBtn !== undefined)
    await act(async () => {
      viewAllBtn.click()
    })
    assert.deepEqual(store.getSnapshot().primaryTarget, {
      kind: 'overview',
      params: { profile: 'code-reviewer', source: 'all' },
    })

    // Switch to zh-CN and verify localized Activity + inherit node copy
    await act(async () => {
      store.setLocale('zh-CN')
    })
    const zhText = host.textContent ?? ''
    assert.match(zhText, /近期运行/)
    assert.match(zhText, /在总览中查看全部/)
    assert.match(zhText, /需处理 1/)
    assert.match(zhText, /运行中 1/)
    assert.match(zhText, /总会话 3/)
    assert.match(zhText, /继承调用方节点（默认本机）/)
    assert.doesNotMatch(zhText, EMOJI_REGEX)
  } finally {
    localStorage.removeItem('helmx:locale')
    await mounted.unmount()
  }

  // Create mode omits Activity section (zero clutter)
  const createHtml = renderToStaticMarkup(
    e(
      HostStoreProviders,
      { value: makeTestStore({ profiles: mockProfiles, conversations }) },
      e(ProfileDetailDrawer, {
        profile: null,
        isNew: true,
        open: true,
        inline: true,
        onClose: () => {},
      }),
    ),
  )
  assert.doesNotMatch(createHtml, /data-profile-activity/, 'create mode must omit Activity section')
})

test('ProfileCard: distinguishes unset inherit node vs explicitly pinned local node', () => {
  const inheritHtml = renderToStaticMarkup(
    renderCardElement(
      e(ProfileCard, {
        profile: { id: 'borrowable', name: 'Borrowable' },
        onSelect: () => {},
      }),
    ),
  )
  assert.match(inheritHtml, /Inherit node · default working directory/)

  const pinnedLocalHtml = renderToStaticMarkup(
    renderCardElement(
      e(ProfileCard, {
        profile: { id: 'local-only', name: 'Local Only', nodeId: 'local' },
        onSelect: () => {},
      }),
    ),
  )
  assert.match(pinnedLocalHtml, /local · default working directory/)
  assert.doesNotMatch(pinnedLocalHtml, /Inherit node/)
})
