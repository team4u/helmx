import { fileURLToPath } from 'node:url'
import { mountSharedPluginNamespaces } from './helpers/builtin-clients.js'
import { importCompiledPluginClient } from './helpers/plugin-namespace.js'

export const collaboration = 'builtin:collaboration'
const root = fileURLToPath(new URL('../../plugins/src/collaboration/client', import.meta.url))

export function loadCollaborationClient(module: string) {
  mountSharedPluginNamespaces({ realHooks: true })
  return importCompiledPluginClient(collaboration, root, module)
}
