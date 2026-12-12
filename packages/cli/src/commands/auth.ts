/**
 * Auth commands: setup / login / status.
 * Driven by `@helmx/protocol` `AUTH_CORE_OPERATIONS` via `commandsFromOperations`.
 */
import { existsSync } from 'node:fs'
import { AUTH_CORE_OPERATIONS, type AuthStatus, type AuthToken } from '@helmx/protocol'
import { flagValue } from '../args.js'
import { credentialsPath, updateCliCredentials } from '../credentials.js'
import { CliError } from '../errors.js'
import type { LocalHubSnapshot } from '../launcher/index.js'
import { printValue } from '../output.js'
import { commandsFromOperations } from './from-operations.js'
import type { CommandContext, CommandSpec } from './shared.js'
import { assertNoExtraPositionals, printResult, resolveSecretValue } from './shared.js'

function formatLocalHubLines(snapshot: LocalHubSnapshot | null): string[] {
  if (snapshot === null || snapshot.current === null) return ['local hub:  not installed (helmx start)']
  const running =
    snapshot.running !== null && snapshot.running.alive
      ? `running (pid ${snapshot.running.pid}, ${snapshot.running.version}) on port ${snapshot.running.port}${snapshot.running.healthy ? '' : ' (health probe failed)'}`
      : snapshot.running !== null
        ? 'recorded but not alive (stale pid record)'
        : 'not running'
  return [
    `local hub:  ${running}`,
    `installed:  ${snapshot.current.version} (updated ${snapshot.current.updatedAt})`,
    ...(snapshot.blocked !== null
      ? [`blocked:    ${snapshot.blocked.version} since ${snapshot.blocked.at} (${snapshot.blocked.reason})`]
      : []),
    `log:        ${snapshot.logFile}`,
  ]
}

const PASSWORD_FLAG = [
  {
    name: 'password',
    type: 'string' as const,
    required: false,
    help: 'admin password (prompts masked in a TTY or reads a line from stdin when omitted)',
  },
]

const resolvePasswordInput = async (_input: Record<string, unknown>, ctx: CommandContext) => ({
  password: await resolveSecretValue(ctx, flagValue<string>(ctx.flags, 'password'), {
    flagName: 'password',
    prompt: 'Password: ',
    missingCode: 'missing_password',
  }),
})

async function saveAuthTokenResult(ctx: CommandContext, result: unknown): Promise<void> {
  const token = (result as Partial<AuthToken> | null | undefined)?.token
  if (typeof token !== 'string' || token.length === 0) {
    throw new CliError('Hub did not return a token (missing string field "token" in response)', 'invalid_response')
  }
  const hub = await ctx.hub()
  await updateCliCredentials(ctx.dataDir, { hubUrl: hub.baseUrl, token })
  if (ctx.json) printValue(ctx.io, { token }, true)
  else ctx.io.out(`Logged in to ${hub.baseUrl} (credentials saved to ${credentialsPath(ctx.dataDir)})\n`)
}

export function authCommands(): CommandSpec[] {
  return commandsFromOperations(AUTH_CORE_OPERATIONS, {
    description: {
      'auth.setup': 'Initialize the admin password and log in (POST /api/auth/setup)',
      'auth.login': 'Log in and save credentials (POST /api/auth/login)',
    },
    extraFlags: { 'auth.setup': PASSWORD_FLAG, 'auth.login': PASSWORD_FLAG },
    auth: { 'auth.setup': false, 'auth.login': false },
    skipSchemaValidation: new Set(['auth.setup', 'auth.login']),
    validateInput: { 'auth.setup': resolvePasswordInput, 'auth.login': resolvePasswordInput },
    formatResult: { 'auth.setup': saveAuthTokenResult, 'auth.login': saveAuthTokenResult },
    customHandlers: {
      status: {
        description: 'View authentication status (GET /api/auth/status) plus the local Hub lifecycle snapshot',
        async run(ctx: CommandContext) {
          assertNoExtraPositionals(ctx.positionals, 0)
          const { readLocalHubSnapshot, resolveInstallRoot } = await import('../launcher/index.js')
          const installRoot = resolveInstallRoot(ctx.env)
          const readSnapshot = async (): Promise<LocalHubSnapshot | null> =>
            existsSync(installRoot)
              ? await readLocalHubSnapshot({
                  io: { env: ctx.env, out: () => {}, err: () => {} },
                  root: installRoot,
                  ...(ctx.io.fetchImpl !== undefined ? { fetchFn: ctx.io.fetchImpl } : {}),
                })
              : null
          const hub = await ctx.hub()
          let res: AuthStatus
          try {
            res = await hub.request<AuthStatus>('GET', '/api/auth/status', { auth: 'optional' })
          } catch (err) {
            if (!(err instanceof CliError) || err.code !== 'hub_unreachable') throw err
            const snapshot = await readSnapshot().catch(() => null)
            if (ctx.json) {
              throw new CliError(err.message, err.code, 1, {
                hubUrl: hub.baseUrl,
                ...(snapshot !== null ? { localHub: snapshot } : {}),
              })
            }
            ctx.io.out(
              [
                `hub:        unreachable (${hub.baseUrl})`,
                `detail:     ${err.message}`,
                ...formatLocalHubLines(snapshot),
                'hint:       run "helmx start" to start the local Hub, or check HELMX_HUB_URL',
              ].join('\n') + '\n',
            )
            return 1
          }
          const snapshot = await readSnapshot()
          if (ctx.json) {
            printResult(ctx, { ...res, ...(snapshot !== null ? { localHub: snapshot } : {}) })
            return
          }
          printResult(ctx, res)
          ctx.io.out(`${formatLocalHubLines(snapshot).join('\n')}\n`)
        },
      },
    },
  })
}
