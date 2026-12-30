/** Narrow runtime views derive from the public instance without importing the runtime at execution time. */
import type { KernelRuntime } from './runtime.js'

export type RuntimeServicesHost = Pick<KernelRuntime,
  | 'hubUrl' | 'hubListenInfo' | 'isClosing' | 'started' | 'processToken' | 'processTokenForScope'
  | 'plugins' | 'listPluginsSnapshot'
>

export type CoreActionsRuntimeHost = Pick<KernelRuntime,
  | 'auth' | 'asks' | 'conversations' | 'queryConversationTrees' | 'models' | 'providers' | 'nodes' | 'pluginManagement' | 'profiles' | 'scopedSkills'
  | 'templates' | 'stash' | 'nodeForward' | 'skills' | 'uiPreferences'
> & { readonly artifacts: Pick<KernelRuntime['artifacts'], 'list'> }

export type RuntimeHostBackendSource = Pick<KernelRuntime,
  | 'hubUrl' | 'isClosing' | 'dataDir' | 'profiles' | 'scopedSkills' | 'templates' | 'stash' | 'envFabric' | 'nodes'
  | 'triggers' | 'conversations' | 'ownership' | 'artifacts' | 'models' | 'agentSpawn' | 'asks' | 'plugins'
  | 'pluginManagement' | 'assertStorageWritable' | 'ensurePluginSkill' | 'onEvent' | 'emitHostEvent' | 'resolveTurnRequest'
> & {
  readonly skills: Pick<KernelRuntime['skills'], 'forgetManagedOwner'>
  readonly processTokens: Pick<KernelRuntime['processTokens'], 'createScopedProcessToken'>
}
