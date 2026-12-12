/**
 * Read-only operator diagnostics (`helmx doctor`): inspects data directory & CLI token hygiene,
 * local Hub install snapshot, Hub reachability/auth status, configured models/defaults, and
 * registered compute nodes — zero disk mutations, zero secrets printed.
 */
import { existsSync } from 'node:fs'
import fsp from 'node:fs/promises'
import process from 'node:process'
import type { AuthStatus, ModelCatalog, NodeInfo } from '@helmx/protocol'
import { credentialsPath, loadCliCredential } from '../credentials.js'
import { CliError } from '../errors.js'
import { HubClient, resolveEndpoint } from '../hub-client.js'
import { requestCoreRoute } from './from-operations.js'
import type { CommandContext, CommandSpec } from './shared.js'
import { assertNoExtraPositionals, errMessage, printResult } from './shared.js'

export type DoctorCheckStatus = 'ok' | 'warn' | 'error' | 'info'

export interface DoctorCheck {
  id: 'data_dir' | 'local_hub' | 'hub' | 'models' | 'nodes'
  status: DoctorCheckStatus
  message: string
  hint?: string
  details?: Record<string, unknown>
}

export interface DoctorReport {
  ok: boolean
  hubUrl: string
  dataDir: string
  checks: DoctorCheck[]
}

function mkCheck(
  id: DoctorCheck['id'],
  status: DoctorCheckStatus,
  message: string,
  hint?: string,
  details?: Record<string, unknown>,
): DoctorCheck {
  return {
    id,
    status,
    message,
    ...(hint !== undefined ? { hint } : {}),
    ...(details !== undefined ? { details } : {}),
  }
}

async function checkDataDir(
  ctx: CommandContext,
): Promise<{ check: DoctorCheck; credential: { hubUrl?: string; token?: string } }> {
  const tokenFile = credentialsPath(ctx.dataDir)
  let dirExists = false
  try {
    dirExists = (await fsp.stat(ctx.dataDir)).isDirectory()
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      return {
        check: mkCheck(
          'data_dir',
          'error',
          `data directory is unreadable (${ctx.dataDir}): ${errMessage(err)}`,
          'Check HELMX_DATA_DIR path and directory permissions.',
        ),
        credential: {},
      }
    }
  }
  if (!dirExists) {
    return {
      check: mkCheck(
        'data_dir',
        'info',
        `data directory does not exist yet (${ctx.dataDir}); will be created on first Hub start or login`,
        undefined,
        { dataDir: ctx.dataDir, exists: false },
      ),
      credential: {},
    }
  }
  let credential: { hubUrl?: string; token?: string } = {}
  try {
    credential = await loadCliCredential(ctx.dataDir)
  } catch (err) {
    return {
      check: mkCheck('data_dir', 'error', errMessage(err), `Inspect or remove ${tokenFile}, then run "helmx login".`, {
        dataDir: ctx.dataDir,
        tokenFile,
      }),
      credential: {},
    }
  }
  if (existsSync(tokenFile) && process.platform !== 'win32') {
    try {
      const mode = (await fsp.stat(tokenFile)).mode & 0o777
      if (mode !== 0o600) {
        const oct = mode.toString(8).padStart(3, '0')
        return {
          check: mkCheck(
            'data_dir',
            'warn',
            `CLI token file permissions are ${oct}, expected 0600 (${tokenFile})`,
            `Tighten permissions with: chmod 600 ${tokenFile}`,
            { dataDir: ctx.dataDir, tokenFile, mode: oct },
          ),
          credential,
        }
      }
    } catch {
      // Non-fatal stat failure.
    }
  }
  const tokenSource = ctx.env['HELMX_TOKEN']
    ? 'HELMX_TOKEN env'
    : credential.token
      ? 'cli-token (0600)'
      : 'none'
  return {
    check: mkCheck(
      'data_dir',
      'ok',
      `data directory accessible (${ctx.dataDir}; token source: ${tokenSource})`,
      undefined,
      { dataDir: ctx.dataDir, exists: true, tokenSource },
    ),
    credential,
  }
}

