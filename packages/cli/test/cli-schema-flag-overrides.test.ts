/**
 * Protocol-derived composite-handler flags (`src/commands/schema-flag-overrides.ts`):
 * - `schemaFlag` keeps name / type / required from the protocol (`inputSchema` + `cli.flagAliases`) and
 *   applies only the CLI-local `help` / `required` overrides;
 * - a flag the protocol does not expose fails the command table (`command_table_conflict`) instead of being
 *   fabricated from a hand-typed fallback;
 * - `schemaFlagsWithHelp` replaces help for named flags in schema order, keeps unlisted flags, and rejects stale names;
 * - the real composite commands keep protocol-typed flags with their CLI-local help text (offline `--help`).
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  CONVERSATION_CORE_OPERATIONS,
  MODEL_THINKING_LEVELS,
  NODE_CORE_OPERATIONS,
  PLUGIN_CORE_OPERATIONS,
  type CoreOperationSpec,
} from '@helmx/protocol'
import { parseFlags, type FlagSpec, type FlagType } from '../src/args.js'
import { coreCommands } from '../src/commands/index.js'
import { commandsFromOperations, schemaFlagsForOperation } from '../src/commands/from-operations.js'
import { schemaFlag, schemaFlagsWithHelp } from '../src/commands/schema-flag-overrides.js'
import { CliError } from '../src/errors.js'
import type { Io } from '../src/options.js'
import { formatTableHuman } from '../src/output.js'
import { makeCliEnv, runCliCaptured, useTempDir } from './helpers/cli-harness.js'

const NODE_UPGRADE_SPEC = NODE_CORE_OPERATIONS.find((op) => op.key === 'nodes.upgrade')!
const SEND_SPEC = CONVERSATION_CORE_OPERATIONS.find((op) => op.key === 'conversations.send')!
const FORK_SPEC = CONVERSATION_CORE_OPERATIONS.find((op) => op.key === 'conversations.fork')!
const PLUGIN_CONFIG_SET_SPEC = PLUGIN_CORE_OPERATIONS.find((op) => op.key === 'plugins.config_set')!

/** Synthetic operation covering required flags, schema descriptions, aliases, and positional-bound fields. */
const DEMO_SPEC: CoreOperationSpec = {
  key: 'demo.run',
  domain: 'demo',
  id: 'run',
  description: 'Run demo',
  inputSchema: {
    type: 'object',
    properties: {
      mode: { type: 'string', description: 'Execution mode' },
      retryCount: { type: 'integer' },
      target: { type: 'string' },
    },
    required: ['mode', 'target'],
    additionalProperties: false,
  },
  outputSchema: { type: 'object' },
  http: { method: 'POST', path: '/api/demo', bodyMode: 'required' },
  cli: {
    command: ['demo', 'run'],
    positional: [{ field: 'target', required: true }],
    flagAliases: { retryCount: 'retries' },
  },
  action: false,
}

function isTableConflict(expected: RegExp): (err: unknown) => boolean {
  return (err: unknown) =>
    err instanceof CliError && err.code === 'command_table_conflict' && expected.test(err.message)
}

test('schemaFlag keeps the protocol name/type/required and applies only CLI-local help/required overrides', () => {
  // Real operations: string / json / number / boolean types flow from the schema, required stays false.
  assert.deepEqual(schemaFlag(NODE_UPGRADE_SPEC, 'version', { help: 'cli help' }), {
    name: 'version',
    type: 'string',
    required: false,
    help: 'cli help',
  })
  assert.deepEqual(schemaFlag(SEND_SPEC, 'meta', { required: true }), {
    name: 'meta',
    type: 'json',
    required: true,
  })
  assert.deepEqual(schemaFlag(SEND_SPEC, 'replace-from', { help: 'entry id' }), {
    name: 'replace-from',
    type: 'number',
    required: false,
    help: 'entry id',
  })

  // No override (or an explicit undefined) keeps the schema-derived help (enum list) untouched.
  const derivedThinking = schemaFlagsForOperation(SEND_SPEC).find((f) => f.name === 'thinking')!
  assert.equal(derivedThinking.help, `(${['', ...MODEL_THINKING_LEVELS].join('|')})`)
  assert.deepEqual(schemaFlag(SEND_SPEC, 'thinking'), derivedThinking)
  assert.deepEqual(schemaFlag(SEND_SPEC, 'thinking', { help: undefined }), derivedThinking)
  assert.equal(schemaFlag(SEND_SPEC, 'thinking', { help: 'cli thinking' }).help, 'cli thinking')

  // Synthetic operation: schema description becomes help, required flags stay required, alias resolves to the flag name.
  assert.deepEqual(schemaFlag(DEMO_SPEC, 'mode'), { name: 'mode', type: 'string', required: true, help: 'Execution mode' })
  assert.deepEqual(schemaFlag(DEMO_SPEC, 'mode', { required: false }), {
    name: 'mode',
    type: 'string',
    required: false,
    help: 'Execution mode',
  })
  assert.deepEqual(schemaFlag(DEMO_SPEC, 'retries', { help: 'retry count' }), {
    name: 'retries',
    type: 'number',
    required: false,
    help: 'retry count',
  })
})

