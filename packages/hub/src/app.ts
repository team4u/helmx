/**
 * Hub composition root (`createHelmx`): assembles `KernelRuntime` with platform services,
 * EnvFabric, CLI bin installer, plugin build/management providers, built-in plugins, and
 * the Hub-side `NodeAutoUpgradeCoordinator`.
 */
import { hubVersion, KernelRuntime, type KernelRuntimeOptions } from '@helmx/kernel'
import { createPluginBuildProvider, createPluginManagement } from '@helmx/plugin-build'
import { createPlatform, defaultExternalSkillRoots } from '@helmx/platform'
import { createEnvFabric } from '@helmx/envfabric'
import { errorMessageOf, HelmxError, type PluginDefinition } from '@helmx/protocol'
import { installCliBinDir } from './cli-bin-installer.js'
import {
  NodeAutoUpgradeCoordinator,
  resolveAutoUpgradeNodesEnabled,
  type NodeAutoUpgradeRetryPolicy,
} from './node-auto-upgrade.js'

type InjectedPorts = 'platform' | 'execution'
export type HelmxOptions = Omit<KernelRuntimeOptions, 'autoResume' | InjectedPorts> & Partial<Pick<KernelRuntimeOptions, InjectedPorts>> & {
  autoStart?: boolean
  autoUpgradeNodes?: boolean
  nodeAutoUpgradePolicy?: NodeAutoUpgradeRetryPolicy
}

export async function createHelmx(options: HelmxOptions = {}) {
  const { BUILTIN_PLUGIN_FACTORIES, REQUIRED_BUILTINS } = await import('./builtin-plugins.js')
  return assembleHub(options, BUILTIN_PLUGIN_FACTORIES, REQUIRED_BUILTINS)
}

type PluginFactory = () => PluginDefinition

/** Internal composition seam. Each Hub owns fresh plugin instances and all lifecycle hooks. */
export async function assembleHub(
  options: HelmxOptions,
  factories: readonly PluginFactory[],
  required: ReadonlyMap<PluginFactory, string> = new Map(),
) {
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
  }, async plugins => {
    for (const [factory, pluginId] of required) {
      if (!factories.includes(factory)) {
        throw new HelmxError('required_plugin_missing', `Required plugin ${pluginId} missing during registration`, 500, { pluginId, stage: 'register' })
      }
    }
    for (const createPlugin of factories) {
      const pluginId = required.get(createPlugin)
      try {
        const definition = createPlugin()
        if (pluginId !== undefined && definition?.id !== pluginId) {
          throw new Error(`Expected ${pluginId}, received ${definition?.id ?? 'no plugin'}`)
        }
        await plugins.register(definition, { required: pluginId !== undefined })
      } catch (error) {
        if (pluginId === undefined || (error instanceof HelmxError && error.code === 'required_plugin_failed')) throw error
        throw new HelmxError('required_plugin_failed', `Required plugin ${pluginId} failed during registration: ${errorMessageOf(error)}`, 500, { pluginId, stage: 'register' })
      }
    }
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

  const { nodes } = kernel
  const subscriptions: Array<() => void> = []
  const close = async () => {
    disposeAutoUpgrade()
    await kernel.close()
  }
  function disposeAutoUpgrade() {
    if (!subscriptions.length) return
    for (const off of subscriptions.splice(0)) off()
    nodes.setAutoUpgradeStatusProvider(undefined)
    nodes.setAutoUpgradeRetryHandler(undefined)
    autoUpgrade.dispose()
  }
  try {
    subscriptions.push(kernel.onClose(disposeAutoUpgrade))
    nodes.setAutoUpgradeStatusProvider((id) => autoUpgrade.statusOf(id))
    nodes.setAutoUpgradeRetryHandler((id) => autoUpgrade.retryNow(id))
    subscriptions.push(nodes.onNodeConnectionChanged((id, online) => online ? autoUpgrade.onNodeOnline(id) : autoUpgrade.onNodeOffline(id)))
    subscriptions.push(nodes.onNodeRemoved((id) => autoUpgrade.onNodeRemoved(id)))
    subscriptions.push(kernel.onStarted(() => autoUpgrade.onHubReady()))
    if (kernel.pluginManagement === undefined) {
      throw new HelmxError(
        'unsupported_plugin_management',
        'createHelmx requires an external plugin management provider (pluginManagementProvider) to scan installed plugins',
        500,
      )
    }
    await kernel.pluginManagement.scan()
    if (autoStart) await kernel.start()
    return { kernel, autoUpgrade, close }
  } catch (error) {
    // Kernel teardown reports its own failures. Preserve the startup failure for the caller.
    await close().catch(() => {})
    throw error
  }
}
