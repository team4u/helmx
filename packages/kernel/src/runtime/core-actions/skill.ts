/**
 * `core:skills` commands shared by `core:skills.*` actions and `/api/skills*` JSON routes.
 */
import { SKILL_CORE_OPERATIONS, filterSkillSummaries } from '@helmx/protocol'
import { pickDefined } from '../../shared/json.js'
import type { SkillStorePort } from '../../platform-ports.js'
import { normalizeSkillSaveBody } from '../../shared/request-validation.js'
import { readSkillForOperation, type ScopedSkillService } from '../scoped-skills.js'
import type { CoreOperationCommands } from './index.js'

export type SkillCommandsDeps = {
  readonly skills: Pick<SkillStorePort, 'list' | 'readFile' | 'saveCustomSkill' | 'deleteCustomSkill'>
  readonly scopedSkills: Pick<ScopedSkillService, 'listCatalog' | 'readScoped' | 'readHubForCaller'>
}

export function createSkillCommands(deps: SkillCommandsDeps): CoreOperationCommands<typeof SKILL_CORE_OPERATIONS> {
  return {
    'skills.list': async (input) => filterSkillSummaries(await deps.skills.list(), input.q as string | undefined),
    'skills.catalog': async (input, caller) => {
      const catalog = await deps.scopedSkills.listCatalog(pickDefined({
        nodeId: input.nodeId as string | undefined, cwd: input.cwd as string | undefined, conversationId: input.conversationId as number | undefined,
      }), caller.conversationId)
      const q = input.q as string | undefined
      return q !== undefined ? { ...catalog, skills: filterSkillSummaries(catalog.skills, q) } : catalog
    },
    'skills.read': (input, caller) =>
      readSkillForOperation(
        deps.skills,
        deps.scopedSkills,
        pickDefined({
          id: input.id as string,
          path: input.path as string | undefined,
          nodeId: input.nodeId as string | undefined,
          cwd: input.cwd as string | undefined,
          conversationId: input.conversationId as number | undefined,
        }),
        caller.conversationId,
      ),
    'skills.save': ({ id, ...body }) => deps.skills.saveCustomSkill(id as string, normalizeSkillSaveBody(body as Parameters<typeof normalizeSkillSaveBody>[0])),
    'skills.delete': async (input) => {
      await deps.skills.deleteCustomSkill(input.id as string)
      return { ok: true }
    },
  }
}
