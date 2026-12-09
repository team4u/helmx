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
import type { OmniboxDomainBuildContext, OmniboxDomainModule } from '../omnibox/domain-module.js'
import { omniboxCenterCommands, omniboxCreateCommand, omniboxPageItem, omniboxSurfaceSpec } from '../omnibox/center-items.js'
import type { OmniboxItem } from '../omnibox/types.js'
import { isHumanSelectableProfile } from '../shell/conversation-status-model.js'

const PROFILES_EMPTY_STATE_LIMIT = 6

function buildProfileCreateCommand(ctx: OmniboxDomainBuildContext, asContext: boolean): OmniboxItem {
  return omniboxCreateCommand(
    {
      id: 'builtin:create-profile',
      surface: 'profiles',
      title: ctx.t('modals.omnibox.cmd.createProfile'),
      crumb: ctx.t('shell.center.profiles'),
      primary: ['New profile', 'Create agent profile', '新建角色'],
      breadcrumb: ['Profiles', '角色'],
      aliases: ['create', 'new', 'add', 'profile', 'agent', 'profiles/new', '新建', '创建', '角色', '智能体'],
      target: { kind: 'profiles', profileId: 'new' },
    },
    asContext,
  )
}

function buildTemplateCreateCommand(ctx: OmniboxDomainBuildContext, asContext: boolean): OmniboxItem {
  return omniboxCreateCommand(
    {
      id: 'builtin:create-prompt-template',
      surface: 'profiles',
      title: ctx.t('modals.omnibox.cmd.createPromptTemplate'),
      crumb: ctx.t('shell.center.profiles'),
      primary: ['New prompt template', 'Create prompt template', '新建通用模板'],
      breadcrumb: ['Profiles', 'Prompt templates', '角色', '模板'],
      aliases: [
        'new template', 'create template', 'add template', 'prompt template', 'profiles/templates/new',
        '新建模板', '创建模板', '提示模板', '通用模板', '模板',
      ],
      target: { kind: 'profiles', tab: 'templates', templateId: 'new' },
    },
    asContext,
  )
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
    omniboxPageItem({
      id: 'builtin:open-profile-editor',
      surface: 'profiles',
      title: t('modals.palette.cmd.openProfiles'),
      icon: 'bot',
      emptyStateVisible: true,
      search: {
        primary: [t('modals.palette.cmd.openProfiles'), 'Profile Center', 'Agents', '智能体角色中心', '角色中心'],
        aliases: ['profile', 'profiles', 'agent', 'agents', '角色', '智能体', '设置'],
        exactTokens: ['profiles'],
      },
      target: { kind: 'profiles' },
    }),
    omniboxPageItem({
      id: 'builtin:open-prompt-templates',
      surface: 'profiles',
      title: templatesPageTitle,
      breadcrumb: [profilesCrumb],
      subtitle: t('modals.omnibox.subtitle.promptTemplates'),
      icon: 'sliders',
      search: {
        primary: [templatesPageTitle, 'Prompt templates', 'Global prompt templates', '通用模板', '提示模板'],
        breadcrumb: [profilesCrumb, 'Profiles', '角色'],
        aliases: [
          'template', 'templates', 'prompt', 'prompts', 'starter', 'profiles/templates',
          '模板', '提示词', '提示模板', '通用模板',
        ],
        exactTokens: ['profiles/templates', 'templates'],
      },
      target: { kind: 'profiles', tab: 'templates' },
    }),
  )

  // Profiles (single-entity dedup: primary = Agent Standby, secondary = Configure Profile)
  for (const profile of profiles) {
    if (!isHumanSelectableProfile(profile, enabledPluginIds)) continue
    const displayName = profile.name?.trim() || profile.id
    const openAgentTitle = t('modals.palette.cmd.openAgent', { name: displayName })
    items.push(
      omniboxPageItem({
        id: `profile:${profile.id}`,
        surface: 'profiles',
        alsoSurfaces: ['agent'],
        kind: 'page',
        title: openAgentTitle,
        ...(displayName !== profile.id ? { subtitle: profile.id } : {}),
        icon: 'bot',
        emptyStateVisible: true,
        affinity: { profileId: profile.id, entityId: profile.id },
        search: {
          primary: [openAgentTitle, displayName, profile.id],
          breadcrumb: [profilesCrumb, 'Profiles', 'Agents', '智能体', '角色'],
          aliases: [
            'agent', 'profile', 'standby', 'new', '智能体', '角色', '待命',
            'setting', 'settings', 'config', 'configuration', '配置', '设置',
            profile.model,
            ...(profile.tags ?? []),
          ],
          exactTokens: [profile.id, displayName],
        },
        target: { kind: 'agent', profileId: profile.id },
        extra: {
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
        },
      }),
    )
  }

  // Global Prompt Templates
  for (const tpl of templates) {
    const summary = summarizeSingleLine(tpl.prompt)
    items.push(
      omniboxPageItem({
        id: `template:${tpl.id}`,
        surface: 'profiles',
        title: tpl.label,
        breadcrumb: [templatesPageTitle],
        ...(summary !== '' ? { subtitle: summary } : {}),
        icon: 'sliders',
        affinity: { entityId: tpl.id },
        search: {
          primary: [tpl.label, tpl.id],
          breadcrumb: [templatesPageTitle, profilesCrumb, 'Prompt templates', '通用模板', '提示模板'],
          aliases: [
            tpl.id, tpl.label, tpl.model, summary,
            'template', 'templates', 'prompt', '模板', '提示模板', '通用模板',
          ],
          exactTokens: [tpl.id, `template:${tpl.id}`],
        },
        target: { kind: 'profiles', tab: 'templates', templateId: tpl.id },
      }),
    )
  }

  return items
}

function describeProfilesSurface(ctx: OmniboxDomainBuildContext) {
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

  return omniboxSurfaceSpec(ctx, 'profiles', {
    label: isTemplatesTab ? ctx.t('modals.omnibox.page.promptTemplates') : ctx.t('shell.center.profiles'),
    icon: 'bot',
    emptyStateItems: curated.slice(0, PROFILES_EMPTY_STATE_LIMIT),
  })
}

export const profilesOmniboxModule: OmniboxDomainModule = {
  id: 'profiles',
  buildPageItems: buildProfilesPageItems,
  ...omniboxCenterCommands('profiles', (ctx, asContext) => [
    buildProfileCreateCommand(ctx, asContext),
    buildTemplateCreateCommand(ctx, asContext),
  ]),
  describeActiveSurface: describeProfilesSurface,
}
