/**
 * Plugin commands: driven by `@helmx/protocol` `PLUGIN_CORE_OPERATIONS` via `commandsFromOperations`,
 * composed with streaming/bundle (`plugins-doc.ts`), local offline DX (`plugins-init.ts`,
 * `plugins-types.ts`, `plugins-build.ts`), and `actions list`.
 */
import {
  PLUGIN_CORE_OPERATIONS,
  isAbsoluteTargetPath,
  isCoreNamespace,
  stripBuiltinNamespace,
  type ActionManifest,
  type PluginConfigCatalogEntry,
  type PluginDoctorReport,
  type PluginInstallResult,
  type PluginReloadResult,
  type PluginRemoveResult,
  type PluginRescanResult,
  type PluginSummary,
  type PluginUpdateResult,
} from '@helmx/protocol'
import { CliError } from '../errors.js'
import { formatTableHuman, resolveDisplayString } from '../output.js'
import { commandsFromOperations, requestCoreRoute } from './from-operations.js'
import { pluginsBuildCommand } from './plugins-build.js'
import { pluginsClientCommand, pluginsDocCommand } from './plugins-doc.js'
import { pluginsInitCommand } from './plugins-init.js'
import { pluginsTypesCommand } from './plugins-types.js'
import { schemaFlag } from './schema-flag-overrides.js'
import type { CommandContext, CommandSpec } from './shared.js'
import {
  assertNoExtraPositionals,
  coerceMetaFlag,
  defineSafeProperty,
  errMessage,
  parseKeyValues,
  printResult,
  repeatedValues,
  requirePositional,
} from './shared.js'

const PLUGIN_UPDATE_SPEC = PLUGIN_CORE_OPERATIONS.find((op) => op.key === 'plugins.update')!

const renderActionsTable = formatTableHuman<ActionManifest>([
  { label: 'action', value: (a) => `${a.pluginId}.${a.id}` },
  {
    label: 'cli',
    value: (a) => {
      if (a.cli?.hidden === true || a.visibility === 'ui' || a.visibility === 'internal') return '(hidden)'
      if (isCoreNamespace(a.pluginId)) {
        return a.cli?.command?.length ? `helmx ${a.cli.command.join(' ')}` : '(hidden)'
      }
      return `helmx ${(a.cli?.command ?? [stripBuiltinNamespace(a.pluginId), a.id]).join(' ')}`
    },
  },
  { label: 'description', value: (a) => a.cli?.description ?? a.description },
])

const ACTIONS_LIST_COMMAND: CommandSpec = {
  path: ['actions', 'list'],
  description: 'List registered plugin actions (GET /api/actions)',
  async run(ctx: CommandContext) {
    assertNoExtraPositionals(ctx.positionals, 0)
    const list = await (await ctx.hub()).get<ActionManifest[]>('/api/actions')
    if (ctx.json) printResult(ctx, list)
    else renderActionsTable(ctx, list)
  },
}

function enrichPluginInUseError(err: unknown): unknown {
  if (!(err instanceof CliError) || err.code !== 'plugin_in_use') return err
  const raw =
    err.details !== null && typeof err.details === 'object'
      ? (err.details as { usages?: unknown }).usages
      : undefined
  const usages = Array.isArray(raw)
    ? raw.filter(
        (u): u is { kind: string; id: string; label: string } =>
          u !== null &&
          typeof u === 'object' &&
          typeof u.kind === 'string' &&
          typeof u.id === 'string' &&
          typeof u.label === 'string',
      )
    : []
  if (usages.length === 0) return err
  const lines = [
    err.message,
    'Occupied persistent resources:',
    ...usages.map((u) => `  - [${u.kind}] ${u.id}: ${u.label}`),
    'Pass --force to disable anyway (live in-flight tasks still cannot be bypassed).',
  ]
  return new CliError(lines.join('\n'), err.code, err.exitCode, err.details)
}

/**
 * Destructive removal confirmation: --yes and --json proceed non-interactively; TTY prompts one line;
 * non-TTY without --yes rejects explicitly — never hangs waiting for input on unattended pipes.
 */