async function checkLocalHub(ctx: CommandContext): Promise<DoctorCheck> {
  const { readLocalHubSnapshot, resolveInstallRoot } = await import('../launcher/index.js')
  const installRoot = resolveInstallRoot(ctx.env)
  if (!existsSync(installRoot)) {
    return mkCheck(
      'local_hub',
      'info',
      `no local Hub install root at ${installRoot} (expected for remote Hub or dev-mode setups)`,
      undefined,
      { installRoot, installed: false },
    )
  }
  try {
    const snap = await readLocalHubSnapshot({
      io: { env: ctx.env, out: () => {}, err: () => {} },
      root: installRoot,
      ...(ctx.io.fetchImpl !== undefined ? { fetchFn: ctx.io.fetchImpl } : {}),
    })
    if (snap.current === null) {
      return mkCheck(
        'local_hub',
        'info',
        `install root exists (${installRoot}) but no Hub release is committed`,
        'Run "helmx start" to install and start the local Hub.',
        { installRoot, installed: false },
      )
    }
    if (snap.running !== null && snap.running.alive) {
      const { version, pid, port, healthy } = snap.running
      const details = { installRoot, version, pid, port, healthy, logFile: snap.logFile }
      if (!healthy) {
        return mkCheck(
          'local_hub',
          'warn',
          `local Hub pid ${pid} (${version}) is alive on port ${port}, but health probe failed`,
          `Inspect ${snap.logFile} or run "helmx restart".`,
          details,
        )
      }
      const blockedNote = snap.blocked !== null ? `; update to ${snap.blocked.version} blocked` : ''
      return mkCheck(
        'local_hub',
        snap.blocked !== null ? 'warn' : 'ok',
        `local Hub running (pid ${pid}, version ${version}, port ${port}${blockedNote})`,
        snap.blocked !== null ? `Blocked update reason: ${snap.blocked.reason}` : undefined,
        details,
      )
    }
    return mkCheck(
      'local_hub',
      'warn',
      snap.running !== null
        ? `local Hub (${snap.current.version}) has a stale pid record (${snap.pidFile})`
        : `local Hub (${snap.current.version}) is installed but not running`,
      `Run "helmx start" (or "helmx start -d"), or inspect ${snap.logFile}.`,
      { installRoot, version: snap.current.version, running: false, logFile: snap.logFile },
    )
  } catch (err) {
    return mkCheck(
      'local_hub',
      'error',
      `local Hub metadata unreadable (${installRoot}): ${errMessage(err)}`,
      `Inspect launcher records under ${installRoot}.`,
      { installRoot },
    )
  }
}

async function checkModels(hub: HubClient): Promise<DoctorCheck> {
  try {
    const [catalog, defaults] = await Promise.all([
      requestCoreRoute<ModelCatalog>(hub, 'models.list'),
      requestCoreRoute<{ defaultModel?: string }>(hub, 'models.default_get'),
    ])
    const models = Array.isArray(catalog?.models) ? catalog.models : []
    const available = models.filter((m) => m.available !== false && m.disabled !== true)
    const defaultModel = typeof defaults?.defaultModel === 'string' ? defaults.defaultModel.trim() : ''
    const details = { total: models.length, available: available.length, defaultModel: defaultModel || null }
    if (available.length === 0) {
      return mkCheck(
        'models',
        'warn',
        'no available models configured on the Hub',
        'Check providers with "helmx models providers" and configure an API key with "helmx credentials set <id>".',
        details,
      )
    }
    if (defaultModel === '') {
      return mkCheck(
        'models',
        'warn',
        `${available.length} model(s) available, but no global default model is set`,
        'Set one with: helmx models default --set <provider/model>',
        details,
      )
    }
    return mkCheck('models', 'ok', `${available.length} model(s) available; default: ${defaultModel}`, undefined, {
      total: models.length,
      available: available.length,
      defaultModel,
    })
  } catch (err) {
    return mkCheck('models', 'error', `failed to query models: ${errMessage(err)}`)
  }
}

