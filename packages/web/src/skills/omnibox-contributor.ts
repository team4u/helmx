import type { OmniboxDomainBuildContext, OmniboxDomainModule } from '../omnibox/domain-module.js'
import { omniboxPageItem, omniboxSurfaceSpec } from '../omnibox/center-items.js'
import type { OmniboxItem } from '../omnibox/types.js'
import { isSkillVisible } from '../shell/conversation-status-model.js'

const SKILLS_EMPTY_STATE_LIMIT = 6

function buildSkillsPageItems(ctx: OmniboxDomainBuildContext): OmniboxItem[] {
  const { skills, enabledPluginIds, t } = ctx
  const skillsCrumb = t('shell.center.skills')
  return [
    omniboxPageItem({
      id: 'builtin:open-skill-viewer',
      surface: 'skills',
      title: t('modals.palette.cmd.openSkills'),
      icon: 'sparkles',
      emptyStateVisible: true,
      search: {
        primary: [t('modals.palette.cmd.openSkills'), 'Skills Center', '技能中心'],
        aliases: ['skill', 'skills', '技能'],
        exactTokens: ['skills'],
      },
      target: { kind: 'skills' },
    }),
    ...skills
      .filter((skill) => isSkillVisible(skill, enabledPluginIds))
      .map((skill) => {
        const skillTitle = skill.name?.trim() || skill.id
        return omniboxPageItem({
          id: `skill:${skill.id}`,
          surface: 'skills',
          kind: 'page',
          title: skillTitle,
          breadcrumb: [skillsCrumb],
          ...(skill.description ? { subtitle: skill.description } : {}),
          icon: 'sparkles',
          affinity: { entityId: skill.id },
          search: {
            primary: [skillTitle, skill.id],
            breadcrumb: [skillsCrumb, 'Skills', '技能'],
            aliases: [skill.description, skill.managedByPlugin, skill.source, `skill:${skill.id}`, `/skill:${skill.id}`, 'skill', '技能'],
            exactTokens: [skill.id, `skill:${skill.id}`],
          },
          target: { kind: 'skills', skillId: skill.id },
        })
      }),
  ]
}

export const skillsOmniboxModule: OmniboxDomainModule = {
  id: 'skills',
  buildPageItems: buildSkillsPageItems,
  describeActiveSurface: (ctx) =>
    ctx.activeSurface.kind !== 'skills'
      ? null
      : omniboxSurfaceSpec(ctx, 'skills', {
          label: ctx.t('shell.center.skills'),
          icon: 'sparkles',
          emptyStateItems: buildSkillsPageItems(ctx).filter((i) => i.id.startsWith('skill:')).slice(0, SKILLS_EMPTY_STATE_LIMIT),
        }),
}
