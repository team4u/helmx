/**
 * `@helmx/node`: cross-platform managed node daemon package (`helmx-node`).
 *
 * Exports daemon lifecycle (`createNodeDaemon`, `runNodeDaemonHandle`),
 * the per-connection environment RPC server (`createNodeEnvRpcServer`), upgrade/doctor/service
 * primitives, and the CLI runner (`runNodeCli`).
 */
export * from './daemon/env-rpc-server.js';
export * from './daemon/index.js';
export * from './daemon/doctor.js';
export * from './daemon/upgrader.js';
export * from './daemon/service.js';
export { collectNodeHealth, type HubSideFunctions } from './daemon/connection.js';
export {
  bindIdentityFromJoinToken,
  parseJoinToken,
  readNodeIdentity,
  resolveNodeDataDir,
  writeNodeIdentity,
  type NodeIdentity,
} from './daemon/identity.js';
export {
  UpgradeRejectedError,
  UpgradeCooldownError,
  UpgradeCommitUnconfirmedError,
  compareSemver,
  normalizeTargetVersion,
  filterRpcRegistryUrl,
  readCurrentRelease,
  writeCurrentRelease,
  deleteCurrentRelease,
  readBlockedRelease,
  writeBlockedRelease,
  clearBlockedRelease,
  type BlockedReleaseRecord,
  type CurrentReleaseRecord,
  type StageReleaseOptions,
  defaultServiceExec,
  type ServiceExec,
  type ServiceOperationOptions,
  type ServiceOperationResult,
  type ServiceSpec,
} from '@helmx/env-io';
export * from './cli.js';
