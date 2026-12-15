/**
 * Optional host catalog slice subscriptions for leaf controls rendering outside `<PluginClientHostContext.Provider>`.
 * No component exports (Fast Refresh friendly).
 */
import { useContext } from 'react'
import type { HostNodesSlice, HostProfilesSlice } from '@helmx/protocol/browser'
import { PluginClientHostContext } from '../host-port.js'
import { UNDEFINED_SNAPSHOT, useHostSubscription } from '../internal/hooks.js'

export function useOptionalHostNodes(): HostNodesSlice | undefined {
  const port = useContext(PluginClientHostContext)
  return useHostSubscription(port, port?.subscribeNodes, port?.getNodes, undefined, UNDEFINED_SNAPSHOT)
}

export function useOptionalHostProfiles(): HostProfilesSlice | undefined {
  const port = useContext(PluginClientHostContext)
  return useHostSubscription(port, port?.subscribeProfiles, port?.getProfiles, undefined, UNDEFINED_SNAPSHOT)
}
