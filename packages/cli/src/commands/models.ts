/**
 * Model commands: models list / default / providers / refresh / filter.
 * Driven by `@helmx/protocol` `MODEL_CORE_OPERATIONS` via `commandsFromOperations`.
 */
import { MODEL_CORE_OPERATIONS, type ModelCatalog, type ModelProviderSummary, type ModelProviderTestResult } from '@helmx/protocol'
import { flagValue, type FlagSpec } from '../args.js'
import { CliError } from '../errors.js'
import { formatTableHuman } from '../output.js'
import { commandsFromOperations, requestCoreRoute } from './from-operations.js'
import type { CommandContext, CommandSpec } from './shared.js'
import { assertNoExtraPositionals, parseStringListFlag, printResult, repeatedValues } from './shared.js'

const DEFAULT_FLAGS: readonly FlagSpec[] = [
  { name: 'set', type: 'string', help: 'set global default model (provider/model; empty string to clear)' },
  {
    name: 'thinking',
    type: 'string',
    help: 'set global default thinking level (off/minimal/low/medium/high/xhigh/max; empty string to clear)',
  },
  {
    name: 'model-thinking',
    type: 'string',
    help: 'set a per-model thinking default (provider/model=level; modelId may contain slashes; empty level clears that model entry)',
  },
  { name: 'compaction', type: 'string', help: 'set global compaction model (provider/model; empty string to clear)' },
  {
    name: 'compaction-thinking',
    type: 'string',
    help: 'set global compaction thinking level (off/minimal/low/medium/high/xhigh/max; empty string to clear)',
  },
]

const FILTER_FLAGS: readonly FlagSpec[] = [
  { name: 'provider', type: 'string', help: 'target provider ID (only omitted when clearing all disabled entries)' },
  {
    name: 'disable',
    type: 'string',
    repeated: true,
    help: 'model ID to disable (repeatable; replaces the full disabled list for that provider)',
  },
  {
    name: 'clear',
    type: 'boolean',
    help: 'clear the disabled list for that provider (with --provider; clears all if omitted)',
  },
]

async function runModelsDefault(ctx: CommandContext): Promise<void> {
  assertNoExtraPositionals(ctx.positionals, 0)
  const body: Record<string, unknown> = {}
  for (const [flag, key] of [
    ['set', 'model'],
    ['thinking', 'thinkingLevel'],
    ['compaction', 'compactionModel'],
    ['compaction-thinking', 'compactionThinkingLevel'],
  ] as const) {
    const val = flagValue<string>(ctx.flags, flag)
    if (val !== undefined) body[key] = val
  }
  const modelThinking = flagValue<string>(ctx.flags, 'model-thinking')
  if (modelThinking !== undefined) {
    const eq = modelThinking.indexOf('=')
    if (eq <= 0) {
      throw new CliError(
        `--model-thinking expects provider/model=level (received '${modelThinking}')`,
        'invalid_flag_value',
      )
    }
    body['modelThinking'] = modelThinking.slice(0, eq)
    body['modelThinkingLevel'] = modelThinking.slice(eq + 1)
  }
  const hub = await ctx.hub()
  const route = Object.keys(body).length === 0 ? 'models.default_get' : 'models.default'
  printResult(ctx, await requestCoreRoute(hub, route, body))
}

async function runModelsFilter(ctx: CommandContext): Promise<void> {
  assertNoExtraPositionals(ctx.positionals, 0)
  const provider = flagValue<string>(ctx.flags, 'provider')
  const disable = repeatedValues(ctx.flags, 'disable')
  const clear = ctx.flags.get('clear') === true
  if (provider !== undefined && provider.trim() === '') {
    throw new CliError('--provider must be a non-empty string', 'invalid_flag_value')
  }
  const hub = await ctx.hub()
  if (disable.length === 0 && !clear) {
    const catalog = await requestCoreRoute<ModelCatalog>(hub, 'models.list')
    if (ctx.json) {
      const payload =
        provider === undefined ? catalog : { ...catalog, models: catalog.models.filter((m) => m.provider === provider) }
      printResult(ctx, payload)
      return
    }
    const disabled = catalog.models.filter(
      (m) => m.disabled === true && (provider === undefined || m.provider === provider),
    )
    printResult(ctx, disabled.length === 0 ? 'no disabled models' : disabled.map((m) => `${m.provider}/${m.modelId}`))
    return
  }
  if (clear && disable.length > 0) {
    throw new CliError('--clear and --disable are mutually exclusive', 'invalid_flag_value')
  }
  if (provider === undefined && disable.length > 0) {
    throw new CliError(
      'without --provider, only clearing all disabled entries is supported (cannot pass --disable)',
      'invalid_flag_value',
    )
  }
  const body = { ...(provider !== undefined ? { provider } : {}), disabledModels: clear ? [] : disable }
  printResult(ctx, await requestCoreRoute(hub, 'models.filter', body))
}

