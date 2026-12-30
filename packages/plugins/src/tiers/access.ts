import type { HelmxHostApi, ResourceTick } from '@helmx/protocol'
import { actionResource, fixedResource } from '../resource-access.js'
import { TIERS_PLUGIN_ID } from './contracts.js'
import { assertTemplateId, assertTierId } from './validation.js'

export const catalogRead = fixedResource(TIERS_PLUGIN_ID, 'catalog', 'read')
export const catalogManage = fixedResource(TIERS_PLUGIN_ID, 'catalog', 'manage')
export const tierManage = actionResource(TIERS_PLUGIN_ID, 'tier', 'manage', ({ id }: { id: string }) => assertTierId(id), catalogRead.resolve())
export const templateManage = actionResource(TIERS_PLUGIN_ID, 'template', 'manage', ({ id }: { id: string }) => assertTemplateId(id), catalogRead.resolve())

export function checkTier(host: Pick<HelmxHostApi, 'assertResourceAccess'>, id: string, tick: ResourceTick, conversationId?: number) {
  host.assertResourceAccess(tierManage.resolve({ id }, {}), tick, conversationId)
}