async function confirmRemove(ctx: CommandContext, assumedYes: boolean, pluginId: string): Promise<void> {
  if (ctx.json || assumedYes) return
  if (ctx.io.stdin.isTTY !== true) {
    throw new CliError(
      `removing ${pluginId} is destructive (deletes Hub host install directory irreversibly): pass --yes in non-interactive environments`,
      'confirmation_required',
    )
  }
  const prompt = `Remove plugin ${pluginId} and its install directory (irreversible)? Type yes to confirm: `
  const answer =
    ctx.io.stdin.readLine !== undefined
      ? await ctx.io.stdin.readLine(prompt)
      : (ctx.io.err(prompt), await ctx.io.stdin.readAll())
  const normalized = answer.trim().toLowerCase()
  if (normalized !== 'y' && normalized !== 'yes') {
    throw new CliError('cancelled: removal not confirmed', 'not_confirmed')
  }
}

async function runPluginsConfig(ctx: CommandContext): Promise<void> {
  const id = requirePositional(ctx.positionals, 0, 'id')
  assertNoExtraPositionals(ctx.positionals, 1)
  const hasInput = ctx.flags.has('input')
  const sets = repeatedValues(ctx.flags, 'set')
  const unsets = repeatedValues(ctx.flags, 'unset')
  for (const key of unsets) {
    if (key.length === 0 || key.includes('=')) {
      throw new CliError(
        `--unset must be a config key name (non-empty, without =), got "${key}"`,
        'invalid_flag_value',
      )
    }
  }
  const hub = await ctx.hub()
  if (!hasInput && sets.length === 0 && unsets.length === 0) {
    printResult(ctx, await requestCoreRoute(hub, 'plugins.config_get', { id }))
    return
  }
  const setValues = parseKeyValues(sets, 'set')
  for (const key of unsets) {
    if (Object.hasOwn(setValues, key)) {
      throw new CliError(`--set and --unset cannot target the same key: ${key}`, 'conflicting_flags')
    }
  }
  const values: Record<string, unknown> = Object.create(null)
  if (hasInput) {
    for (const [k, v] of Object.entries(coerceMetaFlag(ctx.flags.get('input'), 'input'))) {
      defineSafeProperty(values, k, v)
    }
  }
  for (const [k, v] of Object.entries(setValues)) defineSafeProperty(values, k, v)
  for (const key of unsets) defineSafeProperty(values, key, null)
  printResult(ctx, await requestCoreRoute(hub, 'plugins.config_set', { id, values }))
}

