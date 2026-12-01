/**
 * @helmx/hub: Public entrypoint of the product composition root.
 *
 * The composition root does only two things: select built-in plugins and their default
 * enabled states (from `@helmx/plugins`), and assemble `KernelRuntime` (from `@helmx/kernel`).
 * The kernel mechanism package can be opened standalone (`KernelRuntime.open` with zero
 * built-in plugins); this package implements no core mechanisms itself.
 */
export { createHelmx, type HelmxOptions } from './app.js';
export {
  hubActivityFilePath,
  startActivityHeartbeat,
  type ActivityHeartbeat,
  type ActivityHeartbeatOptions,
} from './activity-heartbeat.js';
export {
  NodeAutoUpgradeCoordinator,
  resolveAutoUpgradeNodesEnabled,
  DEFAULT_AUTO_UPGRADE_BUSY_POLL_MS,
  DEFAULT_AUTO_UPGRADE_CONNECT_DWELL_MS,
  DEFAULT_AUTO_UPGRADE_RECONNECT_DWELL_MS,
  DEFAULT_AUTO_UPGRADE_RETRY_BASE_MS,
  DEFAULT_AUTO_UPGRADE_RETRY_MAX_MS,
  DEFAULT_AUTO_UPGRADE_MAX_ATTEMPTS,
  DEFAULT_AUTO_UPGRADE_EXHAUSTED_PROBE_COOLDOWN_MS,
  type NodeAutoUpgradeDeps,
  type NodeAutoUpgradeRetryPolicy,
} from './node-auto-upgrade.js';
