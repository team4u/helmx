/**
 * `core:skills`: skill listing/catalog/read (HTTP/CLI only) and host-governance custom skill save/delete.
 * Companion Skill Kit sync / export (`skills.kits_*`) is `builtin:skill-kits` plugin policy: its HTTP / static
 * CLI contract is declared in protocol `SKILL_KITS_OPERATIONS` with `delegate` pointing at the plugin action,
 * so no `core:*` action is registered for those keys.
 */
import { SKILL_CORE_OPERATIONS } from '@helmx/protocol'
import { parseSkillSaveBody } from '../../shared/request-validation.js'
import type { CoreActionsRuntimeHost } from '../runtime-types.js'
import { readSkillForOperation } from '../scoped-skills.js'
import { registerCoreActionsFromOperations } from './from-operations.js'
import type { CoreActionRegistrar } from './shared.js'

export function registerSkillCoreActions(runtime: CoreActionsRuntimeHost, pluginHost: CoreActionRegistrar): void {
  registerCoreActionsFromOperations(pluginHost, SKILL_CORE_OPERATIONS, {
    'skills.list': async () => runtime.skills.list(),

    'skills.catalog': (input) =>
      runtime.scopedSkills.listCatalog({
        nodeId: input.nodeId as string,
        ...(input.cwd !== undefined ? { cwd: input.cwd as string } : {}),
      }),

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
