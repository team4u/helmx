/** Local Hub lifecycle commands: update / start / stop / restart. */
import path from 'node:path'
import { isStrictSemver } from '@helmx/protocol'
import { flagValue, type FlagSpec } from '../args.js'
import { CliError } from '../errors.js'
import { assertMutuallyExclusive } from '../schema-flags.js'
import { assertNoExtraPositionals, parsePositiveInt, type CommandSpec } from './shared.js'

const LAUNCH_FLAGS: readonly FlagSpec[] = [
  { name: 'registry', type: 'string', help: 'override the npm registry' },
  { name: 'port', type: 'string', help: 'local Hub listen port' },
  { name: 'host', type: 'string', help: 'local Hub listen address' },
  { name: 'data-dir', type: 'string', help: 'local Hub data directory' },
  { name: 'model', type: 'string', help: 'local Hub default model' },
  { name: 'web-dist-dir', type: 'string', help: 'local Web assets directory, or false to disable static hosting' },
  { name: 'health-timeout', type: 'string', help: 'Hub readiness timeout in milliseconds' },
]

function readNonEmptyFlag(flags: Map<string, unknown>, name: string): string | undefined {
  const value = flagValue<string>(flags, name)
  if (value?.trim() === '') throw new CliError(`--${name} requires a non-empty value`, 'invalid_flag_value')
  return value
}

function readBoundedIntFlag(flags: Map<string, unknown>, name: string, max: number): number | undefined {
  const value = readNonEmptyFlag(flags, name)
  if (value === undefined) return undefined
  const n = parsePositiveInt(value, `--${name}`, 'invalid_flag_value')
  if (n > max) throw new CliError(`--${name} must be at most ${max}`, 'invalid_flag_value')
  return n
}

const readLaunchOptions = (flags: Map<string, unknown>, cwd: string) => {
  const registry = readNonEmptyFlag(flags, 'registry')
  const dataDir = readNonEmptyFlag(flags, 'data-dir')
  return {
    registry,
    port: readBoundedIntFlag(flags, 'port', 65_535),
    host: readNonEmptyFlag(flags, 'host'),
    dataDir: dataDir === undefined ? undefined : path.resolve(cwd, dataDir),
    model: readNonEmptyFlag(flags, 'model'),
    webDistDir: readNonEmptyFlag(flags, 'web-dist-dir'),
    healthTimeoutMs: readBoundedIntFlag(flags, 'health-timeout', 2_147_483_647),
  }
}

function runLocal(action: 'cmdStart' | 'cmdStop' | 'cmdRestart'): CommandSpec['run'] {
  return async ({ flags, positionals, io, json, cwd }) => {
    assertNoExtraPositionals(positionals, 0)
    const launcher = await import('../launcher/index.js')
    const local = launcher.launcherContext(io)
    if (action === 'cmdStop') return launcher.cmdStop(local, { json })
    return launcher[action](local, {
      json,
      detached: flags.get('detached') === true,
      tag: readNonEmptyFlag(flags, 'channel'),
      ...readLaunchOptions(flags, cwd),
    })
  }
}

const CHECK_ALLOWED = new Set(['check', 'channel', 'registry', 'json', 'help'])

export const startCommands: CommandSpec[] = [
  {
    path: ['update'],
    description: 'Update the local Hub payload now and restart it (installs when nothing is committed)',
    flags: [
      { name: 'check', type: 'boolean', help: 'check the channel without installing or restarting' },
      { name: 'channel', type: 'string', help: 'npm dist-tag to follow, such as latest or beta' },
      { name: 'version', type: 'string', help: 'install an exact Hub version' },
      { name: 'tarball', type: 'string', help: 'install a local Hub archive with --version' },
      { name: 'force', type: 'boolean', help: 'reinstall, allow a downgrade, or update even when the Hub is busy' },
      ...LAUNCH_FLAGS,
    ],
    async run(ctx) {
      assertNoExtraPositionals(ctx.positionals, 0)
      const version = readNonEmptyFlag(ctx.flags, 'version')
      const tag = readNonEmptyFlag(ctx.flags, 'channel')
      const tarball = readNonEmptyFlag(ctx.flags, 'tarball')
      if (version !== undefined && !isStrictSemver(version)) throw new CliError('--version requires strict SemVer, such as 1.2.3', 'invalid_version')
      if (tarball !== undefined && version === undefined) throw new CliError('--tarball requires --version', 'tarball_requires_version')
      assertMutuallyExclusive(ctx.flags, [['channel', 'version']])
      const checkOnly = ctx.flags.get('check') === true
      if (checkOnly) {
        for (const name of ctx.flags.keys()) {
          if (!CHECK_ALLOWED.has(name)) throw new CliError(`--${name} is not supported with --check`, 'invalid_option_for_command')
        }
      }
      const flags = {
        version, tag, tarball: tarball === undefined ? undefined : path.resolve(ctx.cwd, tarball),
        json: ctx.json,
        force: ctx.flags.get('force') === true,
        ...readLaunchOptions(ctx.flags, ctx.cwd),
      }
      const { cmdCheck, cmdUpdate, launcherContext } = await import('../launcher/index.js')
      return (checkOnly ? cmdCheck : cmdUpdate)(launcherContext(ctx.io), flags)
    },
  },
  {
    path: ['start'],
    description: 'Start the local Helmx Hub (installs the payload first when nothing is committed yet)',
    flags: [
      { name: 'detached', short: 'd', type: 'boolean', help: 'run in the background (default: foreground with Ctrl+C to stop)' },
      { name: 'channel', type: 'string', help: 'npm dist-tag used for the bootstrap install (default latest)' },
      ...LAUNCH_FLAGS,
    ],
    run: runLocal('cmdStart'),
  },
  {
    path: ['stop'],
    description: 'Stop the local Hub gracefully (verified control channel first, pid identity proof fallback)',
    flags: [],
    run: runLocal('cmdStop'),
  },
  {
    path: ['restart'],
    description: 'Restart the local Hub (graceful stop, then start detached with the sticky launch configuration)',
    flags: [
      { name: 'channel', type: 'string', help: 'npm dist-tag used for a bootstrap install when none is committed' },
      ...LAUNCH_FLAGS,
    ],
    run: runLocal('cmdRestart'),
  },
]
