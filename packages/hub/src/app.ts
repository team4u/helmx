import { hubVersion, KernelRuntime, type CliBinDirectoryPort, type EnvFabricFactory } from '@helmx/kernel';
import { createPluginBuildProvider, createPluginManagement } from '@helmx/plugin-build';
import { createPlatform, defaultExternalSkillRoots } from '@helmx/platform';
import { createEnvFabric } from '@helmx/envfabric';
import { HelmxError, type PluginManagementProvider } from '@helmx/protocol';
import { installCliBinDir } from './cli-bin-installer.js';
import { createMentionsPlugin } from '@helmx/plugins/mentions';
import { createWorkflowPlugin } from '@helmx/plugins/workflow';
import { createWorktreePlugin } from '@helmx/plugins/worktree';
import { createChangesPlugin } from '@helmx/plugins/changes';
import { createSwarmPlugin } from '@helmx/plugins/swarm';
import { createMemoryPlugin } from '@helmx/plugins/memory';
import { createJsonRenderPlugin } from '@helmx/plugins/json-render';
import { createMermaidPlugin } from '@helmx/plugins/mermaid';
import { createTriggersPlugin } from '@helmx/plugins/triggers';
import { createMagpiePlugin } from '@helmx/plugins/magpie';
import { createTokenSpeedPlugin } from '@helmx/plugins/token-speed';
import { createContextReceiptPlugin } from '@helmx/plugins/context-receipt';
import { createTiersPlugin } from '@helmx/plugins/tiers';
import { createTitlePlugin } from '@helmx/plugins/title';
import { createPlanPlugin } from '@helmx/plugins/plan';
import { createStepsPlugin } from '@helmx/plugins/steps';
import { createPortForwardPlugin } from '@helmx/plugins/port-forward';
import { createNotesPlugin } from '@helmx/plugins/notes';
import { createSkillKitsPlugin } from '@helmx/plugins/skill-kits';
import { createBtwPlugin } from '@helmx/plugins/btw';
import { createTerminalPlugin } from '@helmx/plugins/terminal';
import { createAcpPlugin } from '@helmx/plugins/acp';
import {
  NodeAutoUpgradeCoordinator,
  resolveAutoUpgradeNodesEnabled,
  type NodeAutoUpgradeRetryPolicy,
} from './node-auto-upgrade.js';

// `platform` is required on the kernel (it never fabricates platform services), but the composition root
// supplies the product default (`createPlatform`), so callers of `createHelmx` only see an optional override.
// The external plugin management provider and the EnvFabric factory are likewise chosen here and only here
// (both are required on the kernel, so neither can be defaulted inside it), giving every capability exactly one
// explicit assembly point. The single fabric created through `execution` backs both the kernel's execution port
// and the `/ws/node` + `/ws/node-tunnel` gateways that `main.ts` attaches to the listener. The `helmx` CLI
// wrapper directory installer (`<dataDir>/bin`) is Hub product policy too: the kernel only keeps the narrow
// `CliBinDirectoryPort` and consumes the resulting directory, never an installer implementation.
export type HelmxOptions = Omit<NonNullable<Parameters<typeof KernelRuntime.open>[0]>, 'autoResume' | 'platform' | 'execution'> & {
  /** Platform service factory override (profiles / templates / skills / model gateways / credentials / account / node credentials); defaults to `createPlatform`. */
  platform?: NonNullable<Parameters<typeof KernelRuntime.open>[0]>['platform'];
  /**
   * Machine-level shared skill roots scanned read-only by the platform skill store (product default:
   * `~/.agents/skills`); pass `[]` to isolate the Hub to its own data directory.
   */
  externalSkillRoots?: readonly string[];
  /** EnvFabric factory override (cross-platform execution substrate); defaults to `createEnvFabric`. Exactly one fabric per Hub. */
  execution?: EnvFabricFactory;
  /** `helmx` CLI wrapper directory installer override (`CliBinDirectoryPort`); defaults to the Hub's `installCliBinDir` (`<dataDir>/bin` shims). */
  cliBin?: CliBinDirectoryPort;
  /** External plugin management provider override (installed-plugin scan / doctor / reload / install / update / remove); defaults to `createPluginManagement`. */
  pluginManagementProvider?: PluginManagementProvider;
  /**
   * Two-phase boot switch (default `true` = createHelmx runs `kernel.start()` itself, unchanged for
   * all existing callers). When `false`, the returned kernel is assembled and recovered but NOT
   * started: the composition root should first open the HTTP listener (`startHub`, so `/ws/node`
   * accepts remote-node reconnections) and only then call `kernel.start()` — its bounded node-join
   * grace then waits for recovery-dependent registered nodes before driving plugin recovery and the
   * scheduler (fixes restart recovery racing node reconnection; see kernel `node-join-grace.ts`).
   */
  autoStart?: boolean;
  /** Override automatic node version-follow (defaults to enabled unless `HELMX_AUTO_UPGRADE_NODES=0|false|off|no`). */
  autoUpgradeNodes?: boolean;
  /** Retry/busy-poll timing overrides for automatic node upgrades (for tests). */
  nodeAutoUpgradePolicy?: NodeAutoUpgradeRetryPolicy;
};

