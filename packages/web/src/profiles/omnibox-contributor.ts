/**
 * Profiles & Prompt Templates domain contributor for Omnibox (pure, zero React/DOM deps).
 *
 * Owns:
 * - Profiles center + prompt templates sub-tab
 * - Human-selectable profiles (single-entity dedup: Agent Standby primary, Profile Settings secondary, swaps in Pages / config intent)
 * - Global prompt templates
 * - Create profile & create prompt template commands (context commands when on `profiles`)
 * - Profiles active-surface spec
 */
import { summarizeSingleLine } from '../lib/format.js'
import type { OmniboxActiveSurfaceSpec, OmniboxDomainBuildContext, OmniboxDomainModule } from '../omnibox/domain-module.js'
import { dedupeStrings } from '../omnibox/item-helpers.js'
import type { OmniboxItem } from '../omnibox/types.js'
import { isHumanSelectableProfile } from '../shell/conversation-status-model.js'

const PROFILES_EMPTY_STATE_LIMIT = 6

function buildProfileCreateCommand(
  ctx: OmniboxDomainBuildContext,
  asContext: boolean,
): OmniboxItem {
  const { t } = ctx
  return {
    id: 'builtin:create-profile',
    kind: 'command',
    scope: 'commands',
    group: asContext ? 'context' : 'commands',
    title: t('modals.omnibox.cmd.createProfile'),
    breadcrumb: [t('shell.center.profiles')],
    icon: 'plus',
    emptyStateVisible: asContext,
    affinity: { surfaces: ['profiles'] },
    searchTerms: {
      primary: dedupeStrings([t('modals.omnibox.cmd.createProfile'), 'New profile', 'Create agent profile', '新建角色']),
      breadcrumb: [t('shell.center.profiles'), 'Profiles', '角色'],
      aliases: ['create', 'new', 'add', 'profile', 'agent', 'profiles/new', '新建', '创建', '角色', '智能体'],
    },
    intent: { type: 'navigate', target: { kind: 'profiles', profileId: 'new' } },
  }
}

function buildTemplateCreateCommand(
  ctx: OmniboxDomainBuildContext,
  asContext: boolean,
): OmniboxItem {
  const { t } = ctx
  return {
    id: 'builtin:create-prompt-template',
    kind: 'command',
    scope: 'commands',
    group: asContext ? 'context' : 'commands',
    title: t('modals.omnibox.cmd.createPromptTemplate'),
    breadcrumb: [t('shell.center.profiles')],
    icon: 'plus',
    emptyStateVisible: asContext,
    affinity: { surfaces: ['profiles'] },
    searchTerms: {
      primary: dedupeStrings([
        t('modals.omnibox.cmd.createPromptTemplate'),
        'New prompt template',
        'Create prompt template',
        '新建通用模板',
      ]),
      breadcrumb: [t('shell.center.profiles'), 'Profiles', 'Prompt templates', '角色', '模板'],
      aliases: [
        'new template',
        'create template',
        'add template',
        'prompt template',
        'profiles/templates/new',
        '新建模板',
        '创建模板',
        '提示模板',
        '通用模板',
        '模板',
      ],
    },
    intent: { type: 'navigate', target: { kind: 'profiles', tab: 'templates', templateId: 'new' } },
  }
}

