/** Install-root layout and defaults for the Hub launcher. */
import { readLaunchConfig, resolveEffectiveLaunchConfig, type LaunchConfig } from '@helmx/env-io'
import os from 'node:os'
import path from 'node:path'
export const DEFAULT_PAYLOAD_PACKAGE = '@helmx/hub'

export const DEFAULTS = {
  healthTimeoutMs: 60_000,
  healthPollMs: 500,
  healthRequestTimeoutMs: 2_000,
  stopTimeoutMs: 20_000,
  stopEscalationWaitMs: 10_000,
  identityProbeTimeoutMs: 2_000,
} as const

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

/** Read afresh for each phase: the saved config may change while an update is staging. */
export async function launchConfig(root: string, env: NodeJS.ProcessEnv, flags?: LaunchConfig) {
  return resolveEffectiveLaunchConfig({ flags, env, saved: await readLaunchConfig(root) })
}
