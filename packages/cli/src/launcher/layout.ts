/** Install-root layout and defaults for the Hub launcher. */
import os from 'node:os'
import path from 'node:path'
import {
  assertDistTag, DEFAULT_BLOCKED_COOLDOWN_MS, hubLaunchConfigPath, hubLifecycleLockPath,
  hubLogPath, hubPidPath, resolveBlockedCooldownMs,
} from '@helmx/env-io'
import { assertInstallIsolation, resolveRegistryUrlForEnv } from '@helmx/env-io/hub-payload'

export { assertDistTag, assertInstallIsolation, resolveBlockedCooldownMs }
export const resolveRegistryUrl = resolveRegistryUrlForEnv
export const DEFAULT_PAYLOAD_PACKAGE = '@helmx/hub'

export const DEFAULTS = {
  healthTimeoutMs: 60_000,
  healthPollMs: 500,
  healthRequestTimeoutMs: 2_000,
  stopTimeoutMs: 20_000,
  stopEscalationWaitMs: 10_000,
  blockedCooldownMs: DEFAULT_BLOCKED_COOLDOWN_MS,
  npmInstallTimeoutMs: 300_000,
  payloadCheckTimeoutMs: 120_000,
  identityProbeTimeoutMs: 2_000,
  updateIntervalMs: 15 * 60 * 1000,
} as const

export interface LauncherPaths {
  root: string
  releasesDir: string
  pidPath: string
  launchConfigPath: string
  logDir: string
  hubLogPath: string
  lifecycleLockPath: string
}

export const pathsOf = (root: string): LauncherPaths => ({
  root,
  releasesDir: path.join(root, 'releases'),
  pidPath: hubPidPath(root),
  launchConfigPath: hubLaunchConfigPath(root),
  logDir: path.join(root, 'logs'),
  hubLogPath: hubLogPath(root),
  lifecycleLockPath: hubLifecycleLockPath(root),
})

export const resolveInstallRoot = (env: NodeJS.ProcessEnv): string =>
  env.HELMX_HUB_INSTALL_ROOT ? path.resolve(env.HELMX_HUB_INSTALL_ROOT) : path.join(os.homedir(), '.helmx-hub')

export const defaultHubDataDir = (env: NodeJS.ProcessEnv): string =>
  env.HELMX_DATA_DIR ? path.resolve(env.HELMX_DATA_DIR) : path.join(os.homedir(), '.helmx')

export function resolvePayloadPackageName(env: NodeJS.ProcessEnv): string {
  const value = env.HELMX_PAYLOAD_PACKAGE ?? DEFAULT_PAYLOAD_PACKAGE
  if (!value || !/^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/i.test(value)) {
    throw new Error(`invalid payload package name: "${value}"`)
  }
  return value
}