/** Composition root selects plugins, default enabled states, and Hub-level product policies (like automatic node version-follow). */
export async function createHelmx(options: HelmxOptions = {}) {
  // Default product composition injects the plugin build provider (`client.tsx` compilation + external TS transpilation)
  // and the external plugin management port (`<dataDir>/installed-plugins` scan / doctor / reload plus `npm`/`git`/local
  // install, update, remove), plus the platform service factory; callers may override via
  // `options.buildProvider` / `options.pluginManagementProvider` / `options.platform`. The kernel host itself carries no
  // bundler, loader, installer or platform directory service (separating mechanism from tooling) and explicitly rejects
  // unwired capabilities (`unsupported_client_build`, `unsupported_plugin_management`, `platform_unavailable`, etc.).
  const {
    autoStart = true,
    autoUpgradeNodes,
    nodeAutoUpgradePolicy,
    externalSkillRoots = defaultExternalSkillRoots(),
    ...kernelOptions
  } = options;
  // The Hub chooses the product defaults for machine-level shared skills and the CLI wrapper installer.
  // The kernel receives the resolved roots and consumes the installer only through its narrow port.
  const kernel = await KernelRuntime.open({
    ...kernelOptions,
    externalSkillRoots,
    platform: options.platform ?? createPlatform,
    execution: options.execution ?? createEnvFabric,
    cliBin: options.cliBin ?? installCliBinDir,
    buildProvider: options.buildProvider ?? createPluginBuildProvider(),
    pluginManagementProvider: options.pluginManagementProvider ?? createPluginManagement,
    autoResume: false,
  });
  const autoUpgrade = new NodeAutoUpgradeCoordinator({
    isEnabled: () => autoUpgradeNodes ?? resolveAutoUpgradeNodesEnabled(process.env),
    isHubReady: () => kernel.started,
    getTargetVersion: () => hubVersion(),
    getOnlineNode: (nodeId) => kernel.nodes.getOnlineNode(nodeId),
    listOnlineNodeIds: () => kernel.nodes.listOnlineNodeIds(),
    hasNode: (nodeId) => kernel.nodes.hasNode(nodeId),
    hasUpgradeInFlight: (nodeId) => kernel.nodes.hasUpgradeInFlight(nodeId),
    describeNodeBusy: (nodeId) => kernel.describeNodeBusy(nodeId),
    runUpgrade: (nodeId, targetVersion, opts) =>
      kernel.nodes.upgradeNode(nodeId, {
        targetVersion,
        ...(opts?.force === true ? { force: true } : {}),
      }),
    publishNodeChanged: (nodeId) => kernel.nodes.publishNodeChanged(nodeId),
    publishNotification: (payload) => kernel.nodes.publishNotification(payload),
    log: (message) =>
      kernel.emitDiagnostic({
        level: 'info',
        source: 'nodes.auto-upgrade',
        message,
      }),
    policy: nodeAutoUpgradePolicy,
  });
  kernel.nodes.setAutoUpgradeStatusProvider((nodeId) => autoUpgrade.statusOf(nodeId));
  kernel.nodes.setAutoUpgradeRetryHandler((nodeId) => autoUpgrade.retryNow(nodeId));
  const offNodeConnectionChanged = kernel.nodes.onNodeConnectionChanged((nodeId, online) => {
    if (online) autoUpgrade.onNodeOnline(nodeId);
    else autoUpgrade.onNodeOffline(nodeId);
  });
  const offNodeRemoved = kernel.nodes.onNodeRemoved((nodeId) => {
    autoUpgrade.onNodeRemoved(nodeId);
  });
  const offStarted = kernel.onStarted(() => {
    autoUpgrade.onHubReady();
  });
  let autoUpgradeDisposed = false;
  let offClose: (() => void) | undefined;
  const disposeAutoUpgrade = (): void => {
    if (autoUpgradeDisposed) return;
    autoUpgradeDisposed = true;
    offClose?.();
    offStarted();
    offNodeRemoved();
    offNodeConnectionChanged();
    kernel.nodes.setAutoUpgradeStatusProvider(undefined);
    kernel.nodes.setAutoUpgradeRetryHandler(undefined);
    autoUpgrade.dispose();
  };
  offClose = kernel.onClose(disposeAutoUpgrade);
  try {
    // Default-enabled (22): mentions, workflow, worktree, changes, swarm, memory, json-render, mermaid, triggers, magpie, token-speed, context-receipt, tiers, title, plan, steps, port-forward, notes, skill-kits, btw, terminal, acp.
    // Post-startup recovery ordering (workflow child-session convergence before worktree crashed-lease
    // reclamation) is enforced by PluginHost.reconcile() topological order via service.reconcileAfter,
    // independent of plugin registration order here.
    await kernel.plugins.register(createMentionsPlugin());
    await kernel.plugins.register(createWorkflowPlugin());
    await kernel.plugins.register(createWorktreePlugin());
    await kernel.plugins.register(createChangesPlugin());
    await kernel.plugins.register(createSwarmPlugin());
    await kernel.plugins.register(createMemoryPlugin());
    await kernel.plugins.register(createJsonRenderPlugin());
    await kernel.plugins.register(createMermaidPlugin());
    await kernel.plugins.register(createTriggersPlugin());
    await kernel.plugins.register(createMagpiePlugin());
    await kernel.plugins.register(createTokenSpeedPlugin());
    await kernel.plugins.register(createContextReceiptPlugin());
    await kernel.plugins.register(createTiersPlugin());
    await kernel.plugins.register(createTitlePlugin());
    await kernel.plugins.register(createPlanPlugin());
    await kernel.plugins.register(createStepsPlugin());
    await kernel.plugins.register(createPortForwardPlugin());
    await kernel.plugins.register(createNotesPlugin());
    await kernel.plugins.register(createSkillKitsPlugin());
    await kernel.plugins.register(createBtwPlugin());
    await kernel.plugins.register(createTerminalPlugin());
    await kernel.plugins.register(createAcpPlugin());
    // Discover external plugins under `<dataDir>/installed-plugins` AFTER built-ins so an id collision
    // becomes a `failed` placeholder instead of displacing a built-in; all discoveries start disabled.
    const pluginManagement = kernel.pluginManagement;
    if (pluginManagement === undefined) {
      throw new HelmxError(
        'unsupported_plugin_management',
        'createHelmx requires an external plugin management provider (pluginManagementProvider) to scan installed plugins',
        500,
      );
    }
    await pluginManagement.scan();
    // Run `prepare -> start` across all registered plugins before resuming the SDK scheduler.
    // Two-phase boot (autoStart: false) defers this to the entrypoint after the HTTP listener opens;
    // when `kernel.start()` finishes, `onStarted` wakes `autoUpgrade.onHubReady()`.
    if (autoStart) await kernel.start();
    return {
      kernel,
      autoUpgrade,
      close: async () => {
        disposeAutoUpgrade();
        await kernel.close();
      },
    };
  } catch (error) {
    disposeAutoUpgrade();
    await kernel.close();
    throw error;
  }
}