async function runPluginsUpdate(ctx: CommandContext): Promise<void> {
  const all = ctx.flags.get('all') === true
  const hasSource = ctx.flags.has('source')
  const rawSource = ctx.flags.get('source')
  const id = ctx.positionals[0]
  if (all && id !== undefined) throw new CliError('<id> and --all are mutually exclusive', 'conflicting_flags')
  if (all && hasSource) throw new CliError('--all and --source are mutually exclusive', 'conflicting_flags')
  if (!all && id === undefined) throw new CliError('missing target: provide <id> or --all', 'missing_id')
  assertNoExtraPositionals(ctx.positionals, id !== undefined ? 1 : 0)
  if (hasSource && (typeof rawSource !== 'string' || rawSource.trim() === '')) {
    throw new CliError('--source cannot be empty', 'invalid_flag_value')
  }
  const source = typeof rawSource === 'string' ? rawSource.trim() : undefined
  const hub = await ctx.hub()
  const ver = (v: string): string => (v === '' ? 'unknown version' : v)
  if (!all) {
    const reqPath = `/api/plugins/${encodeURIComponent(id!)}/update`
    const result =
      source !== undefined
        ? await hub.post<PluginUpdateResult>(reqPath, { source })
        : await hub.post<PluginUpdateResult>(reqPath)
    if (ctx.json) {
      printResult(ctx, result)
      return
    }
    const line = result.changed
      ? `Updated ${result.record.pluginId}: ${ver(result.previousVersion)} -> ${ver(result.record.version)}\n`
      : `${result.record.pluginId} source unchanged; no update (current ${ver(result.record.version)})\n`
    ctx.io.out(
      `${line}Install directory (Hub host): ${result.record.installPath}; status: ${result.summary.enabled ? 'enabled' : 'disabled'}\n`,
    )
    return
  }
  const list = await requestCoreRoute<PluginSummary[]>(hub, 'plugins.list')
  const managed = Array.isArray(list) ? list.filter((p) => p.managed !== undefined) : []
  if (managed.length === 0) {
    if (ctx.json) printResult(ctx, { total: 0, updated: 0, unchanged: 0, failed: 0, results: [] })
    else ctx.io.out('No managed external plugins installed.\n')
    return
  }
  const results: Array<{
    pluginId: string
    status: 'updated' | 'unchanged' | 'failed'
    result?: PluginUpdateResult
    error?: { code: string; message: string }
  }> = []
  let updated = 0
  let unchanged = 0
  let failed = 0
  for (const [i, plugin] of managed.entries()) {
    try {
      const result = await hub.post<PluginUpdateResult>(`/api/plugins/${encodeURIComponent(plugin.id)}/update`)
      if (result.changed) updated += 1
      else unchanged += 1
      results.push({ pluginId: plugin.id, status: result.changed ? 'updated' : 'unchanged', result })
      if (!ctx.json) {
        ctx.io.out(
          result.changed
            ? `[${i + 1}/${managed.length}] Updated ${plugin.id}: ${ver(result.previousVersion)} -> ${ver(result.record.version)}\n`
            : `[${i + 1}/${managed.length}] Unchanged ${plugin.id} (${ver(result.record.version)})\n`,
        )
      }
    } catch (err) {
      failed += 1
      const code = err instanceof CliError ? err.code : 'plugin_package_update_failed'
      const message = errMessage(err)
      results.push({ pluginId: plugin.id, status: 'failed', error: { code, message } })
      if (!ctx.json) ctx.io.out(`[${i + 1}/${managed.length}] Failed ${plugin.id} (${code}): ${message}\n`)
    }
  }
  if (ctx.json) printResult(ctx, { total: managed.length, updated, unchanged, failed, results })
  else ctx.io.out(`Summary: ${updated} updated, ${unchanged} unchanged, ${failed} failed (${managed.length} total)\n`)
  if (failed > 0) {
    throw new CliError(`${failed} of ${managed.length} plugin update(s) failed`, 'plugin_update_partial_failed')
  }
}

