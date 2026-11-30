/**
 * `@helmx/node`: cross-platform managed node daemon package (`helmx-node`).
 *
 * Exports daemon lifecycle (`createNodeDaemon`, `runNodeDaemonHandle`),
 * the per-connection environment RPC server (`createNodeEnvRpcServer`), upgrade/doctor/service
 * primitives, and the CLI runner (`runNodeCli`).
 */
export {
  createNodeEnvRpcServer,
  type NodeEnvRpcServer,
  type NodeEnvRpcServerOptions,
} from './daemon/env-rpc-server.js';
export {
  collectNodeHealth,
  createNodeDaemon,
  bindIdentityFromJoinToken,
  parseJoinToken,
  readNodeIdentity,
  resolveNodeDataDir,
  runNodeDaemonHandle,
  writeNodeIdentity,
  type HubSideFunctions,
  type NodeDaemon,
  type NodeDaemonOptions,
  type NodeIdentity,
} from './daemon/index.js';
export {
  runNodeDoctor,
  type NodeDoctorCheck,
  type NodeDoctorCheckStatus,
  type NodeDoctorOptions,
  type NodeDoctorReport,
} from './daemon/doctor.js';
export {
  UpgradeRejectedError,
  UpgradeCooldownError,
  UpgradeCommitUnconfirmedError,
  checkNodeUpgrade,
  compareSemver,
  normalizeTargetVersion,
  getNodeVersion,
  resolveEffectiveNodeVersion,
  filterRpcRegistryUrl,
  stageReleaseFromNpm,
  performNodeUpgrade,
  readCurrentRelease,
  writeCurrentRelease,
  deleteCurrentRelease,
  readBlockedRelease,
  writeBlockedRelease,
  clearBlockedRelease,
  type BlockedReleaseRecord,
  type CheckNodeUpgradeOptions,
  type CurrentReleaseRecord,
  type PerformNodeUpgradeOptions,
  type PreparedNodeReplacement,
  type StageReleaseOptions,
  type StagedNodeRelease,
} from './daemon/upgrader.js';
export {
  defaultServiceExec,
  getNodeServiceStatus,
  installNodeService,
  renderServiceSpec,
  uninstallNodeService,
  type ServiceExec,
  type ServiceOperationOptions,
  type ServiceOperationResult,
  type ServiceRunningState,
  type ServiceSpec,
  type NodeServiceSpecOptions,
  type NodeServiceStatus,
} from './daemon/service.js';
export {
  classifyFaultIsolation,
  extractDataDirArg,
  runNodeCli,
  runNodeCliEntry,
  isDirectRun,
  detectNodeInstallMode,
  resolveDaemonLaunchTarget,
  resolveServiceEntry,
  defaultSpawnDaemon,
  controlEndpoint,
  type NodeCliEntryOptions,
  type NodeCliIo,
  type DaemonReadyState,
  type PidRecord,
} from './cli.js';