test('schemaFlag refuses a flag the protocol does not expose instead of fabricating a hand-typed fallback', () => {
  // `plugins.config_set` aliases `values` to the reserved `--input` name, so nothing is derived for it:
  // the composite handler must declare a CLI-local flag, not a guessed `{ name: 'input', type }`.
  assert.equal(schemaFlagsForOperation(PLUGIN_CONFIG_SET_SPEC).some((f) => f.name === 'input'), false)
  assert.throws(() => schemaFlag(PLUGIN_CONFIG_SET_SPEC, 'input', { help: 'values' }), isTableConflict(/plugins\.config_set.*--input/))

  // Positional-bound and unknown fields are not flags either.
  assert.throws(() => schemaFlag(DEMO_SPEC, 'target'), isTableConflict(/demo\.run.*--target/))
  assert.throws(() => schemaFlag(DEMO_SPEC, 'nope'), isTableConflict(/demo\.run.*--nope/))
})

test('schemaFlagsWithHelp replaces help for named flags in schema order, keeps unlisted flags, and rejects stale names', () => {
  const [derivedEntryId, derivedTitle] = schemaFlagsForOperation(FORK_SPEC)
  const flags = schemaFlagsWithHelp(FORK_SPEC, { title: 'cli title help' })
  assert.deepEqual(flags.map((f) => f.name), ['entry-id', 'title'])
  assert.deepEqual(flags[0], derivedEntryId, 'unlisted flag keeps its schema-derived spec')
  assert.deepEqual(flags[1], { ...derivedTitle, help: 'cli title help' })

  const demoFlags = schemaFlagsWithHelp(DEMO_SPEC, { mode: 'cli mode', retries: 'cli retries' })
  assert.deepEqual(demoFlags, [
    { name: 'mode', type: 'string', required: true, help: 'cli mode' },
    { name: 'retries', type: 'number', required: false, help: 'cli retries' },
  ])

  // A help key matching no derived flag is a table defect (never silently ignored).
  assert.throws(() => schemaFlagsWithHelp(FORK_SPEC, { entry: 'stale' }), isTableConflict(/conversations\.fork.*--entry/))
})

/**
 * Composite commands and the flag types they must expose: protocol-derived, except the CLI-local `plugins config --input`
 * (reserved alias, see plugins.ts). CLI-local help text is covered by the offline `--help` test below.
 */
const COMPOSITE_FLAG_TYPES: Readonly<Record<string, Readonly<Record<string, FlagType>>>> = {
  'nodes upgrade': { version: 'string', registry: 'string', force: 'boolean' },
  send: { model: 'string', thinking: 'string', meta: 'json', 'replace-from': 'number', wait: 'boolean' },
  'conversations continue': { wait: 'boolean' },
  'conversations reset': { handoff: 'string' },
  'conversations compact': { instructions: 'string' },
  'conversations fork': { 'entry-id': 'number', title: 'string' },
  'plugins doc': { conversation: 'number' },
  'skills read': { path: 'string' },
  'plugins install': { enable: 'boolean' },
  'plugins update': { source: 'string' },
  'plugins disable': { force: 'boolean' },
  'plugins config': { input: 'json' },
  'plugins doctor': { path: 'string', id: 'string' },
  search: { profile: 'string', 'owned-by': 'string', 'top-level': 'boolean', limit: 'number', 'max-per-conversation': 'number' },
  'omnibox search': {
    surface: 'string',
    plugin: 'string',
    screen: 'string',
    profile: 'string',
    entity: 'string',
    'surface-params': 'string',
    'context-only': 'boolean',
    limit: 'number',
    locale: 'string',
    conversation: 'number',
  },
}

