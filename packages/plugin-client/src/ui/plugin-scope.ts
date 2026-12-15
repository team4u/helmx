/** Plugin CSS scope identity helper shared across layout primitives and Radix portals. */
import { useContext } from 'react'
import { PluginClientContext } from '../plugin-context.js'

export function usePluginScopeId(explicitPluginId?: string): string | undefined {
  const ctx = useContext(PluginClientContext)
  const resolved = explicitPluginId ?? ctx?.pluginId
  return resolved !== undefined && resolved.length > 0 ? resolved : undefined
}
