/**
 * Optional host catalog slice subscription for shared UI controls
 * (`<DirectoryInput />`, `<SchemaFieldControl />`) that must also render outside
 * `<PluginClientHostContext.Provider>` (standalone SSR / unit renders).
 *
 * Unlike the public `useHostNodes` / `useHostProfiles` (which fail loudly outside
 * the host), these leaf controls read an absent provider or an uninjected optional
 * capability as `undefined` ("unknown", render loading/disabled) and never throw.
 * No component exports in this file (Fast Refresh friendly).
 */
import { useCallback, useContext, useSyncExternalStore } from 'react'
import type { HostNodesSlice, HostProfilesSlice } from '@helmx/protocol/browser'
import { PluginClientHostContext, type PluginClientHostPort } from '../host-port.js'

const NOOP_UNSUBSCRIBE = (): void => {}
const NOOP_SUBSCRIBE = (_listener: () => void): (() => void) => NOOP_UNSUBSCRIBE
const UNDEFINED_SNAPSHOT = (): undefined => undefined

interface OptionalHostSlice<S> {
  subscribe?: (listener: () => void) => () => void
  /** The port getter itself already reports `undefined` for "capability absent or not yet loaded". */
  get?: () => S | undefined
}

function useOptionalHostSlice<S>(
  port: PluginClientHostPort | null,
  select: (port: PluginClientHostPort) => OptionalHostSlice<S>,
): S | undefined {
  const subscribe = useCallback(
    (listener: () => void) => (port !== null ? select(port).subscribe?.(listener) : undefined) ?? NOOP_SUBSCRIBE(listener),
    [port, select],
  )
  const getSnapshot = useCallback(() => (port !== null ? select(port).get?.() : undefined), [port, select])
  return useSyncExternalStore(subscribe, getSnapshot, UNDEFINED_SNAPSHOT)
}

const selectNodes = (port: PluginClientHostPort): OptionalHostSlice<HostNodesSlice> => ({
  subscribe: port.subscribeNodes?.bind(port),
  get: port.getNodes?.bind(port),
})

const selectProfiles = (port: PluginClientHostPort): OptionalHostSlice<HostProfilesSlice> => ({
  subscribe: port.subscribeProfiles?.bind(port),
  get: port.getProfiles?.bind(port),
})

export function useOptionalHostNodes(): HostNodesSlice | undefined {
  return useOptionalHostSlice(useContext(PluginClientHostContext), selectNodes)
}

export function useOptionalHostProfiles(): HostProfilesSlice | undefined {
  return useOptionalHostSlice(useContext(PluginClientHostContext), selectProfiles)
}
