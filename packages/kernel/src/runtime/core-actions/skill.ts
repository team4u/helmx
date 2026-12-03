/** `core:skills`: skill listing/catalog/read (HTTP/CLI only) and host-governance custom skill save/delete. */
import {
  SKILL_CORE_OPERATIONS,
  type SkillKitExportInput,
  type SkillKitRecordInput,
} from '@helmx/protocol'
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

    'skills.kits_status': (input) =>
      runtime.kitSync.listStatus({
        ...(input.nodeId !== undefined ? { nodeId: input.nodeId as string } : {}),
        ...(input.cwd !== undefined ? { cwd: input.cwd as string } : {}),
      }),

    'skills.kits_record': (input) => runtime.kitSync.recordKit(input as unknown as SkillKitRecordInput),

    'skills.kits_export': (input) => runtime.kitSync.exportKit(input as unknown as SkillKitExportInput),
  })
}
