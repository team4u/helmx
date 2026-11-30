/** OS startup service management for the local Hub (`launchd` / `systemd --user` / `schtasks`). */
import { realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  installOsService,
  uninstallOsService,
  getOsServiceStatus,
  type OsServiceProfile,
  type OsServiceStatus,
  type ServiceOperationOptions,
} from '@helmx/env-io'
import { flagValue } from '../args.js'
import { CliError } from '../errors.js'
import { assertNoExtraPositionals, requirePositional, type CommandSpec } from './shared.js'

const ACTIONS = ['install', 'uninstall', 'status'] as const
type ServiceAction = (typeof ACTIONS)[number]

/**
 * Resolve the compiled CLI entrypoint (`dist/index.js`, or bundled `index.js`) required by OS
 * service managers (which invoke `node <entry> start` without `tsx`). Rejects unbuilt `.ts` source
 * with `missing_build` (mirrors `@helmx/node` `resolveServiceEntry`).
 */
export function resolveCliServiceEntry(selfPath: string = fileURLToPath(import.meta.url)): string {
  const self = path.resolve(selfPath)
  // Single-file npm deliverable (`.../index.js`) or already `dist/index.js`.
  // Use `realpathSync.native` so Windows 8.3 short paths (e.g. RUNNER~1) and symlinks expand
  // to the same OS-canonical path as `fs.promises.realpath` when the file exists on disk.
  if (path.basename(self) === 'index.js') {
    try {
      return realpathSync.native(self)
    } catch {
      return self
    }
  }
  const candidates = [
    path.resolve(path.dirname(self), '..', 'index.js'),
    path.resolve(path.dirname(self), '..', '..', 'dist', 'index.js'),
  ]
  for (const candidate of candidates) {
    try {
      return realpathSync.native(candidate)
    } catch {
      // Try next compiled artifact candidate.
    }
  }
  const expected = candidates[candidates.length - 1]!
  throw new CliError(
    `service entrypoint must be the compiled artifact (${expected}), which was not found while running from source; run pnpm build in the repository first`,
    'missing_build',
  )
}

/** Hub service identity and invocation: `helmx start` in the foreground under the OS supervisor. */
function hubServiceProfile(dataDir: string, explicitDataDir?: string): OsServiceProfile {
  return {
    darwinLabel: 'ai.helmx.hub',
    linuxUnit: 'helmx-hub.service',
    winTask: 'HelmxHub',
    description: 'Helmx Hub',
    cliArgs: ['start', ...(explicitDataDir !== undefined && explicitDataDir !== '' ? ['--data-dir', dataDir] : [])],
    logPath: path.join(dataDir, 'hub-service.log'),
  }
}

export interface HubServiceActionOptions {
  serviceEntry?: string
  serviceOptions?: Partial<ServiceOperationOptions>
  launcherRoot?: string
  isAlive?: (pid: number) => boolean
}

async function stopLingeringHubIfPresent(
  ctx: Parameters<NonNullable<CommandSpec['run']>>[0],
  options: HubServiceActionOptions,
): Promise<number | undefined> {
  const launcher = await import('../launcher/index.js')
  const root = options.launcherRoot ?? launcher.resolveInstallRoot(ctx.env)
  const existing = await launcher.readPidRecord(root)
  if (existing === null) return undefined
  const io = options.isAlive !== undefined ? { ...ctx.io, isAlive: options.isAlive } : ctx.io
  try {
    const stopped = await launcher.stopHubGraceful(root, io)
    return stopped.wasRunning ? stopped.pid : undefined
  } catch (error) {
    if (error instanceof launcher.UsageError) throw new CliError(error.message, error.code)
    throw error
  }
}

