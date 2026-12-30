import { HelmxError, parseModelTierRef, type HelmxHostApi, type SkillScopeTarget } from '@helmx/protocol'
import { actionResource, fixedResource } from '../resource-access.js'
import { checkTier } from '../tiers/access.js'
import { SKILL_KITS_PLUGIN_ID } from './contract.js'

export const catalogRead = fixedResource(SKILL_KITS_PLUGIN_ID, 'catalog', 'read')
export const kitManage = actionResource(SKILL_KITS_PLUGIN_ID, 'kit', 'manage', ({ id }: { id: string }) => id, catalogRead.resolve())
// The name of a new export is chosen by the caller and cannot authorize reading its sources.
export const kitExport = fixedResource(SKILL_KITS_PLUGIN_ID, 'export', 'manage')

export type KitAccess = Pick<HelmxHostApi, 'assertResourceAccess' | 'guardConversationAccess' | 'getConversation'>
export function guardScope(host: KitAccess, scope: SkillScopeTarget, caller?: number) {
  const guards = [...new Set([caller, scope.conversationId])].flatMap(id => {
    if (id === undefined) return []
    const recheck = host.guardConversationAccess(id, 'read')
    const location = () => {
      const { nodeId, cwd, profileId } = host.getConversation(id)
      return JSON.stringify([nodeId, cwd, profileId])
    }
    const initial = location()
    return [() => {
      recheck()
      if (location() !== initial) throw new HelmxError('resource_changed', 'Skill scope changed during execution', 409)
    }]
  })
  const node = scope.conversationId === undefined ? scope.nodeId : host.getConversation(scope.conversationId).nodeId ?? 'local'
  const check = () => {
    for (const guard of guards) guard()
    if (node !== undefined) host.assertResourceAccess([{ provider: 'core:nodes', kind: 'node', id: node }], 'read')
  }
  check()
  return check
}

export function checkAsset(host: KitAccess, kind: 'profile' | 'template' | 'plugin' | 'skill', id: string) {
  host.assertResourceAccess([{ provider: `core:${kind}s`, kind, id }], 'read')
}

export function checkKit(host: KitAccess, id: string) {
  host.assertResourceAccess(kitManage.resolve({ id }, {}), 'read')
  checkAsset(host, 'skill', id)
}

export function checkTierRef(host: KitAccess, model?: string) {
  const id = model && parseModelTierRef(model)
  if (id) checkTier(host, id, 'read')
}
