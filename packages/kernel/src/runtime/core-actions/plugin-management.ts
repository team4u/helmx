/**
 * Resolves the external plugin management port for `core:plugins.*` governance operations and the
 * `/api/plugins` management routes. Kernels assembled without a management provider reject
 * explicitly with `501 unsupported_plugin_management` (no fallback, no phantom capability).
 */
import { HelmxError, type PluginManagementPort } from '@helmx/protocol'

export function requirePluginManagement(
  runtime: Pick<{ pluginManagement: PluginManagementPort | undefined }, 'pluginManagement'>,
): PluginManagementPort {
  const management = runtime.pluginManagement
  if (management === undefined) {
    throw new HelmxError(
      'unsupported_plugin_management',
      'Current kernel has not wired external plugin management (doctor / reload / rescan / package install, update, remove unavailable)',
      501,
    )
  }
  return management
}
