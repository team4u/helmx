/**
 * Layout-transparent CSS scope anchor for plugin client subtrees (Fast Refresh friendly).
 */
import type { ReactNode } from 'react'
import { UiScope } from '@helmx/ui'
import { usePluginScopeId } from './plugin-scope.js'

export interface PluginScopeProps {
  pluginId?: string
  children?: ReactNode
}

export function PluginScope({ pluginId, children }: PluginScopeProps): ReactNode {
  const resolved = usePluginScopeId(pluginId)
  return resolved === undefined ? <>{children}</> : <UiScope scopeId={resolved}>{children}</UiScope>
}
