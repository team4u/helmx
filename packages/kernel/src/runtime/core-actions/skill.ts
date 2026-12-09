/**
 * `core:skills` commands: skill listing/catalog/read and host-governance custom skill save/delete — the one
 * execution behind `core:skills.*` actions and the `/api/skills*` JSON routes. `SKILL_CORE_OPERATIONS` also
 * retains the public `core:skills.kits_*` identities; their `delegate` metadata binds execution to plugin
 * actions, so those operations need no kernel command.
 */
import { SKILL_CORE_OPERATIONS, filterSkillSummaries } from '@helmx/protocol'
import { parseSkillSaveBody } from '../../shared/request-validation.js'
import type { SkillStorePort } from '../../platform-ports.js'
import type { ScopedSkillService } from '../scoped-skills.js'
import { readSkillForOperation } from '../scoped-skills.js'
import type { CoreActionsRuntimeHost } from '../runtime-types.js'
import { registerCoreActionsFromOperations, type CoreOperationCommands } from './from-operations.js'
import type { CoreActionRegistrar } from './shared.js'

export type SkillCommandsDeps = {
  readonly skills: Pick<SkillStorePort, 'list' | 'readFile' | 'saveCustomSkill' | 'deleteCustomSkill'>
  readonly scopedSkills: Pick<ScopedSkillService, 'listCatalog' | 'readScoped'>
}

export function createSkillCommands(deps: SkillCommandsDeps): CoreOperationCommands<typeof SKILL_CORE_OPERATIONS> {
  return {
    'skills.list': async (input) => filterSkillSummaries(await deps.skills.list(), input.q as string | undefined),

    'skills.catalog': async (input) => {
      const catalog = await deps.scopedSkills.listCatalog({
        nodeId: input.nodeId as string,
        ...(input.cwd !== undefined ? { cwd: input.cwd as string } : {}),
      })
      const q = input.q as string | undefined
      return q !== undefined ? { ...catalog, skills: filterSkillSummaries(catalog.skills, q) } : catalog
    },

    'skills.read': (input) =>
      readSkillForOperation(deps.skills, deps.scopedSkills, {
        id: input.id as string,
        ...(input.path !== undefined ? { path: input.path as string } : {}),
        ...(input.nodeId !== undefined ? { nodeId: input.nodeId as string } : {}),
        ...(input.cwd !== undefined ? { cwd: input.cwd as string } : {}),
      }),

    'skills.save': (input) => {
      const { id, ...body } = input as { id: string } & Record<string, unknown>
      return deps.skills.saveCustomSkill(id, parseSkillSaveBody(body))
    },

    'skills.delete': async (input) => {
      await deps.skills.deleteCustomSkill(input.id as string)
      return { ok: true }
    },
  }
}

export function registerSkillCoreActions(runtime: CoreActionsRuntimeHost, pluginHost: CoreActionRegistrar): void {
  registerCoreActionsFromOperations(pluginHost, SKILL_CORE_OPERATIONS, createSkillCommands(runtime))
}
