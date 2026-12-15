/**
 * `core:skills` commands shared by `core:skills.*` actions and `/api/skills*` JSON routes.
 */
import { SKILL_CORE_OPERATIONS, filterSkillSummaries } from '@helmx/protocol'
import type { SkillStorePort } from '../../platform-ports.js'
import { parseSkillSaveBody } from '../../shared/request-validation.js'
import type { CoreActionsRuntimeHost } from '../runtime-types.js'
import { readSkillForOperation, type ScopedSkillService } from '../scoped-skills.js'
import { pickDefined, registerCoreActionsFromOperations, type CoreActionRegistrar, type CoreOperationCommands } from './index.js'

export type SkillCommandsDeps = {
  readonly skills: Pick<SkillStorePort, 'list' | 'readFile' | 'saveCustomSkill' | 'deleteCustomSkill'>
  readonly scopedSkills: Pick<ScopedSkillService, 'listCatalog' | 'readScoped'>
}

export function createSkillCommands(deps: SkillCommandsDeps): CoreOperationCommands<typeof SKILL_CORE_OPERATIONS> {
  return {
    'skills.list': async (input) => filterSkillSummaries(await deps.skills.list(), input.q as string | undefined),
    'skills.catalog': async (input) => {
      const catalog = await deps.scopedSkills.listCatalog(pickDefined({ nodeId: input.nodeId as string, cwd: input.cwd as string | undefined }))
      const q = input.q as string | undefined
      return q !== undefined ? { ...catalog, skills: filterSkillSummaries(catalog.skills, q) } : catalog
    },
    'skills.read': (input) =>
      readSkillForOperation(
        deps.skills,
        deps.scopedSkills,
        pickDefined({
          id: input.id as string,
          path: input.path as string | undefined,
          nodeId: input.nodeId as string | undefined,
          cwd: input.cwd as string | undefined,
        }),
      ),
    'skills.save': ({ id, ...body }) => deps.skills.saveCustomSkill(id as string, parseSkillSaveBody(body)),
    'skills.delete': async (input) => {
      await deps.skills.deleteCustomSkill(input.id as string)
      return { ok: true }
    },
  }
}

export function registerSkillCoreActions(runtime: CoreActionsRuntimeHost, pluginHost: CoreActionRegistrar): void {
  registerCoreActionsFromOperations(pluginHost, SKILL_CORE_OPERATIONS, createSkillCommands(runtime))
}
