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
import { test } from 'node:test'
import {
  CONVERSATION_CORE_OPERATIONS,
  MODEL_THINKING_LEVELS,
  NODE_CORE_OPERATIONS,
  PLUGIN_CORE_OPERATIONS,
  type CoreOperationSpec,
} from '@helmx/protocol'
import type { FlagSpec, FlagType } from '../src/args.js'
import { coreCommands } from '../src/commands/index.js'
import { schemaFlagsForOperation } from '../src/commands/from-operations.js'
import { schemaFlag, schemaFlagsWithHelp } from '../src/commands/schema-flag-overrides.js'
import { CliError } from '../src/errors.js'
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

test('schemaFlag keeps the protocol name/type/required and applies only CLI-local help/required overrides', { timeout: 60_000 }, () => {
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

test('schemaFlag refuses a flag the protocol does not expose instead of fabricating a hand-typed fallback', { timeout: 60_000 }, () => {
  // `plugins.config_set` aliases `values` to the reserved `--input` name, so nothing is derived for it:
  // the composite handler must declare a CLI-local flag, not a guessed `{ name: 'input', type }`.
  assert.equal(schemaFlagsForOperation(PLUGIN_CONFIG_SET_SPEC).some((f) => f.name === 'input'), false)
  assert.throws(() => schemaFlag(PLUGIN_CONFIG_SET_SPEC, 'input', { help: 'values' }), isTableConflict(/plugins\.config_set.*--input/))

  // Positional-bound and unknown fields are not flags either.
  assert.throws(() => schemaFlag(DEMO_SPEC, 'target'), isTableConflict(/demo\.run.*--target/))
  assert.throws(() => schemaFlag(DEMO_SPEC, 'nope'), isTableConflict(/demo\.run.*--nope/))
})

test('schemaFlagsWithHelp replaces help for named flags in schema order, keeps unlisted flags, and rejects stale names', { timeout: 60_000 }, () => {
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

test('composite commands expose the expected flag types and stay optional as the protocol declares', { timeout: 60_000 }, () => {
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

test('composite command --help renders protocol-typed flags with CLI-local help text without contacting Hub', { timeout: 60_000 }, async (t) => {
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
})