async function checkNodes(hub: HubClient): Promise<DoctorCheck> {
  try {
    const nodes = await requestCoreRoute<NodeInfo[]>(hub, 'nodes.list')
    if (!Array.isArray(nodes)) return mkCheck('nodes', 'error', 'Hub returned an invalid node list')
    const online = nodes.filter((n) => n.online)
    const offline = nodes.filter((n) => !n.online)
    if (offline.length > 0) {
      const offlineIds = offline.map((n) => n.id)
      return mkCheck(
        'nodes',
        'warn',
        `${online.length}/${nodes.length} node(s) online (offline: ${offlineIds.join(', ')})`,
        'Inspect offline machines with "helmx-node status" or "helmx-node doctor".',
        { total: nodes.length, online: online.length, offlineIds },
      )
    }
    return mkCheck('nodes', 'ok', `${online.length}/${nodes.length} node(s) online`, undefined, {
      total: nodes.length,
      online: online.length,
    })
  } catch (err) {
    return mkCheck('nodes', 'error', `failed to query nodes: ${errMessage(err)}`)
  }
}

const STATUS_LABEL: Record<DoctorCheckStatus, string> = { ok: 'OK  ', warn: 'WARN', error: 'FAIL', info: 'INFO' }

export function doctorCommands(): CommandSpec[] {
  return [
    {
      path: ['doctor'],
      description: 'Run read-only diagnostics on local data dir, Hub reachability/auth, models, and nodes',
      async run(ctx: CommandContext) {
        assertNoExtraPositionals(ctx.positionals, 0)
        const dataResult = await checkDataDir(ctx)
        const hub = new HubClient(resolveEndpoint(ctx.env, dataResult.credential), ctx.io)
        const checks: DoctorCheck[] = [dataResult.check, await checkLocalHub(ctx)]

        let authenticated = false
        try {
          const auth = await requestCoreRoute<AuthStatus>(hub, 'auth.status', {}, { auth: 'optional' })
          if (!auth.configured) {
            checks.push(
              mkCheck(
                'hub',
                'warn',
                `Hub reachable (${hub.baseUrl}), but admin password is not configured yet`,
                'Run "helmx setup" to initialize the admin password and log in.',
                { hubUrl: hub.baseUrl, configured: false, authenticated: false },
              ),
            )
          } else if (!auth.authenticated) {
            checks.push(
              mkCheck(
                'hub',
                'warn',
                `Hub reachable (${hub.baseUrl}) and configured, but CLI is not logged in`,
                'Run "helmx login" or set HELMX_TOKEN.',
                { hubUrl: hub.baseUrl, configured: true, authenticated: false },
              ),
            )
          } else {
            authenticated = true
            checks.push(
              mkCheck('hub', 'ok', `Hub reachable and authenticated (${hub.baseUrl})`, undefined, {
                hubUrl: hub.baseUrl,
                configured: true,
                authenticated: true,
              }),
            )
          }
        } catch (err) {
          const isUnreachable = err instanceof CliError && err.code === 'hub_unreachable'
          checks.push(
            mkCheck(
              'hub',
              'error',
              errMessage(err),
              isUnreachable
                ? 'Start the local Hub with "helmx start" or verify HELMX_HUB_URL.'
                : 'Verify Hub health and endpoint configuration.',
              { hubUrl: hub.baseUrl, code: err instanceof CliError ? err.code : 'internal_error' },
            ),
          )
        }

        if (authenticated) {
          checks.push(...(await Promise.all([checkModels(hub), checkNodes(hub)])))
        } else {
          checks.push(
            mkCheck('models', 'info', 'skipped (Hub must be reachable and authenticated)'),
            mkCheck('nodes', 'info', 'skipped (Hub must be reachable and authenticated)'),
          )
        }

        const report: DoctorReport = {
          ok: !checks.some((c) => c.status === 'error'),
          hubUrl: hub.baseUrl,
          dataDir: ctx.dataDir,
          checks,
        }
        if (ctx.json) {
          printResult(ctx, report)
          return report.ok ? 0 : 1
        }
        ctx.io.out(`helmx doctor (hub=${report.hubUrl}, dataDir=${report.dataDir})\n`)
        for (const c of report.checks) {
          ctx.io.out(`  [${STATUS_LABEL[c.status]}] ${c.id}: ${c.message}\n`)
          if (c.hint !== undefined) ctx.io.out(`         hint: ${c.hint}\n`)
        }
        const hasWarnings = report.checks.some((c) => c.status === 'warn')
        ctx.io.out(
          !report.ok
            ? 'doctor result: errors found; address the FAIL items above and retry\n'
            : hasWarnings
              ? 'doctor result: passed with warnings\n'
              : 'doctor result: all checks passed\n',
        )
        return report.ok ? 0 : 1
      },
    },
  ]
}
