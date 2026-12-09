/**
 * `core:skills`: skill listing/catalog/read (HTTP/CLI only) and host-governance custom skill save/delete.
 * `SKILL_CORE_OPERATIONS` retains the public `core:skills.kits_*` identities. Their `delegate` metadata
 * binds execution to plugin actions, so these operations need no kernel handler.
 */
import { SKILL_CORE_OPERATIONS, filterSkillSummaries } from '@helmx/protocol'
import { parseSkillSaveBody } from '../../shared/request-validation.js'
import type { CoreActionsRuntimeHost } from '../runtime-types.js'
import { readSkillForOperation } from '../scoped-skills.js'
import { registerCoreActionsFromOperations } from './from-operations.js'
import type { CoreActionRegistrar } from './shared.js'

export function registerSkillCoreActions(runtime: CoreActionsRuntimeHost, pluginHost: CoreActionRegistrar): void {
  registerCoreActionsFromOperations(pluginHost, SKILL_CORE_OPERATIONS, {
    'skills.list': async (input) =>
      filterSkillSummaries(await runtime.skills.list(), input.q as string | undefined),

    'skills.catalog': async (input) => {
      const catalog = await runtime.scopedSkills.listCatalog({
        nodeId: input.nodeId as string,
        ...(input.cwd !== undefined ? { cwd: input.cwd as string } : {}),
      })
      const q = input.q as string | undefined
      return q !== undefined ? { ...catalog, skills: filterSkillSummaries(catalog.skills, q) } : catalog
    },

    'skills.read': (input) =>
      readSkillForOperation(runtime.skills, runtime.scopedSkills, {
        id: input.id as string,
        ...(input.path !== undefined ? { path: input.path as string } : {}),
        ...(input.nodeId !== undefined ? { nodeId: input.nodeId as string } : {}),
        ...(input.cwd !== undefined ? { cwd: input.cwd as string } : {}),
      }),

    'skills.save': (input) => {
      const { id, ...body } = input as { id: string } & Record<string, unknown>
      const parsed = parseSkillSaveBody(body)
      return runtime.skills.saveCustomSkill(id, parsed)
    },

    'skills.delete': async (input) => {
      await runtime.skills.deleteCustomSkill(input.id as string)
      return { ok: true }
    },
  })
}