export function pluginsCommands(): CommandSpec[] {
  return commandsFromOperations(PLUGIN_CORE_OPERATIONS, {
    description: {
      'plugins.disable':
        'Disable a plugin (POST /api/plugins/:id/disable; --force ignores persistent resource-in-use warnings)',
      'plugins.doctor':
        'Run static self-check on external plugin source (POST /api/plugins/doctor; loads, registers, and compiles client)',
      'plugins.install':
        'Install and register an external plugin package from npm/git/local path (POST /api/plugins/install; disabled by default unless --enable; reinstalling the same canonical local directory performs an idempotent hot update preserving ctx.doc data). source is resolved on the Hub host; enabled plugins run trusted code in-process with no sandbox',
      'plugins.remove':
        'Remove a managed external plugin package (POST /api/plugins/:id/remove; disables plugin and deletes its Hub install directory and record irreversibly). Prompts for confirmation on TTY; pass --yes non-interactively',
    },
    positional: { 'plugins.doctor': '[<id> | <dir>]' },
    extraFlags: {
      'plugins.remove': [{ name: 'yes', type: 'boolean', help: 'skip confirmation prompt (for non-interactive/scripted usage)' }],
    },
    flagHelp: {
      'plugins.disable': {
        force: 'force disable (ignore persistent config/resource warnings; live in-flight tasks still cannot be bypassed)',
      },
      'plugins.install': { enable: 'enable immediately after install (registered as disabled by default)' },
      'plugins.doctor': {
        path: 'absolute path to external plugin source directory (mutually exclusive with --id/<id>)',
        id: 'registered external plugin ID (server resolves its source directory; mutually exclusive with path)',
      },
    },
    parsePositionals: {
      'plugins.doctor': (input, ctx) => {
        const positional = ctx.positionals[0]
        const posIsPath = positional !== undefined && isAbsoluteTargetPath(positional)
        const pathDir =
          typeof input['path'] === 'string' && input['path'].length > 0
            ? input['path']
            : posIsPath
              ? positional
              : undefined
        const id =
          typeof input['id'] === 'string' && input['id'].length > 0
            ? input['id']
            : !posIsPath
              ? positional
              : undefined
        if (pathDir === undefined && id === undefined) {
          throw new CliError('missing target: provide <id>, --path <dir>, or an absolute-path positional', 'missing_id')
        }
        if (pathDir !== undefined && id !== undefined) {
          throw new CliError('id and directory path cannot both be provided', 'conflicting_flags')
        }
        const used = positional !== undefined && (posIsPath ? pathDir === positional : id === positional) ? 1 : 0
        assertNoExtraPositionals(ctx.positionals, used)
        delete input['path']
        delete input['id']
        if (pathDir !== undefined) input['path'] = pathDir
        else input['id'] = id
      },
    },
    skipSchemaValidation: new Set(['plugins.disable', 'plugins.install', 'plugins.remove', 'plugins.doctor']),
    validateInput: {
      'plugins.install': (input) => {
        if (typeof input['source'] !== 'string' || input['source'].trim() === '') {
          throw new CliError(
            '<source> cannot be empty (npm:<spec> / git:<repo>@<ref> / HTTPS Git URL / local path; parsed by Hub)',
            'invalid_flag_value',
          )
        }
        return input['enable'] === true ? { source: input['source'], enable: true } : { source: input['source'] }
      },
      'plugins.remove': async (input, ctx) => {
        await confirmRemove(ctx, ctx.flags.get('yes') === true, String(input['id']))
        return { id: input['id'] }
      },
    },
    buildTarget: {
      'plugins.disable': (input, _ctx, target) => ({
        method: target.method,
        path: target.path.split('?', 1)[0]!,
        body: input['force'] === true ? { force: true } : undefined,
      }),
    },
    onError: { 'plugins.disable': (err, input) => (input['force'] === true ? err : enrichPluginInUseError(err)) },
    formatHuman: {
      'plugins.list': formatTableHuman<PluginSummary>((rows) => [
        { label: 'id', value: (p) => p.id },
        { label: 'status', value: (p) => p.status ?? (p.enabled ? 'active' : 'disabled') },
        { label: 'name', value: (p) => resolveDisplayString(p.name) },
        ...(rows.some((p) => p.humanChannel !== undefined)
          ? [
              {
                label: 'channel',
                value: (p: PluginSummary) =>
                  p.humanChannel !== undefined ? resolveDisplayString(p.humanChannel.label) : '',
              },
            ]
          : []),
        {
          label: 'description',
          value: (p) => (p.description !== undefined ? resolveDisplayString(p.description) : ''),
        },
        { label: 'error', value: (p) => (p.error ? `${p.error.code} (${p.error.stage}): ${p.error.message}` : '') },
      ]),
      'plugins.config_catalog': formatTableHuman<PluginConfigCatalogEntry>([
        { label: 'pluginId', value: (e) => e.pluginId },
        { label: 'name', value: (e) => resolveDisplayString(e.pluginName) },
        { label: 'enabled', value: (e) => (e.enabled ? 'enabled' : 'disabled') },
        { label: 'fields', value: (e) => e.fields.map((f) => f.key).join(', ') },
      ]),
      'plugins.reload': (ctx, result) => {
        const r = result as PluginReloadResult
        ctx.io.out(
          `Reloaded ${r.pluginId} (generation ${r.generation}, enabled state preserved: ${r.wasEnabled ? 'enabled' : 'disabled'})\n`,
        )
        printResult(ctx, r.summary)
      },
      'plugins.rescan': (ctx, result) => {
        const r = result as PluginRescanResult
        if (r.registered.length === 0) {
          ctx.io.out('No new plugins found (already registered plugins and data-only directories are unchanged)\n')
        } else {
          ctx.io.out(`Registered ${r.registered.length} new plugin(s) (disabled by default):\n`)
          for (const id of r.registered) ctx.io.out(`  - ${id}\n`)
          ctx.io.out('Enable with: helmx plugins enable <id>\n')
        }
        ctx.io.out(`(skipped ${r.skipped} directory(ies); ${r.plugins.length} plugin(s) total)\n`)
      },
      'plugins.remove': (ctx, result) => {
        const r = result as PluginRemoveResult
        ctx.io.out(
          `Removed ${r.pluginId} (install record ${r.installId}; was ${r.wasEnabled ? 'enabled' : 'disabled'})\n`,
        )
        ctx.io.out(`Removed directory (Hub host): ${r.installPath}\n`)
      },
    },
    formatResult: {
      'plugins.install': (ctx, raw, input) => {
        const r = raw as PluginInstallResult
        if (ctx.json) {
          printResult(ctx, r)
          return r.enableError !== undefined ? 1 : 0
        }
        const pluginId = r.summary?.id ?? '(unknown)'
        const version = r.record?.version ?? ''
        const sourceRaw = r.record?.source?.raw ?? String(input['source'])
        ctx.io.out(`Installed ${pluginId}${version ? ` ${version}` : ''} (source: ${sourceRaw})\n`)
        if (r.record?.installPath !== undefined) ctx.io.out(`Install directory (Hub host): ${r.record.installPath}\n`)
        if (r.enableError !== undefined) {
          ctx.io.err(`Status: installed, but --enable failed [${r.enableError.code}]: ${r.enableError.message}\n`)
          throw new CliError(
            `installed ${pluginId}, but enable failed (${r.enableError.code}): ${r.enableError.message}`,
            r.enableError.code,
            1,
            r.enableError,
          )
        }
        ctx.io.out(
          r.summary?.enabled === true
            ? 'Status: enabled\n'
            : `Status: disabled (enable with: helmx plugins enable ${pluginId})\n`,
        )
      },
      'plugins.doctor': (ctx, raw) => {
        const report = raw as PluginDoctorReport
        if (ctx.json) {
          printResult(ctx, report)
        } else {
          const idTag = report.pluginId ? ` (id: ${report.pluginId})` : ''
          const reqTag = report.requestedId ? ` (target id: ${report.requestedId})` : ''
          ctx.io.out(`Plugin doctor: ${report.dir}${idTag}${reqTag}\n`)
          for (const check of report.checks) {
            ctx.io.out(
              check.error === undefined
                ? `  [ok] ${check.id} — ${check.label}\n`
                : `  [!!] ${check.id} — ${check.label}\n        ${check.error.code}: ${check.error.message}\n`,
            )
          }
          ctx.io.out(report.ok ? 'Result: all checks passed\n' : 'Result: failed checks found (see above)\n')
        }
        if (!report.ok) {
          const failedCount = report.checks.filter((c) => c.error !== undefined).length
          throw new CliError(`plugin doctor found failures (${failedCount} check(s))`, 'doctor_failed')
        }
      },
    },
    customHandlers: {
      'plugins config': {
        description:
          'View or update plugin config (GET returns {values,schema}; PUT sends {values}; --set key=value and --unset key are repeatable)',
        flags: [
          {
            name: 'input',
            type: 'json',
            required: false,
            help: 'full values JSON object (can be combined with --set; --set overrides matching keys)',
          },
          {
            name: 'set',
            type: 'string',
            repeated: true,
            help: 'set a single key=value (repeatable; values parsed as JSON bool/number when valid, otherwise string)',
          },
          {
            name: 'unset',
            type: 'string',
            repeated: true,
            help: 'reset a config key to its default (sends null to remove explicit override; repeatable)',
          },
        ],
        positional: '<id>',
        run: runPluginsConfig,
      },
      'plugins doc': pluginsDocCommand,
      'plugins update': {
        description:
          'Update an installed external plugin package (or --all managed packages) and reload (POST /api/plugins/:id/update; optional --source <source> switches/upgrades pinned sources while preserving plugin data)',
        flags: [
          {
            name: 'all',
            type: 'boolean',
            help: 'update all managed external plugins sequentially (mutually exclusive with <id> and --source)',
          },
          schemaFlag(PLUGIN_UPDATE_SPEC, 'source', {
            help: 'optional new package source to switch/upgrade to while preserving plugin data (single plugin only)',
          }),
        ],
        positional: '[<id>]',
        run: runPluginsUpdate,
      },
    },
    extraCommands: [
      pluginsClientCommand,
      pluginsInitCommand,
      pluginsTypesCommand,
      pluginsBuildCommand,
      ACTIONS_LIST_COMMAND,
    ],
  })
}
