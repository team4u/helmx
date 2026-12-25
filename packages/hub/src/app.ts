/**
 * Hub composition root (`createHelmx`): assembles `KernelRuntime` with platform services,
 * EnvFabric, CLI bin installer, plugin build/management providers, built-in plugins, and
 * the Hub-side `NodeAutoUpgradeCoordinator`.
 */
import { hubVersion, KernelRuntime, type CliBinDirectoryPort, type EnvFabricFactory } from '@helmx/kernel'
import { createPluginBuildProvider, createPluginManagement } from '@helmx/plugin-build'
import { createPlatform, defaultExternalSkillRoots } from '@helmx/platform'
import { createEnvFabric } from '@helmx/envfabric'
import { HelmxError, type PluginDefinition, type PluginManagementProvider } from '@helmx/protocol'
import { installCliBinDir } from './cli-bin-installer.js'
import {
  NodeAutoUpgradeCoordinator,
  resolveAutoUpgradeNodesEnabled,
  type NodeAutoUpgradeRetryPolicy,
} from './node-auto-upgrade.js'

export type HelmxOptions = Omit<NonNullable<Parameters<typeof KernelRuntime.open>[0]>, 'autoResume' | 'platform' | 'execution'> & {
  platform?: NonNullable<Parameters<typeof KernelRuntime.open>[0]>['platform']
  externalSkillRoots?: readonly string[]
  execution?: EnvFabricFactory
  cliBin?: CliBinDirectoryPort
  pluginManagementProvider?: PluginManagementProvider
  autoStart?: boolean
  autoUpgradeNodes?: boolean
  nodeAutoUpgradePolicy?: NodeAutoUpgradeRetryPolicy
}

export async function createHelmx(options: HelmxOptions = {}) {
  const { BUILTIN_PLUGIN_FACTORIES } = await import('./builtin-plugins.js')
  return assembleHub(options, BUILTIN_PLUGIN_FACTORIES)
}

/** Internal composition seam. Each Hub owns fresh plugin instances and all lifecycle hooks. */
export async function assembleHub(options: HelmxOptions, factories: readonly (() => PluginDefinition)[]) {
  const {
    autoStart = true,
    autoUpgradeNodes,
    nodeAutoUpgradePolicy,
    externalSkillRoots = defaultExternalSkillRoots(),
    ...kernelOptions
  } = options

  const kernel = await KernelRuntime.open({
    ...kernelOptions,
    externalSkillRoots,
    platform: options.platform ?? createPlatform,
    execution: options.execution ?? createEnvFabric,
    cliBin: options.cliBin ?? installCliBinDir,
    buildProvider: options.buildProvider ?? createPluginBuildProvider(),
    pluginManagementProvider: options.pluginManagementProvider ?? createPluginManagement,
    autoResume: false,
  })

  const autoUpgrade = new NodeAutoUpgradeCoordinator({
    isEnabled: () => autoUpgradeNodes ?? resolveAutoUpgradeNodesEnabled(process.env),
    isHubReady: () => kernel.started,
    getTargetVersion: () => hubVersion(),
    getOnlineNode: (id) => kernel.nodes.getOnlineNode(id),
    listOnlineNodeIds: () => kernel.nodes.listOnlineNodeIds(),
    hasNode: (id) => kernel.nodes.hasNode(id),
    hasUpgradeInFlight: (id) => kernel.nodes.hasUpgradeInFlight(id),
    describeNodeBusy: (id) => kernel.describeNodeBusy(id),
    runUpgrade: (id, targetVersion, opts) =>
      kernel.nodes.upgradeNode(id, { targetVersion, ...(opts?.force === true ? { force: true } : {}) }),
    publishNodeChanged: (id) => kernel.nodes.publishNodeChanged(id),
    publishNotification: (payload) => kernel.nodes.publishNotification(payload),
    log: (message) => kernel.emitDiagnostic({ level: 'info', source: 'nodes.auto-upgrade', message }),
    policy: nodeAutoUpgradePolicy,
  })

  kernel.nodes.setAutoUpgradeStatusProvider((id) => autoUpgrade.statusOf(id))
  kernel.nodes.setAutoUpgradeRetryHandler((id) => autoUpgrade.retryNow(id))
  const unsubs = [
    kernel.nodes.onNodeConnectionChanged((id, online) => (online ? autoUpgrade.onNodeOnline(id) : autoUpgrade.onNodeOffline(id))),
    kernel.nodes.onNodeRemoved((id) => autoUpgrade.onNodeRemoved(id)),
    kernel.onStarted(() => autoUpgrade.onHubReady()),
  ]
  let disposed = false
  let offClose: (() => void) | undefined
  const disposeAutoUpgrade = (): void => {
    if (disposed) return
    disposed = true
    offClose?.()
    for (const off of unsubs) off()
    kernel.nodes.setAutoUpgradeStatusProvider(undefined)
    kernel.nodes.setAutoUpgradeRetryHandler(undefined)
    autoUpgrade.dispose()
  }
  offClose = kernel.onClose(disposeAutoUpgrade)

  try {
    for (const createPlugin of factories) await kernel.plugins.register(createPlugin())
    if (kernel.pluginManagement === undefined) {
      throw new HelmxError(
        'unsupported_plugin_management',
        'createHelmx requires an external plugin management provider (pluginManagementProvider) to scan installed plugins',
        500,
      )
    }
    await kernel.pluginManagement.scan()
    if (autoStart) await kernel.start()
    return {
      kernel,
      autoUpgrade,
      close: async () => { disposeAutoUpgrade(); await kernel.close() },
    }
  } catch (error) {
    disposeAutoUpgrade()
    await kernel.close()
    throw error
  }
}
