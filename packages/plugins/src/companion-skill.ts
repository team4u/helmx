import type { HelmxPluginContext } from '@helmx/protocol'
import { loadManagedSkillAsset } from './asset-paths.js'

/** Built-ins whose sole skill lives in <skillId>/skill. Load only at service start. */
export async function ensureCompanionSkill(ctx: HelmxPluginContext, skillId: string) {
  await ctx.host.skills.ensureSkill(loadManagedSkillAsset({
    pluginId: ctx.pluginId, skillId, relativeDir: `${skillId}/skill`,
    missingErrorCode: `${skillId.replaceAll('-', '_')}_skill_missing`,
  }))
}

export function registerCompanionSkill(ctx: HelmxPluginContext, skillId: string) {
  ctx.service({ id: `${skillId}-skill`, start: () => ensureCompanionSkill(ctx, skillId), stop() {} })
}
