/**
 * `core:skills` commands shared by `core:skills.*` actions and `/api/skills*` JSON routes.
 */
import { SKILL_CORE_OPERATIONS, filterSkillSummaries, pickDefinedFields } from '@helmx/protocol'
import type { SkillStorePort } from '../../platform-ports.js'
import { normalizeSkillSaveBody } from '../../shared/request-validation.js'
import { readSkillForOperation, type ScopedSkillService } from '../scoped-skills.js'
import type { CoreOperationCommands } from './index.js'

export type SkillCommandsDeps = {
  readonly skills: Pick<SkillStorePort, 'saveCustomSkill' | 'deleteCustomSkill'>
  readonly scopedSkills: Pick<ScopedSkillService, 'listHub' | 'listCatalog' | 'readScoped' | 'readHubForCaller'>
}

export function createSkillCommands(deps: SkillCommandsDeps): CoreOperationCommands<typeof SKILL_CORE_OPERATIONS> {
  return {
    'skills.list': async (input) => filterSkillSummaries(await deps.scopedSkills.listHub(), input.q),
    'skills.catalog': async (input, caller) => {
      const { q } = input
      const scope = pickDefinedFields(input, 'nodeId', 'cwd', 'conversationId')
      const catalog = await deps.scopedSkills.listCatalog(scope, caller.conversationId)
      return q !== undefined ? { ...catalog, skills: filterSkillSummaries(catalog.skills, q) } : catalog
    },
    'skills.read': (input, caller) => readSkillForOperation(deps.scopedSkills, {
      id: input.id, ...pickDefinedFields(input, 'path', 'nodeId', 'cwd', 'conversationId'),
    }, caller.conversationId),
    'skills.save': ({ id, ...body }) => deps.skills.saveCustomSkill(id, normalizeSkillSaveBody(body)),
    'skills.delete': async (input) => {
      await deps.skills.deleteCustomSkill(input.id)
      return { ok: true }
    },
  }
}