function buildProfilesPageItems(ctx: OmniboxDomainBuildContext): OmniboxItem[] {
  const { profiles, enabledPluginIds, templates, t } = ctx
  const items: OmniboxItem[] = []
  const configureProfileLabel = t('modals.omnibox.action.configureProfile')
  const openAgentActionLabel = t('modals.omnibox.action.openAgent')
  const profilesCrumb = t('shell.center.profiles')
  const templatesPageTitle = t('modals.omnibox.page.promptTemplates')

  // Profiles center + prompt templates sub-tab
  items.push(
    {
      id: 'builtin:open-profile-editor',
      kind: 'setting',
      scope: 'pages',
      group: 'pages',
      title: t('modals.palette.cmd.openProfiles'),
      icon: 'bot',
      emptyStateVisible: true,
      recentEligible: true,
      affinity: { surfaces: ['profiles'] },
      searchTerms: {
        primary: dedupeStrings([t('modals.palette.cmd.openProfiles'), 'Profile Center', 'Agents', '智能体角色中心', '角色中心']),
        aliases: ['profile', 'profiles', 'agent', 'agents', '角色', '智能体', '设置'],
        exactTokens: ['profiles'],
      },
      intent: { type: 'navigate', target: { kind: 'profiles' } },
    },
    {
      id: 'builtin:open-prompt-templates',
      kind: 'setting',
      scope: 'pages',
      group: 'pages',
      title: templatesPageTitle,
      breadcrumb: [profilesCrumb],
      subtitle: t('modals.omnibox.subtitle.promptTemplates'),
      icon: 'sliders',
      emptyStateVisible: false,
      recentEligible: true,
      affinity: { surfaces: ['profiles'] },
      searchTerms: {
        primary: dedupeStrings([
          templatesPageTitle,
          'Prompt templates',
          'Global prompt templates',
          '通用模板',
          '提示模板',
        ]),
        breadcrumb: dedupeStrings([profilesCrumb, 'Profiles', '角色']),
        aliases: [
          'template',
          'templates',
          'prompt',
          'prompts',
          'starter',
          'profiles/templates',
          '模板',
          '提示词',
          '提示模板',
          '通用模板',
        ],
        exactTokens: ['profiles/templates', 'templates'],
      },
      intent: { type: 'navigate', target: { kind: 'profiles', tab: 'templates' } },
    },
  )

  // Profiles (single-entity dedup: primary = Agent Standby, secondary = Configure Profile)
  for (const profile of profiles) {
    if (!isHumanSelectableProfile(profile, enabledPluginIds)) continue
    const displayName = profile.name?.trim() || profile.id
    const openAgentTitle = t('modals.palette.cmd.openAgent', { name: displayName })
    items.push({
      id: `profile:${profile.id}`,
      kind: 'page',
      scope: 'pages',
      group: 'pages',
      title: openAgentTitle,
      ...(displayName !== profile.id ? { subtitle: profile.id } : {}),
      icon: 'bot',
      emptyStateVisible: true,
      recentEligible: true,
      affinity: {
        surfaces: ['profiles', 'agent'],
        profileId: profile.id,
        entityId: profile.id,
      },
      searchTerms: {
        primary: dedupeStrings([openAgentTitle, displayName, profile.id]),
        breadcrumb: dedupeStrings([profilesCrumb, 'Profiles', 'Agents', '智能体', '角色']),
        aliases: dedupeStrings([
          'agent',
          'profile',
          'standby',
          'new',
          '智能体',
          '角色',
          '待命',
          'setting',
          'settings',
          'config',
          'configuration',
          '配置',
          '设置',
          profile.model,
          ...(profile.tags ?? []),
        ]),
        exactTokens: dedupeStrings([profile.id, displayName]),
      },
      intent: { type: 'navigate', target: { kind: 'agent', profileId: profile.id } },
      secondaryAction: {
        label: configureProfileLabel,
        icon: 'sliders',
        intent: { type: 'navigate', target: { kind: 'profiles', profileId: profile.id } },
      },
      settingIntentSwap: {
        swapInPagesScope: true,
        title: displayName,
        subtitle: t('modals.omnibox.subtitle.profileSettings', { id: profile.id }),
        intent: { type: 'navigate', target: { kind: 'profiles', profileId: profile.id } },
        secondaryAction: {
          label: openAgentActionLabel,
          icon: 'message-square',
          intent: { type: 'navigate', target: { kind: 'agent', profileId: profile.id } },
        },
      },
    })
  }

  // Global Prompt Templates
  for (const tpl of templates) {
    const summary = summarizeSingleLine(tpl.prompt)
    items.push({
      id: `template:${tpl.id}`,
      kind: 'setting',
      scope: 'pages',
      group: 'pages',
      title: tpl.label,
      breadcrumb: [templatesPageTitle],
      ...(summary !== '' ? { subtitle: summary } : {}),
      icon: 'sliders',
      emptyStateVisible: false,
      recentEligible: true,
      affinity: {
        surfaces: ['profiles'],
        entityId: tpl.id,
      },
      searchTerms: {
        primary: dedupeStrings([tpl.label, tpl.id]),
        breadcrumb: dedupeStrings([templatesPageTitle, profilesCrumb, 'Prompt templates', '通用模板', '提示模板']),
        aliases: dedupeStrings([
          tpl.id,
          tpl.label,
          tpl.model,
          summary,
          'template',
          'templates',
          'prompt',
          '模板',
          '提示模板',
          '通用模板',
        ]),
        exactTokens: dedupeStrings([tpl.id, `template:${tpl.id}`]),
      },
      intent: { type: 'navigate', target: { kind: 'profiles', tab: 'templates', templateId: tpl.id } },
    })
  }

  return items
}

function describeProfilesSurface(ctx: OmniboxDomainBuildContext): OmniboxActiveSurfaceSpec | null {
  if (ctx.activeSurface.kind !== 'profiles') return null
  const isTemplatesTab = ctx.activeSurface.params?.tab === 'templates'
  const pages = buildProfilesPageItems(ctx)

  const curated: OmniboxItem[] = []
  if (isTemplatesTab) {
    const editorPage = pages.find((item) => item.id === 'builtin:open-profile-editor')
    if (editorPage !== undefined) curated.push(editorPage)
    curated.push(...pages.filter((item) => item.id.startsWith('template:')))
  } else {
    const templatesPage = pages.find((item) => item.id === 'builtin:open-prompt-templates')
    if (templatesPage !== undefined) curated.push(templatesPage)
    curated.push(...pages.filter((item) => item.id.startsWith('profile:')))
    curated.push(...pages.filter((item) => item.id.startsWith('template:')))
  }

  return {
    surface: ctx.activeSurface,
    label: isTemplatesTab ? ctx.t('modals.omnibox.page.promptTemplates') : ctx.t('shell.center.profiles'),
    icon: 'bot',
    sectionOrder: ['pages', 'commands', 'resources', 'conversations', 'messages'],
    emptyStateItems: curated.slice(0, PROFILES_EMPTY_STATE_LIMIT),
  }
}

export const profilesOmniboxModule: OmniboxDomainModule = {
  id: 'profiles',
  buildPageItems: buildProfilesPageItems,
  buildContextCommands: (ctx) =>
    ctx.activeSurface.kind === 'profiles'
      ? [buildProfileCreateCommand(ctx, true), buildTemplateCreateCommand(ctx, true)]
      : [],
  buildCommandItems: (ctx) => [
    buildProfileCreateCommand(ctx, false),
    buildTemplateCreateCommand(ctx, false),
  ],
  describeActiveSurface: describeProfilesSurface,
}
