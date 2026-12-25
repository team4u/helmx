import { summarizeSingleLine } from '../lib/format.js'
import type { OmniboxDomainBuildContext } from '../omnibox/domain-module.js'
import { defineOmniboxContributor, omniboxCenterCommands, omniboxCreateCommand, omniboxPageItem, omniboxSurfaceSpec } from '../omnibox/center-items.js'
import type { OmniboxItem } from '../omnibox/types.js'
import { isHumanSelectableProfile } from '../shell/conversation-status-model.js'

function buildProfilesPageItems({ profiles, enabledPluginIds, templates, displayModel, t }: OmniboxDomainBuildContext): OmniboxItem[] {
  const crumb = t('shell.center.profiles')
  const tplTitle = t('modals.omnibox.page.promptTemplates')
  return [
    omniboxPageItem({
      id: 'builtin:open-profile-editor', surface: 'profiles', title: t('modals.palette.cmd.openProfiles'), icon: 'bot', emptyStateVisible: true,
      search: { primary: [t('modals.palette.cmd.openProfiles'), 'Profile Center', 'Agents', '智能体角色中心', '角色中心'], aliases: ['profile', 'profiles', 'agent', 'agents', '角色', '智能体', '设置'], exactTokens: ['profiles'] },
      target: { kind: 'profiles' },
    }),
    omniboxPageItem({
      id: 'builtin:open-prompt-templates', surface: 'profiles', title: tplTitle, breadcrumb: [crumb], subtitle: t('modals.omnibox.subtitle.promptTemplates'), icon: 'sliders',
      search: {
        primary: [tplTitle, 'Prompt templates', 'Global prompt templates', '通用模板', '提示模板'], breadcrumb: [crumb, 'Profiles', '角色'],
        aliases: ['template', 'templates', 'prompt', 'prompts', 'starter', 'profiles/templates', '模板', '提示词', '提示模板', '通用模板'],
        exactTokens: ['profiles/templates', 'templates'],
      },
      target: { kind: 'profiles', tab: 'templates' },
    }),
    ...profiles.filter((p) => isHumanSelectableProfile(p, enabledPluginIds)).map((p) => {
      const displayName = p.name?.trim() || p.id
      const openTitle = t('modals.palette.cmd.openAgent', { name: displayName })
      return omniboxPageItem({
        id: `profile:${p.id}`, surface: 'profiles', alsoSurfaces: ['agent'], kind: 'page', title: openTitle,
        ...(displayName !== p.id ? { subtitle: p.id } : {}), icon: 'bot', emptyStateVisible: true,
        affinity: { profileId: p.id, entityId: p.id },
        search: {
          primary: [openTitle, displayName, p.id], breadcrumb: [crumb, 'Profiles', 'Agents', '智能体', '角色'],
          aliases: ['agent', 'profile', 'standby', 'new', '智能体', '角色', '待命', 'setting', 'settings', 'config', 'configuration', '配置', '设置', p.model, displayModel?.(p.model).label, ...(p.tags ?? [])],
          exactTokens: [p.id, displayName],
        },
        target: { kind: 'agent', profileId: p.id },
        extra: {
          secondaryAction: { label: t('modals.omnibox.action.configureProfile'), icon: 'sliders', intent: { type: 'navigate', target: { kind: 'profiles', profileId: p.id } } },
          settingIntentSwap: {
            swapInPagesScope: true, title: displayName, subtitle: t('modals.omnibox.subtitle.profileSettings', { id: p.id }),
            intent: { type: 'navigate', target: { kind: 'profiles', profileId: p.id } },
            secondaryAction: { label: t('modals.omnibox.action.openAgent'), icon: 'message-square', intent: { type: 'navigate', target: { kind: 'agent', profileId: p.id } } },
          },
        },
      })
    }),
    ...templates.map((tpl) => {
      const summary = summarizeSingleLine(tpl.prompt)
      return omniboxPageItem({
        id: `template:${tpl.id}`, surface: 'profiles', title: tpl.label, breadcrumb: [tplTitle],
        ...(summary ? { subtitle: summary } : {}), icon: 'sliders', affinity: { entityId: tpl.id },
        search: {
          primary: [tpl.label, tpl.id], breadcrumb: [tplTitle, crumb, 'Prompt templates', '通用模板', '提示模板'],
          aliases: [tpl.id, tpl.label, tpl.model, displayModel?.(tpl.model).label, summary, 'template', 'templates', 'prompt', '模板', '提示模板', '通用模板'],
          exactTokens: [tpl.id, `template:${tpl.id}`],
        },
        target: { kind: 'profiles', tab: 'templates', templateId: tpl.id },
      })
    }),
  ]
}

export const profilesOmniboxModule = defineOmniboxContributor({
  id: 'profiles',
  buildPageItems: buildProfilesPageItems,
  ...omniboxCenterCommands('profiles', (ctx, asContext) => [
    omniboxCreateCommand({
      id: 'builtin:create-profile', surface: 'profiles', title: ctx.t('modals.omnibox.cmd.createProfile'), crumb: ctx.t('shell.center.profiles'),
      primary: ['New profile', 'Create agent profile', '新建角色'], breadcrumb: ['Profiles', '角色'],
      aliases: ['create', 'new', 'add', 'profile', 'agent', 'profiles/new', '新建', '创建', '角色', '智能体'],
      target: { kind: 'profiles', profileId: 'new' },
    }, asContext),
    omniboxCreateCommand({
      id: 'builtin:create-prompt-template', surface: 'profiles', title: ctx.t('modals.omnibox.cmd.createPromptTemplate'), crumb: ctx.t('shell.center.profiles'),
      primary: ['New prompt template', 'Create prompt template', '新建通用模板'], breadcrumb: ['Profiles', 'Prompt templates', '角色', '模板'],
      aliases: ['new template', 'create template', 'add template', 'prompt template', 'profiles/templates/new', '新建模板', '创建模板', '提示模板', '通用模板', '模板'],
      target: { kind: 'profiles', tab: 'templates', templateId: 'new' },
    }, asContext),
  ]),
  describeActiveSurface: (ctx) => {
    if (ctx.activeSurface.kind !== 'profiles') return null
    const isTpl = ctx.activeSurface.params?.tab === 'templates'
    const pages = buildProfilesPageItems(ctx)
    const tabJump = pages.find((i) => i.id === (isTpl ? 'builtin:open-profile-editor' : 'builtin:open-prompt-templates'))
    return omniboxSurfaceSpec(ctx, 'profiles', {
      label: isTpl ? ctx.t('modals.omnibox.page.promptTemplates') : ctx.t('shell.center.profiles'),
      icon: 'bot',
      emptyStateItems: [...(tabJump ? [tabJump] : []), ...(!isTpl ? pages.filter((i) => i.id.startsWith('profile:')) : []), ...pages.filter((i) => i.id.startsWith('template:'))].slice(0, 6),
    })
  },
})