test('composite commands expose the expected flag types and stay optional as the protocol declares', () => {
  const byPath = new Map(coreCommands().map((cmd) => [cmd.path.join(' '), cmd] as const))
  for (const [path, expected] of Object.entries(COMPOSITE_FLAG_TYPES)) {
    const cmd = byPath.get(path)
    assert.ok(cmd !== undefined, `missing core command "${path}"`)
    const flags = new Map((cmd.flags ?? []).map((f) => [f.name, f] as const))
    for (const [name, type] of Object.entries(expected)) {
      const flag: FlagSpec | undefined = flags.get(name)
      assert.ok(flag !== undefined, `"${path}" is missing --${name}`)
      assert.equal(flag.type, type, `"${path}" --${name} must keep the protocol-derived type`)
      assert.notEqual(flag.required, true, `"${path}" --${name} is optional on the protocol side`)
    }
  }

  // `omnibox suggest` keeps `--surface` required as declared by `OmniboxSuggestQuerySchema`
  const suggestCmd = byPath.get('omnibox suggest')
  assert.ok(suggestCmd !== undefined, 'missing core command "omnibox suggest"')
  const suggestFlags = new Map((suggestCmd.flags ?? []).map((f) => [f.name, f] as const))
  const surfaceFlag = suggestFlags.get('surface')
  assert.ok(surfaceFlag !== undefined, '"omnibox suggest" is missing --surface')
  assert.equal(surfaceFlag.type, 'string')
  assert.equal(surfaceFlag.required, true, '"omnibox suggest" --surface must stay required per protocol schema')
  const expectedSuggestOptional: Readonly<Record<string, FlagType>> = {
    plugin: 'string',
    screen: 'string',
    profile: 'string',
    entity: 'string',
    'surface-params': 'string',
    limit: 'number',
    locale: 'string',
    conversation: 'number',
  }
  for (const [name, type] of Object.entries(expectedSuggestOptional)) {
    const flag = suggestFlags.get(name)
    assert.ok(flag !== undefined, `"omnibox suggest" is missing --${name}`)
    assert.equal(flag.type, type)
    assert.notEqual(flag.required, true)
  }
})

