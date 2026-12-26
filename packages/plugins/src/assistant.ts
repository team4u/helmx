import { isConversationArchived, type HelmxPluginContext, type UiPreferences } from '@helmx/protocol'
import { getConversationOrUndefined } from './shared-helpers.js'

/** Each consumer owns its subscription. Preferences may change while startup reads the snapshot. */
export function observeAssistant(ctx: HelmxPluginContext) {
  const { host } = ctx
  let current: number | undefined
  let revision = 0
  ctx.host.onEvent('ui_preferences.changed', ({ preferences }) => {
    revision++
    current = preferences.assistantConversationId
  })
  ctx.service({
    id: 'assistant-binding', start() {},
    async reconcile() {
      if (!host.listActions().some(a => a.pluginId === 'core:preferences' && a.id === 'ui_get')) return
      const before = revision
      const preferences = await host.invokeAction('core:preferences', 'ui_get', {}) as UiPreferences
      if (before === revision) current = preferences.assistantConversationId
    },
    stop() { current = undefined },
  })
  return () => {
    if (!current) return
    const c = getConversationOrUndefined(host, current)
    return c && !c.hasGroupMembership && c.parentConversationId === undefined && c.ownedBy !== 'helmx' && !isConversationArchived(c) ? current : undefined
  }
}
