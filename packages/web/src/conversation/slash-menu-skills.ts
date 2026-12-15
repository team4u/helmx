/** Skill availability for the conversation '/' slash menu (Hub + scoped node catalog). */
import { isSkillAvailable, type Profile, type SkillSummary } from '@helmx/protocol/browser'
import { isNodeSourceSkill } from '../skills/skill-scope-model.js'

export const slashMenuSkills = (
  profile: Profile | undefined,
  skills: ReadonlyArray<SkillSummary>,
  enabledPluginIds: ReadonlySet<string>,
): SkillSummary[] => (profile === undefined ? [] : skills.filter((s) => isSkillAvailable(s, profile, enabledPluginIds)))

export function slashMenuSkillsWithScope(
  profile: Profile | undefined,
  skills: ReadonlyArray<SkillSummary>,
  enabledPluginIds: ReadonlySet<string>,
  scopedSkills: ReadonlyArray<SkillSummary> | null | undefined,
): SkillSummary[] {
  const base = slashMenuSkills(profile, skills, enabledPluginIds)
  if (profile === undefined || scopedSkills == null) return base
  const hubIds = new Set(skills.map((s) => s.id))
  return [...base, ...scopedSkills.filter((s) => isNodeSourceSkill(s) && !hubIds.has(s.id) && isSkillAvailable(s, profile, enabledPluginIds))]
}
