/**
 * Protocol-derived composite-handler flags (`schemaFlag`, `schemaFlagsWithHelp`),
 * composite command flag types & offline `--help`, `formatTableHuman`, and schema pre-validation.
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
import { parseFlags, type FlagType } from '../src/args.js'
import { coreCommands } from '../src/commands/index.js'
import { commandsFromOperations, schemaFlagsForOperation } from '../src/commands/from-operations.js'
import { schemaFlag, schemaFlagsWithHelp } from '../src/commands/schema-flag-overrides.js'
import { CliError } from '../src/errors.js'
import type { Io } from '../src/options.js'
import { formatTableHuman } from '../src/output.js'
import { assertMatches, openOfflineCli } from './helpers/cli-harness.js'

const NODE_UPGRADE_SPEC = NODE_CORE_OPERATIONS.find((op) => op.key === 'nodes.upgrade')!
const SEND_SPEC = CONVERSATION_CORE_OPERATIONS.find((op) => op.key === 'conversations.send')!
const FORK_SPEC = CONVERSATION_CORE_OPERATIONS.find((op) => op.key === 'conversations.fork')!
const PLUGIN_CONFIG_SET_SPEC = PLUGIN_CORE_OPERATIONS.find((op) => op.key === 'plugins.config_set')!

const DEMO_SPEC: CoreOperationSpec = {
  key: 'demo.run', domain: 'demo', id: 'run', description: 'Run demo',
  inputSchema: {
    type: 'object',
    properties: { mode: { type: 'string', description: 'Execution mode' }, retryCount: { type: 'integer' }, target: { type: 'string' } },
    required: ['mode', 'target'],
    additionalProperties: false,
  },
  outputSchema: { type: 'object' },
  http: { method: 'POST', path: '/api/demo', bodyMode: 'required' },
  cli: { command: ['demo', 'run'], positional: [{ field: 'target', required: true }], flagAliases: { retryCount: 'retries' } },
  action: false,
}

const isTableConflict = (expected: RegExp) => (err: unknown) =>
  err instanceof CliError && err.code === 'command_table_conflict' && expected.test(err.message)

test('schemaFlag & schemaFlagsWithHelp: protocol types/required preservation and conflict rejection', () => {
  assert.deepEqual(schemaFlag(NODE_UPGRADE_SPEC, 'version', { help: 'cli help' }), { name: 'version', type: 'string', required: false, help: 'cli help' })
  assert.deepEqual(schemaFlag(SEND_SPEC, 'meta', { required: true }), { name: 'meta', type: 'json', required: true })
  assert.deepEqual(schemaFlag(SEND_SPEC, 'replace-from', { help: 'entry id' }), { name: 'replace-from', type: 'number', required: false, help: 'entry id' })

  const derivedThinking = schemaFlagsForOperation(SEND_SPEC).find((f) => f.name === 'thinking')!
  assert.equal(derivedThinking.help, `(${['', ...MODEL_THINKING_LEVELS].join('|')})`)
  assert.deepEqual(schemaFlag(SEND_SPEC, 'thinking'), derivedThinking)
  assert.deepEqual(schemaFlag(SEND_SPEC, 'thinking', { help: undefined }), derivedThinking)
  assert.equal(schemaFlag(SEND_SPEC, 'thinking', { help: 'cli thinking' }).help, 'cli thinking')

  assert.deepEqual(schemaFlag(DEMO_SPEC, 'mode'), { name: 'mode', type: 'string', required: true, help: 'Execution mode' })
  assert.deepEqual(schemaFlag(DEMO_SPEC, 'mode', { required: false }), { name: 'mode', type: 'string', required: false, help: 'Execution mode' })
  assert.deepEqual(schemaFlag(DEMO_SPEC, 'retries', { help: 'retry count' }), { name: 'retries', type: 'number', required: false, help: 'retry count' })

  // Non-exposed / reserved / positional / unknown flags throw command_table_conflict
  assert.equal(schemaFlagsForOperation(PLUGIN_CONFIG_SET_SPEC).some((f) => f.name === 'input'), false)
  assert.throws(() => schemaFlag(PLUGIN_CONFIG_SET_SPEC, 'input', { help: 'values' }), isTableConflict(/plugins\.config_set.*--input/))
  assert.throws(() => schemaFlag(DEMO_SPEC, 'target'), isTableConflict(/demo\.run.*--target/))
  assert.throws(() => schemaFlag(DEMO_SPEC, 'nope'), isTableConflict(/demo\.run.*--nope/))

  // schemaFlagsWithHelp preserves schema order & unlisted flags, rejects stale names
  const [derivedEntryId, derivedTitle] = schemaFlagsForOperation(FORK_SPEC)
  const forkFlags = schemaFlagsWithHelp(FORK_SPEC, { title: 'cli title help' })
  assert.deepEqual(forkFlags, [derivedEntryId, { ...derivedTitle, help: 'cli title help' }])
  assert.deepEqual(schemaFlagsWithHelp(DEMO_SPEC, { mode: 'cli mode', retries: 'cli retries' }), [
    { name: 'mode', type: 'string', required: true, help: 'cli mode' },
    { name: 'retries', type: 'number', required: false, help: 'cli retries' },
  ])
  assert.throws(() => schemaFlagsWithHelp(FORK_SPEC, { entry: 'stale' }), isTableConflict(/conversations\.fork.*--entry/))
})

test('composite commands expose protocol-derived flag types, offline --help, descriptions, and flagOrder guards', async (t) => {
  const byPath = new Map(coreCommands().map((cmd) => [cmd.path.join(' '), cmd] as const))
  const expectedOptional: Readonly<Record<string, Readonly<Record<string, FlagType>>>> = {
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
    'omnibox search': { surface: 'string', plugin: 'string', screen: 'string', profile: 'string', entity: 'string', 'surface-params': 'string', 'context-only': 'boolean', limit: 'number', locale: 'string', conversation: 'number' },
    'omnibox suggest': { plugin: 'string', screen: 'string', profile: 'string', entity: 'string', 'surface-params': 'string', limit: 'number', locale: 'string', conversation: 'number' },
  }
  for (const [cmdPath, flagMap] of Object.entries(expectedOptional)) {
    const cmd = byPath.get(cmdPath)
    assert.ok(cmd, `missing core command "${cmdPath}"`)
    const flags = new Map((cmd.flags ?? []).map((f) => [f.name, f] as const))
    for (const [name, type] of Object.entries(flagMap)) {
      const f = flags.get(name)
      assert.ok(f, `"${cmdPath}" missing --${name}`)
      assert.equal(f.type, type)
      assert.notEqual(f.required, true)
    }
  }
  const surfaceFlag = (byPath.get('omnibox suggest')?.flags ?? []).find((f) => f.name === 'surface')
  assert.equal(surfaceFlag?.type, 'string')
  assert.equal(surfaceFlag?.required, true)

  // Offline --help rendering
  const off = openOfflineCli(t, { prefix: 'helmx-schema-flag-help-' })
  const upg = await off.ok(['nodes', 'upgrade', '--help'])
  assert.equal(upg.err, '')
  assertMatches(upg.out, [
    /--version <string>\s+target version \(strict SemVer, optional v prefix; defaults to latest\)/,
    /--registry <string>\s+npm registry URL \(http\/https\)/,
    /--force\[=true\|false\]\s+force upgrade \(ignore canary quarantine/,
  ])
  assertMatches((await off.ok(['conversations', 'fork', '--help'])).out, [
    /--entry-id <number>\s+entry ID to fork from \(defaults to latest clean anchor\)/,
    /--title <string>\s+title for the new conversation/,
  ])
  assert.match((await off.ok(['conversations', 'continue', '--help'])).out, /--wait\[=true\|false\]\s+wait for the continued reply/)
  const cfg = (await off.ok(['plugins', 'config', '--help'])).out
  assert.match(cfg, /--input <json>\s+full values JSON object/)
  assert.doesNotMatch(cfg, /--input <json> \(required\)/)

  // Migrated table-driven commands preserve descriptions & flag order
  assert.equal(byPath.get('conversations entry')?.description, 'Get a single timeline entry (GET /api/conversations/:id/entries/:entryId; returns full untruncated entry)')
  assert.equal(byPath.get('conversations grep')?.description, 'Grep within a single conversation across user/assistant/tool/thinking entries (GET /api/conversations/:id/grep)')
  assert.deepEqual((byPath.get('conversations grep')?.flags ?? []).map((f) => `${f.name}:${f.type}`), ['current:boolean', 'regex:boolean', 'ignore-case:boolean', 'scope:string', 'after-reset-only:boolean', 'limit:string', 'cursor:string'])
  assert.equal(byPath.get('search')?.description, 'Full-text search across conversations (GET /api/search?q=; supports --conversation, --profile, --owned-by, --top-level, --tag, --updated-after, --updated-before, --limit, --offset, --max-per-conversation)')
  assert.deepEqual((byPath.get('search')?.flags ?? []).map((f) => f.name), ['conversation', 'profile', 'owned-by', 'top-level', 'tag', 'updated-after', 'updated-before', 'limit', 'offset', 'max-per-conversation'])
  assert.equal(byPath.get('omnibox search')?.description, 'Unified context-aware Omnibox search across conversation messages and active plugin search providers (GET /api/omnibox/search?q=)')
  assert.deepEqual((byPath.get('omnibox search')?.flags ?? []).map((f) => f.name), ['surface', 'plugin', 'screen', 'profile', 'entity', 'surface-params', 'context-only', 'limit', 'locale', 'conversation', 'current'])
  assert.equal(byPath.get('omnibox suggest')?.description, 'Context-aware Omnibox empty-state suggestions from surface-matched active plugin search providers (GET /api/omnibox/suggest?surface=)')
  assert.deepEqual((byPath.get('omnibox suggest')?.flags ?? []).map((f) => f.name), ['surface', 'plugin', 'screen', 'profile', 'entity', 'surface-params', 'limit', 'locale', 'conversation', 'current'])

  assert.throws(() => commandsFromOperations([DEMO_SPEC], { flagOrder: { 'demo.run': ['nope'] } }), isTableConflict(/flagOrder\["demo\.run"\].*"nope"/))
  assert.throws(() => commandsFromOperations([DEMO_SPEC], { flagOrder: { 'demo.run': ['mode', 'mode'] } }), isTableConflict(/flagOrder\["demo\.run"\].*"mode"/))
})

test('formatTableHuman & commandsFromOperations inputSchema pre-validation', async () => {
  const capture = () => {
    let out = ''
    const io: Io = { env: {}, out: (s) => { out += s }, err: () => {}, fetchImpl: fetch, stdin: { isTTY: false, readAll: async () => '' } }
    return { ctx: { io, json: false }, read: () => out }
  }
  const renderStatic = formatTableHuman<{ id: string; count: number }>([{ label: 'id', value: (r) => r.id }, { label: 'count', value: (r) => String(r.count) }])
  const s = capture(); renderStatic(s.ctx, [{ id: 'a', count: 3 }]); assert.equal(s.read(), 'id  count\n--  -----\na   3    \n')
  const fb = capture(); renderStatic(fb.ctx, { ok: true }); assert.equal(fb.read(), 'ok  true\n')

  const d = capture()
  formatTableHuman<{ id: string; note?: string }>((rows) => [
    { label: 'id', value: (r) => r.id },
    ...(rows.some((r) => r.note !== undefined) ? [{ label: 'note', value: (r: { id: string; note?: string }) => r.note ?? '' }] : []),
  ])(d.ctx, [{ id: 'only-id' }])
  assert.doesNotMatch(d.read(), /note/)

  const renderWrapped = formatTableHuman<{ name: string }>([{ label: 'name', value: (r) => r.name }], (res) =>
    res && typeof res === 'object' && Array.isArray((res as { items?: unknown }).items) ? (res as { items: { name: string }[] }).items : undefined,
  )
  const w = capture(); renderWrapped(w.ctx, { items: [{ name: 'alpha' }] }); assert.equal(w.read(), 'name \n-----\nalpha\n')
  const e = capture(); renderWrapped(e.ctx, { items: [] }); assert.equal(e.read(), '(empty)\n')

  // inputSchema pre-validation, validateInput precedence, skipSchemaValidation
  const ops = [{
    key: 'demo.check', domain: 'demo', id: 'check', description: 'Check',
    inputSchema: { type: 'object', properties: { count: { type: 'integer', minimum: 1, maximum: 10 }, mode: { type: 'string', enum: ['fast', 'full'] } }, required: ['count'], additionalProperties: false },
    outputSchema: { type: 'object' }, http: { method: 'POST', path: '/api/demo/check', bodyMode: 'required' }, cli: { command: ['demo', 'check'] }, action: false,
  }] as const satisfies readonly CoreOperationSpec[]

  const io: Io = { env: {}, out: () => {}, err: () => {}, fetchImpl: fetch, stdin: { isTTY: false, readAll: async () => '' } }
  let hubCalls = 0
  const runCmd = (cmd: ReturnType<typeof commandsFromOperations>[number], argv: string[]) => {
    const parsed = parseFlags(cmd.flags ?? [], argv)
    return cmd.run({ io, env: {}, json: true, args: argv, flags: parsed.flags, positionals: parsed.positionals, dataDir: '/nonexistent', cwd: '/nonexistent', hub: async () => { hubCalls++; throw new CliError('hub_called', 'hub_called') } })
  }

  const [strictCmd] = commandsFromOperations(ops)
  for (const argv of [['--count', '99', '--mode', 'fast'], ['--count', '5', '--mode', 'bogus']]) {
    await assert.rejects(() => runCmd(strictCmd!, argv), (err: unknown) => err instanceof CliError && err.code === 'invalid_flag_value')
  }
  assert.equal(hubCalls, 0)

  const [customCmd] = commandsFromOperations(ops, { validateInput: { 'demo.check': (inp) => { if (inp['mode'] === 'bogus') throw new CliError('custom', 'conflicting_flags'); return inp } } })
  await assert.rejects(() => runCmd(customCmd!, ['--count', '5', '--mode', 'bogus']), (err: unknown) => err instanceof CliError && err.code === 'conflicting_flags')
  assert.equal(hubCalls, 0)

  const [skipCmd] = commandsFromOperations(ops, { skipSchemaValidation: new Set(['demo.check']) })
  await assert.rejects(() => runCmd(skipCmd!, ['--count', '99']), (err: unknown) => err instanceof CliError && err.code === 'hub_called')
  assert.equal(hubCalls, 1)
})
