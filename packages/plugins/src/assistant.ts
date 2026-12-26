import { isPersonalAssistantConversation, type HelmxHostApi } from '@helmx/protocol'
import { getConversationOrUndefined } from './shared-helpers.js'

export function isPersonalAssistant(host: HelmxHostApi, id: number) {
  return isPersonalAssistantConversation(getConversationOrUndefined(host, id))
}
