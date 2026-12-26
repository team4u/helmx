import { isConversationArchived, type HelmxHostApi } from '@helmx/protocol'
import { getConversationOrUndefined } from './shared-helpers.js'

/** Admission cannot depend on a cached binding. Plugin notifications may arrive out of order. */
export function assistantConversation(host: HelmxHostApi) {
  const id = host.getUiPreferences().assistantConversationId
  if (!id) return
  const c = getConversationOrUndefined(host, id)
  return c && !c.hasGroupMembership && c.parentConversationId === undefined && c.ownedBy !== 'helmx' && !isConversationArchived(c) ? id : undefined
}