export function modelsCommands(): CommandSpec[] {
  return commandsFromOperations(MODEL_CORE_OPERATIONS, {
    description: {
      'models.refresh':
        'Refresh dynamic model catalog (POST /api/models/refresh; supports --provider, --providers, --force)',
      'models.test':
        'Verify read-only connection, auth, and catalog availability for a configured provider (POST /api/models/test)',
    },
    extraFlags: {
      'models.refresh': [
        {
          name: 'providers',
          type: 'string',
          help: 'comma-separated list or JSON array of provider IDs to refresh (mutually exclusive with --provider)',
        },
      ],
    },
    flagHelp: {
      'models.refresh': {
        provider: 'refresh only the specified provider (mutually exclusive with --providers; defaults to all dynamic providers)',
        force: 'force refresh bypassing dynamic catalog cache TTL',
      },
    },
    validateInput: {
      'models.refresh': (input, ctx) => {
        const provider = flagValue<string>(ctx.flags, 'provider')
        const providersRaw = flagValue<string>(ctx.flags, 'providers')
        if (provider !== undefined && providersRaw !== undefined) {
          throw new CliError('--provider and --providers are mutually exclusive', 'conflicting_flags')
        }
        if (provider !== undefined && provider.trim() === '') {
          throw new CliError('--provider must be a non-empty string', 'invalid_flag_value')
        }
        return {
          ...(provider !== undefined ? { provider: provider.trim() } : {}),
          ...(providersRaw !== undefined
            ? { providers: parseStringListFlag(providersRaw, 'providers', { strictNonEmpty: true }) }
            : {}),
          ...(input['force'] !== undefined ? { force: input['force'] } : {}),
        }
      },
    },
    buildTarget: {
      'models.refresh': (_input, _ctx, target) => (target.body === undefined ? { ...target, body: {} } : target),
    },
    formatHuman: {
      'models.list': (ctx, result) => printResult(ctx, (result as ModelCatalog).models),
      'models.providers': formatTableHuman<ModelProviderSummary>([
        { label: 'id', value: (p) => p.id },
        { label: 'name', value: (p) => p.name },
        { label: 'models', value: (p) => String(p.modelCount) },
        { label: 'auth', value: (p) => p.authMethods.map((m) => m.label || m.type).join(', ') },
        { label: 'dynamic', value: (p) => (p.dynamic === true ? 'yes' : 'no') },
      ]),
      'models.test': (ctx, result) => {
        const r = result as ModelProviderTestResult
        const lines = [
          `provider: ${r.provider} (${r.protocol})`,
          `status: ${r.status} | ok: ${r.ok} | reachable: ${r.reachable} | auth: ${r.authenticated === null ? 'n/a' : r.authenticated} | latency: ${r.latencyMs}ms`,
          ...(r.modelCount !== undefined ? [`models: ${r.modelCount}`] : []),
          ...(r.matchedConfiguredModels !== undefined && r.configuredModelCount !== undefined
            ? [`configured matched: ${r.matchedConfiguredModels}/${r.configuredModelCount}`]
            : []),
          `message: ${r.message}`,
        ]
        printResult(ctx, lines.join('\n'))
      },
    },
    customHandlers: {
      'models default': {
        description:
          'View or set global default model, per-model thinking defaults, and compaction model (GET/PUT /api/models/default)',
        flags: DEFAULT_FLAGS,
        run: runModelsDefault,
      },
      'models filter': {
        description: 'View or set disabled models (GET/PUT /api/models/filter)',
        flags: FILTER_FLAGS,
        run: runModelsFilter,
      },
    },
  })
}
