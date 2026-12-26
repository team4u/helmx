import type { OmniboxDomainBuildContext } from '../omnibox/domain-module.js'
import { defineOmniboxContributor, omniboxPageItem, omniboxSurfaceSpec } from '../omnibox/center-items.js'
import type { OmniboxItem } from '../omnibox/types.js'
import { isSkillVisible } from '../shell/conversation-status-model.js'

function buildSkillsPageItems({ skills, enabledPluginIds, t }: OmniboxDomainBuildContext): OmniboxItem[] {
  const crumb = t('shell.center.skills')
  return [
    omniboxPageItem({
      id: 'builtin:open-skill-viewer', surface: 'skills', title: t('modals.palette.cmd.openSkills'), icon: 'sparkles', emptyStateVisible: true,
      search: { primary: [t('modals.palette.cmd.openSkills'), 'Skills Center', '技能中心'], aliases: ['skill', 'skills', '技能'], exactTokens: ['skills'] },
      target: { kind: 'skills' },
    }),
    ...skills.filter((s) => isSkillVisible(s, enabledPluginIds)).map((s) => {
      const title = s.name?.trim() || s.id
      return omniboxPageItem({
        id: `skill:${s.id}`, surface: 'skills', kind: 'page', title, breadcrumb: [crumb],
        ...(s.description ? { subtitle: s.description } : {}), icon: 'sparkles', affinity: { entityId: s.id },
        search: {
          primary: [title, s.id], breadcrumb: [crumb, 'Skills', '技能'],
          aliases: [s.description, s.managedByPlugin, s.source, `skill:${s.id}`, `/skill:${s.id}`, 'skill', '技能'],
          exactTokens: [s.id, `skill:${s.id}`],
        },
        target: { kind: 'skills', skillId: s.id },
      })
    }),
  ]
}

export const skillsOmniboxModule = defineOmniboxContributor({
  id: 'skills',
  buildPageItems: buildSkillsPageItems,
  describeActiveSurface: (ctx, pages = buildSkillsPageItems(ctx)) =>
    omniboxSurfaceSpec(ctx, 'skills', {
      label: ctx.t('shell.center.skills'), icon: 'sparkles',
      emptyStateItems: pages.filter((i) => i.id.startsWith('skill:')).slice(0, 6),
    }),
})