test('composite command --help renders protocol-typed flags with CLI-local help text without contacting Hub', async (t) => {
  const dir = useTempDir(t, 'helmx-schema-flag-help-')
  // Unreachable Hub on purpose: static command help must never depend on Hub or credentials.
  const env = makeCliEnv('http://127.0.0.1:1', dir)

  const upgrade = await runCliCaptured(['nodes', 'upgrade', '--help'], env)
  assert.equal(upgrade.code, 0, upgrade.err)
  assert.equal(upgrade.err, '')
  assert.match(upgrade.out, /--version <string>\s+target version \(strict SemVer, optional v prefix; defaults to latest\)/)
  assert.match(upgrade.out, /--registry <string>\s+npm registry URL \(http\/https\)/)
  assert.match(upgrade.out, /--force\[=true\|false\]\s+force upgrade \(ignore canary quarantine/)

  const fork = await runCliCaptured(['conversations', 'fork', '--help'], env)
  assert.equal(fork.code, 0, fork.err)
  assert.match(fork.out, /--entry-id <number>\s+entry ID to fork from \(defaults to latest clean anchor\)/)
  assert.match(fork.out, /--title <string>\s+title for the new conversation/)

  const cont = await runCliCaptured(['conversations', 'continue', '--help'], env)
  assert.equal(cont.code, 0, cont.err)
  assert.match(cont.out, /--wait\[=true\|false\]\s+wait for the continued reply/)

  // `plugins config --input` is CLI-local (reserved alias) and optional: read mode works without it.
  const config = await runCliCaptured(['plugins', 'config', '--help'], env)
  assert.equal(config.code, 0, config.err)
  assert.match(config.out, /--input <json>\s+full values JSON object/)
  assert.doesNotMatch(config.out, /--input <json> \(required\)/)

  // Migrated table-driven commands preserve their CLI-facing help descriptions and stable flag order.
  const byPath = new Map(coreCommands().map((cmd) => [cmd.path.join(' '), cmd] as const))
  assert.equal(
    byPath.get('conversations entry')?.description,
    'Get a single timeline entry (GET /api/conversations/:id/entries/:entryId; returns full untruncated entry)',
  )
  assert.equal(
    byPath.get('conversations grep')?.description,
    'Grep within a single conversation across user/assistant/tool/thinking entries (GET /api/conversations/:id/grep)',
  )
  assert.deepEqual(
    (byPath.get('conversations grep')?.flags ?? []).map((f) => `${f.name}:${f.type}`),
    ['current:boolean', 'regex:boolean', 'ignore-case:boolean', 'scope:string', 'after-reset-only:boolean', 'limit:string', 'cursor:string'],
  )
  assert.equal(
    byPath.get('search')?.description,
    'Full-text search across conversations (GET /api/search?q=; supports --conversation, --profile, --owned-by, --top-level, --tag, --updated-after, --updated-before, --limit, --offset, --max-per-conversation)',
  )
  assert.deepEqual(
    (byPath.get('search')?.flags ?? []).map((f) => f.name),
    ['conversation', 'profile', 'owned-by', 'top-level', 'tag', 'updated-after', 'updated-before', 'limit', 'offset', 'max-per-conversation'],
  )
  assert.equal(
    byPath.get('omnibox search')?.description,
    'Unified context-aware Omnibox search across conversation messages and active plugin search providers (GET /api/omnibox/search?q=)',
  )
  assert.deepEqual(
    (byPath.get('omnibox search')?.flags ?? []).map((f) => f.name),
    ['surface', 'plugin', 'screen', 'profile', 'entity', 'surface-params', 'context-only', 'limit', 'locale', 'conversation', 'current'],
  )
  assert.equal(
    byPath.get('omnibox suggest')?.description,
    'Context-aware Omnibox empty-state suggestions from surface-matched active plugin search providers (GET /api/omnibox/suggest?surface=)',
  )
  assert.deepEqual(
    (byPath.get('omnibox suggest')?.flags ?? []).map((f) => f.name),
    ['surface', 'plugin', 'screen', 'profile', 'entity', 'surface-params', 'limit', 'locale', 'conversation', 'current'],
  )

  // Unknown or duplicate flagOrder entries fail at build time.
  assert.throws(
    () => commandsFromOperations([DEMO_SPEC], { flagOrder: { 'demo.run': ['nope'] } }),
    isTableConflict(/flagOrder\["demo\.run"\].*"nope"/),
  )
  assert.throws(
    () => commandsFromOperations([DEMO_SPEC], { flagOrder: { 'demo.run': ['mode', 'mode'] } }),
    isTableConflict(/flagOrder\["demo\.run"\].*"mode"/),
  )
})

test('formatTableHuman: supports static columns, dynamic columns, unwrap, empty arrays, and non-array fallback', () => {
  const capture = () => {
    let out = ''
    const io: Io = {
      env: {},
      out: (s) => {
        out += s
      },
      err: () => {},
      fetchImpl: fetch,
      stdin: { isTTY: false, readAll: async () => '' },
    }
    return { ctx: { io, json: false }, read: () => out }
  }

  // Static columns
  const staticRun = capture()
  const renderStatic = formatTableHuman<{ id: string; count: number }>([
    { label: 'id', value: (r) => r.id },
    { label: 'count', value: (r) => String(r.count) },
  ])
  renderStatic(staticRun.ctx, [{ id: 'a', count: 3 }])
  assert.equal(staticRun.read(), 'id  count\n--  -----\na   3    \n')

  // Dynamic columns callback (inspects rows to toggle optional columns)
  const dynamicRun = capture()
  const renderDynamic = formatTableHuman<{ id: string; note?: string }>((rows) => [
    { label: 'id', value: (r) => r.id },
    ...(rows.some((r) => r.note !== undefined) ? [{ label: 'note', value: (r: { id: string; note?: string }) => r.note ?? '' }] : []),
  ])
  renderDynamic(dynamicRun.ctx, [{ id: 'only-id' }])
  assert.doesNotMatch(dynamicRun.read(), /note/)

  // Custom unwrap + empty array
  const unwrapRun = capture()
  const renderWrapped = formatTableHuman<{ name: string }>(
    [{ label: 'name', value: (r) => r.name }],
    (res) => (res !== null && typeof res === 'object' && Array.isArray((res as { items?: unknown }).items)
      ? ((res as { items: { name: string }[] }).items)
      : undefined),
  )
  renderWrapped(unwrapRun.ctx, { items: [{ name: 'alpha' }] })
  assert.equal(unwrapRun.read(), 'name \n-----\nalpha\n')

  const emptyRun = capture()
  renderWrapped(emptyRun.ctx, { items: [] })
  assert.equal(emptyRun.read(), '(empty)\n')

  // Non-array fallback renders key-value output via printValue
  const fallbackRun = capture()
  renderStatic(fallbackRun.ctx, { ok: true })
  assert.equal(fallbackRun.read(), 'ok  true\n')
})

test('commandsFromOperations: pre-validates inputSchema before Hub call, preserves validateInput codes, and honors skipSchemaValidation', async () => {
  const ops = [
    {
      key: 'demo.check',
      domain: 'demo',
      id: 'check',
      description: 'Check schema pre-validation',
      inputSchema: {
        type: 'object',
        properties: {
          count: { type: 'integer', minimum: 1, maximum: 10 },
          mode: { type: 'string', enum: ['fast', 'full'] },
        },
        required: ['count'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object' },
      http: { method: 'POST', path: '/api/demo/check', bodyMode: 'required' },
      cli: { command: ['demo', 'check'] },
      action: false,
    },
  ] as const satisfies readonly CoreOperationSpec[]

  const runCmd = async (
    cmd: ReturnType<typeof commandsFromOperations>[number],
    argv: string[],
    onHubCall: () => void,
  ) => {
    const parsed = parseFlags(cmd.flags ?? [], argv)
    const io: Io = {
      env: {},
      out: () => {},
      err: () => {},
      fetchImpl: fetch,
      stdin: { isTTY: false, readAll: async () => '' },
    }
    await cmd.run({
      io,
      env: {},
      json: true,
      args: argv,
      flags: parsed.flags,
      positionals: parsed.positionals,
      dataDir: '/nonexistent',
      cwd: '/nonexistent',
      hub: async () => {
        onHubCall()
        throw new CliError('hub_called', 'hub_called')
      },
    })
  }

  // Default behavior: invalid schema input fails locally with invalid_flag_value before Hub is contacted.
  const [strictCmd] = commandsFromOperations(ops)
  let hubCalls = 0
  await assert.rejects(
    () => runCmd(strictCmd!, ['--count', '99', '--mode', 'fast'], () => { hubCalls++ }),
    (err: unknown) => err instanceof CliError && err.code === 'invalid_flag_value',
  )
  await assert.rejects(
    () => runCmd(strictCmd!, ['--count', '5', '--mode', 'bogus'], () => { hubCalls++ }),
    (err: unknown) => err instanceof CliError && err.code === 'invalid_flag_value',
  )
  assert.equal(hubCalls, 0, 'schema pre-validation must reject before invoking ctx.hub()')

  // Custom validateInput error code wins before schema pre-validation runs.
  const [customErrCmd] = commandsFromOperations(ops, {
    validateInput: {
      'demo.check': (input) => {
        if (input['mode'] === 'bogus') throw new CliError('custom rule', 'conflicting_flags')
        return input
      },
    },
  })
  await assert.rejects(
    () => runCmd(customErrCmd!, ['--count', '5', '--mode', 'bogus'], () => { hubCalls++ }),
    (err: unknown) => err instanceof CliError && err.code === 'conflicting_flags',
  )
  assert.equal(hubCalls, 0)

  // skipSchemaValidation bypasses pre-validation and reaches Hub.
  const [skippedCmd] = commandsFromOperations(ops, {
    skipSchemaValidation: new Set(['demo.check']),
  })
  await assert.rejects(
    () => runCmd(skippedCmd!, ['--count', '99'], () => { hubCalls++ }),
    (err: unknown) => err instanceof CliError && err.code === 'hub_called',
  )
  assert.equal(hubCalls, 1)
})
