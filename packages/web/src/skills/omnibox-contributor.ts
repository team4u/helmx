/**
 * Skills Center domain contributor for Omnibox (pure, zero React/DOM deps).
 *
 * Owns:
 * - Skills center entry + visible skills
 * - Skills active-surface spec
 */
import type { OmniboxActiveSurfaceSpec, OmniboxDomainBuildContext, OmniboxDomainModule } from '../omnibox/domain-module.js'
import { dedupeStrings } from '../omnibox/item-helpers.js'
import type { OmniboxItem } from '../omnibox/types.js'
import { isSkillVisible } from '../shell/conversation-status-model.js'

const SKILLS_EMPTY_STATE_LIMIT = 6

function buildSkillsPageItems(ctx: OmniboxDomainBuildContext): OmniboxItem[] {
  const { skills, enabledPluginIds, t } = ctx
  const skillsCrumb = t('shell.center.skills')
  const items: OmniboxItem[] = [
    {
      id: 'builtin:open-skill-viewer',
      kind: 'setting',
      scope: 'pages',
      group: 'pages',
      title: t('modals.palette.cmd.openSkills'),
      icon: 'sparkles',
      emptyStateVisible: true,
      recentEligible: true,
      affinity: { surfaces: ['skills'] },
      searchTerms: {
        primary: dedupeStrings([t('modals.palette.cmd.openSkills'), 'Skills Center', '技能中心']),
        aliases: ['skill', 'skills', '技能'],
        exactTokens: ['skills'],
      },
      intent: { type: 'navigate', target: { kind: 'skills' } },
    },
  ]

  for (const skill of skills) {
    if (!isSkillVisible(skill, enabledPluginIds)) continue
    const skillTitle = skill.name?.trim() || skill.id
    items.push({
      id: `skill:${skill.id}`,
      kind: 'page',
      scope: 'pages',
      group: 'pages',
      title: skillTitle,
      breadcrumb: [skillsCrumb],
      ...(skill.description ? { subtitle: skill.description } : {}),
      icon: 'sparkles',
      emptyStateVisible: false,
      recentEligible: true,
      affinity: {
        surfaces: ['skills'],
        entityId: skill.id,
      },
      searchTerms: {
        primary: dedupeStrings([skillTitle, skill.id]),
        breadcrumb: dedupeStrings([skillsCrumb, 'Skills', '技能']),
        aliases: dedupeStrings([
          skill.description,
          skill.managedByPlugin,
          skill.source,
          `skill:${skill.id}`,
          `/skill:${skill.id}`,
          'skill',
          '技能',
        ]),
        exactTokens: dedupeStrings([skill.id, `skill:${skill.id}`]),
      },
      intent: { type: 'navigate', target: { kind: 'skills', skillId: skill.id } },
    })
  }

  return items
}

function describeSkillsSurface(ctx: OmniboxDomainBuildContext): OmniboxActiveSurfaceSpec | null {
  if (ctx.activeSurface.kind !== 'skills') return null
  const skillItems = buildSkillsPageItems(ctx).filter((item) => item.id.startsWith('skill:'))
  return {
    surface: ctx.activeSurface,
    label: ctx.t('shell.center.skills'),
    icon: 'sparkles',
    sectionOrder: ['pages', 'commands', 'resources', 'conversations', 'messages'],
    emptyStateItems: skillItems.slice(0, SKILLS_EMPTY_STATE_LIMIT),
  }
}

export const skillsOmniboxModule: OmniboxDomainModule = {
  id: 'skills',
  buildPageItems: buildSkillsPageItems,
  describeActiveSurface: describeSkillsSurface,
}