export async function runHubServiceAction(
  action: ServiceAction,
  ctx: Parameters<NonNullable<CommandSpec['run']>>[0],
  dataDirFlag: string | undefined,
  options: HubServiceActionOptions = {},
): Promise<number> {
  const dataDir = dataDirFlag !== undefined ? path.resolve(ctx.cwd, dataDirFlag) : ctx.dataDir
  const entry = options.serviceEntry ?? resolveCliServiceEntry()
  const serviceOpts = options.serviceOptions ?? {}

  if (action === 'install') {
    let stoppedPreviousPid: number | undefined
    const result = await installOsService(entry, dataDir, hubServiceProfile(dataDir, dataDirFlag), {
      ...serviceOpts,
      env: serviceOpts.env ?? ctx.env,
      beforeStart: async () => {
        if (serviceOpts.beforeStart !== undefined) await serviceOpts.beforeStart()
        stoppedPreviousPid = await stopLingeringHubIfPresent(ctx, options)
      },
    })
    if (!result.ok) {
      throw new CliError(result.message, 'service_error', 1, { action, ...result })
    }
    if (ctx.json) {
      ctx.io.out(
        `${JSON.stringify({ action, ...result, ...(stoppedPreviousPid !== undefined ? { stoppedPreviousPid } : {}) }, null, 2)}\n`,
      )
    } else {
      const lingerLine =
        result.lingerEnabled !== undefined
          ? [
              `linger:  ${
                result.lingerEnabled
                  ? result.lingerAutoEnabled
                    ? 'enabled (auto-enabled)'
                    : 'enabled'
                  : 'disabled (service will stop on SSH logout)'
              }`,
            ]
          : []
      const lines = [
        ...(stoppedPreviousPid !== undefined ? [`stopped previous hub (pid ${stoppedPreviousPid})`] : []),
        result.message,
        `config:  ${result.configPath}`,
        ...(result.targetPath !== undefined ? [`active:  ${result.targetPath}`] : []),
        ...(result.nodePath !== undefined ? [`node:    ${result.nodePath}`] : []),
        ...(result.platform !== 'win32' ? [`path:    ${result.envPath ?? '(not set)'}`] : []),
        ...lingerLine,
        ...(result.startWarning !== undefined ? [`warn:    ${result.startWarning}`] : []),
        'the service runs "helmx start" (foreground); the OS supervisor restarts it on failure and at login',
        ...(result.lingerWarning !== undefined ? ['', `WARNING: ${result.lingerWarning}`] : []),
      ]
      ctx.io.out(`${lines.join('\n')}\n`)
    }
    return 0
  }
  if (action === 'uninstall') {
    const result = await uninstallOsService(entry, dataDir, hubServiceProfile(dataDir), serviceOpts)
    if (!result.ok) {
      throw new CliError(result.message, 'service_error', 1, { action, ...result })
    }
    const stoppedPreviousPid = await stopLingeringHubIfPresent(ctx, options)
    if (ctx.json) {
      ctx.io.out(
        `${JSON.stringify({ action, ...result, ...(stoppedPreviousPid !== undefined ? { stoppedPreviousPid } : {}) }, null, 2)}\n`,
      )
    } else {
      const lines = [
        ...(stoppedPreviousPid !== undefined ? [`stopped hub (pid ${stoppedPreviousPid})`] : []),
        result.message,
      ]
      ctx.io.out(`${lines.join('\n')}\n`)
    }
    return 0
  }
  const status: OsServiceStatus = await getOsServiceStatus(entry, dataDir, hubServiceProfile(dataDir), serviceOpts)
  if (ctx.json) {
    ctx.io.out(`${JSON.stringify({ action, ...status }, null, 2)}\n`)
    return 0
  }
  const lines = [
    `platform:  ${status.platform}`,
    `installed: ${status.installed === null ? 'unknown (query failed)' : status.installed ? 'yes' : 'no'}`,
    `running:   ${status.running}`,
    ...(status.platform !== 'win32' && (status.envPath !== undefined || status.installed === true)
      ? [`path:      ${status.envPath ?? '(not set)'}`]
      : []),
    `config:    ${status.configPath}`,
    ...(status.lingerWarning !== undefined ? [`warn:      ${status.lingerWarning}`] : []),
  ]
  if (status.detail !== undefined && status.detail !== '') lines.push(status.detail)
  ctx.io.out(`${lines.join('\n')}\n`)
  return 0
}

export const serviceCommands: CommandSpec[] = [
  {
    path: ['service'],
    description: 'Manage the OS startup service for the local Hub (install | uninstall | status)',
    positional: '<install|uninstall|status>',
    flags: [{ name: 'data-dir', type: 'string', help: 'Hub data directory the service runs with (default ~/.helmx or HELMX_DATA_DIR)' }],
    async run(ctx) {
      assertNoExtraPositionals(ctx.positionals, 1)
      const action = requirePositional(ctx.positionals, 0, 'service action (install | uninstall | status)')
      if (!ACTIONS.includes(action as ServiceAction)) {
        throw new CliError(`unknown service action "${action}" (expected install, uninstall, or status)`, 'invalid_argument')
      }
      const value = flagValue<string>(ctx.flags, 'data-dir')
      if (value?.trim() === '') throw new CliError('--data-dir requires a non-empty value', 'invalid_flag_value')
      return await runHubServiceAction(action as ServiceAction, ctx, value)
    },
  },
]
