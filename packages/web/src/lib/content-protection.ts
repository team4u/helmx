import { isPluginSummaryActive, type PluginSummary } from '@helmx/protocol/browser'
import type { HelmxZustandState } from './store/zustand-state.js'

// The host advertises this capability in the SSE snapshot and plugin.changed summaries.
type ContentProtectingPlugin = PluginSummary & { protectsContent?: true }

export function allowsLocalComposerInput({ auth, live }: HelmxZustandState): boolean {
  // SSE is marked connected after the initial snapshot or after replay has caught up.
  return auth.authenticated && auth.sseConnected && !live.plugins.some((plugin: ContentProtectingPlugin) =>
    plugin.protectsContent === true && isPluginSummaryActive(plugin),
  )
}
