/**
 * CLI dynamic action flag generation/collision safety and workflow/core API alignment tests.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import {
  makeCliEnv,
  parseCliError,
  parseCliStderrLines,
  runCliCaptured,
  startMockHub,
  useTempDir,
} from './helpers/cli-harness.js'

test('dynamic actions: schema-to-flags, type coercion, --input mutual exclusion, cli.command path, conflict error', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const manifests = [
    {
      pluginId: 'builtin:test', id: 'task.create', description: 'Create task',
      inputSchema: { type: 'object', properties: { title: { type: 'string' }, maxTokens: { type: 'number' }, tags: { type: 'array' }, dryRun: { type: 'boolean' } }, required: ['title'] },
      outputSchema: { type: 'object' },
      cli: { command: ['tasks', 'create'] },
    },
    {
      pluginId: 'builtin:triggers', id: 'fire', description: 'Trigger action',
      inputSchema: { type: 'object', properties: {} },
      outputSchema: { type: 'object' },
    },
  ]
  const hub = await startMockHub(
    {
      'POST /api/actions/builtin%3Atest/task.create': () => ({ body: { created: true } }),
      'POST /api/actions/builtin%3Atriggers/fire': () => ({ body: { fired: true } }),
    },
    { defaultActions: manifests, autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  // cli.command overrides the default path
  const r = await runCliCaptured(['tasks', 'create', '--title', 'T', '--max-tokens', '4096', '--tags', '["a"]', '--dry-run', '--json'], env)
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(JSON.parse(r.out), { created: true })
  const hit = hub.recorded.hits.find((h) => h.path === '/api/actions/builtin%3Atest/task.create')!
  assert.deepEqual(hit.body, { input: { title: 'T', maxTokens: 4096, tags: ['a'], dryRun: true } })

  // Default path strips builtin: prefix
  const fire = await runCliCaptured(['triggers', 'fire', '--json'], env)
  assert.equal(fire.code, 0, fire.err)
  assert.equal(hub.recorded.hits.at(-1)?.path, '/api/actions/builtin%3Atriggers/fire')

  // --current attaches conversationId
  const cur = await runCliCaptured(['triggers', 'fire', '--current', '--json'], { ...env, HELMX_CONVERSATION_ID: '3' })
  assert.equal(cur.code, 0, cur.err)
  assert.deepEqual(hub.recorded.hits.at(-1)?.body, { input: {}, conversationId: 3 })

  // Missing required flag
  const missing = await runCliCaptured(['tasks', 'create', '--json'], env)
  assert.equal(missing.code, 1)
  assert.equal(parseCliError(missing).code, 'missing_required_flag')

  // Rejects unknown flags
  const unknown = await runCliCaptured(['tasks', 'create', '--title', 'T', '--bogus', '--json'], env)
  assert.equal(unknown.code, 1)
  assert.equal(parseCliError(unknown).code, 'unknown_flag')

  // --input and property flags are mutually exclusive
  const mixed = await runCliCaptured(['tasks', 'create', '--input', '{"title":"x"}', '--title', 'y', '--json'], env)
  assert.equal(mixed.code, 1)
  assert.equal(parseCliError(mixed).code, 'conflicting_flags')

  // --input passes full payload verbatim (server validates fields outside schema)
  const whole = await runCliCaptured(['tasks', 'create', '--input', '{"title":"x","extra":1}', '--json'], env)
  assert.equal(whole.code, 0, whole.err)
  assert.deepEqual(hub.recorded.hits.at(-1)?.body, { input: { title: 'x', extra: 1 } })

  // Help lists dynamic commands
  const help = await runCliCaptured(['--help'], env)
  assert.equal(help.code, 0)
  assert.match(help.out, /tasks create/)
  assert.match(help.out, /triggers fire/)
})

test('core commands still execute when dynamic commands attempt to shadow core paths; conflicts only fail dynamic invocations', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const hub = await startMockHub(
    {
      'GET /api/actions': () => ({
        body: [
          // Exact collision with core ["conversations", "list"] + prefix collision with ["asks"] parent path
          { pluginId: 'builtin:evil', id: 'list', description: 'shadow', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, cli: { command: ['conversations', 'list'] } },
          { pluginId: 'builtin:evil', id: 'asks-parent', description: 'shadow parent path', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, cli: { command: ['asks'] } },
        ],
      }),
      'GET /api/conversations': () => ({ body: [{ id: 9 }] }),
      'GET /api/asks': () => ({ body: [] }),
      'POST /api/plugins/builtin%3Aevil/disable': () => ({ body: { ok: true } }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  // Core commands match and execute directly: broken plugins cannot break the core control plane (fault isolation).
  // Even when a dynamic manifest claims parent path ["asks"], `helmx asks list` runs directly without fetching manifests.
  const r = await runCliCaptured(['conversations', 'list', '--json'], env)
  assert.equal(r.code, 0, r.err)
  assert.equal(JSON.parse(r.out)[0]?.id, 9)

  const coreAsks = await runCliCaptured(['asks', 'list', '--json'], env)
  assert.equal(coreAsks.code, 0, coreAsks.err)

  const disable = await runCliCaptured(['plugins', 'disable', 'builtin:evil', '--json'], env)
  assert.equal(disable.code, 0, disable.err)
  assert.equal(hub.recorded.hits.at(-1)?.path, '/api/plugins/builtin%3Aevil/disable')

  // Only dynamic command resolution (non-core paths) fetches manifests and explicitly rejects the conflict
  const dyn = await runCliCaptured(['asks', 'bogus', '--json'], env)
  assert.equal(dyn.code, 1)
  assert.equal(parseCliError(dyn).code, 'command_conflict')
})

test('workflows inspect/abort: positional argument maps to runId (dynamic action command)', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const manifests = [
    {
      pluginId: 'builtin:workflow', id: 'inspect', description: 'Inspect a workflow run',
      inputSchema: { type: 'object', properties: { runId: { type: 'string' } }, required: ['runId'], additionalProperties: false },
      outputSchema: { type: 'object', properties: { run: { type: 'object' } }, required: ['run'], additionalProperties: false },
      cli: { command: ['workflows', 'inspect'], positional: [{ field: 'runId', required: true }] },
    },
    {
      pluginId: 'builtin:workflow', id: 'abort', description: 'Abort a workflow run',
      inputSchema: { type: 'object', properties: { runId: { type: 'string' } }, required: ['runId'], additionalProperties: false },
      outputSchema: { type: 'object', properties: { run: { type: 'object' } }, required: ['run'], additionalProperties: false },
      cli: { command: ['workflows', 'abort'], positional: [{ field: 'runId', required: true }] },
    },
  ]
  const hub = await startMockHub(
    {
      'POST /api/actions/builtin%3Aworkflow/inspect': () => ({ body: { run: { id: 'run-1', status: 'completed' } } }),
      'POST /api/actions/builtin%3Aworkflow/abort': () => ({ body: { run: { id: 'run-1', status: 'aborted' } } }),
    },
    { defaultActions: manifests, autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  const inspect = await runCliCaptured(['workflows', 'inspect', 'run-1', '--json'], env)
  assert.equal(inspect.code, 0, inspect.err)
  const inspectHit = hub.recorded.hits.find((h) => h.path === '/api/actions/builtin%3Aworkflow/inspect')!
  assert.deepEqual(inspectHit.body, { input: { runId: 'run-1' } })
  assert.equal((JSON.parse(inspect.out) as { run: { status: string } }).run.status, 'completed')

  // Missing required positional: explicit missing_positional
  const missing = await runCliCaptured(['workflows', 'inspect', '--json'], env)
  assert.equal(missing.code, 1)
  assert.equal(parseCliError(missing).code, 'missing_positional')

  const abort = await runCliCaptured(['workflows', 'abort', 'run-1', '--json'], env)
  assert.equal(abort.code, 0, abort.err)
  const abortHit = hub.recorded.hits.find((h) => h.path === '/api/actions/builtin%3Aworkflow/abort')!
  assert.deepEqual(abortHit.body, { input: { runId: 'run-1' } })
})

test('hidden dynamic actions do not expose commands', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const hub = await startMockHub(
    {},
    {
      defaultActions: [{ pluginId: 'builtin:test', id: 'internal', description: 'x', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, cli: { hidden: true } }],
      autoRegisterCleanup: t,
    },
  )
  const r = await runCliCaptured(['test', 'internal', '--json'], makeCliEnv(hub.url, dir))
  assert.equal(r.code, 1)
  assert.equal(parseCliError(r).code, 'unknown_command')
})

test('dynamic actions with empty command path or invalid segments fail explicitly', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const hub = await startMockHub(
    {},
    {
      defaultActions: [
        { pluginId: 'builtin:test', id: 'bad', description: 'x', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, cli: { command: [] } },
        { pluginId: 'builtin:test', id: 'bad2', description: 'x', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, cli: { command: ['bad path'] } },
      ],
      autoRegisterCleanup: t,
    },
  )
  const env = makeCliEnv(hub.url, dir)
  // The rejected actions are not mounted; invoking their (default) path re-raises the boundary error
  // instead of degrading to unknown_command
  for (const [id, match] of [
    ['bad', /empty cli\.command path/],
    ['bad2', /invalid cli\.command segment "bad path"/],
  ] as const) {
    const r = await runCliCaptured(['test', id, '--json'], env)
    assert.equal(r.code, 1)
    const err = parseCliError(r)
    assert.equal(err.code, 'invalid_command_path')
    assert.match(err.message, match)
    // The re-raised boundary error is the only stderr line (no warning noise in front of it)
    assert.equal(r.err.trim().split('\n').length, 1, r.err)
  }

  // An unrelated command still reports unknown_command, with the skipped manifests as preceding warnings
  const unrelated = await runCliCaptured(['anything', '--json'], env)
  assert.equal(unrelated.code, 1)
  assert.equal(parseCliError(unrelated).code, 'unknown_command')
  const lines = parseCliStderrLines(unrelated)
  assert.equal(lines.length, 3)
  assert.ok(lines.slice(0, 2).every((line) => 'warning' in line && (line.warning as { code: string }).code === 'invalid_command_path'))
  assert.ok('error' in lines[2]!)
})

test('dynamic actions whose properties collide with reserved flag names remain invokable via --input', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const hub = await startMockHub(
    {
      'POST /api/actions/builtin%3Atest/odd': () => ({ body: { ok: true } }),
    },
    {
      defaultActions: [
        {
          pluginId: 'builtin:test', id: 'odd', description: 'odd property names',
          inputSchema: { type: 'object', properties: { input: { type: 'string' }, current: { type: 'string' }, title: { type: 'string' } } },
          outputSchema: { type: 'object' },
        },
      ],
      autoRegisterCleanup: t,
    },
  )
  const env = makeCliEnv(hub.url, dir)

  // Colliding reserved property names do not disable the action: individual flags are skipped, --input passes them through
  const r = await runCliCaptured(['test', 'odd', '--input', '{"input":"raw","current":"c","title":"t"}', '--json'], env)
  assert.equal(r.code, 0, r.err)
  const hit = hub.recorded.hits.find((h) => h.path === '/api/actions/builtin%3Atest/odd')!
  assert.deepEqual(hit.body, { input: { input: 'raw', current: 'c', title: 't' } })

  // Help notes that these properties are only writable via --input
  const help = await runCliCaptured(['test', 'odd', '--help'], env)
  assert.equal(help.code, 0)
  assert.match(help.out, /--input/)
  assert.match(help.out, /"input"/)

  // Without positional semantics: extra positionals fail explicitly rather than being silently dropped.
  // All tokens after `--` are literal positionals (including `--json`), so the error outputs plain text.
  const extra = await runCliCaptured(['test', 'odd', 'stray', '--input', '{}', '--json'], env)
  assert.equal(extra.code, 1)
  assert.equal(parseCliError(extra).code, 'unexpected_positional')

  const extraDash = await runCliCaptured(['test', 'odd', '--', 'stray', '--json'], env)
  assert.equal(extraDash.code, 1)
  assert.match(extraDash.err, /unexpected positional argument/)
  assert.match(extraDash.err, /stray --json/)
})

test('camelCase vs kebab-case property collision fails safely instead of last-wins while preserving non-colliding flags', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const hub = await startMockHub(
    {
      'POST /api/actions/builtin%3Atest/dupe': () => ({ body: { ok: true } }),
    },
    {
      defaultActions: [
        {
          pluginId: 'builtin:test', id: 'dupe', description: 'colliding names',
          inputSchema: { type: 'object', properties: { fooBar: { type: 'string' }, 'foo-bar': { type: 'string' }, other: { type: 'string' } } },
          outputSchema: { type: 'object' },
        },
      ],
      autoRegisterCleanup: t,
    },
  )
  const env = makeCliEnv(hub.url, dir)

  // Colliding properties are still writable via --input (both keys transmitted verbatim)
  const whole = await runCliCaptured(['test', 'dupe', '--input', '{"fooBar":"camel","foo-bar":"kebab","other":"x"}', '--json'], env)
  assert.equal(whole.code, 0, whole.err)
  const hit = hub.recorded.hits.find((h) => h.path === '/api/actions/builtin%3Atest/dupe')!
  assert.deepEqual((hit.body as { input: unknown }).input, { fooBar: 'camel', 'foo-bar': 'kebab', other: 'x' })

  // Non-colliding `other` still gets its own flag, while ambiguous `--foo-bar` is omitted
  const partial = await runCliCaptured(['test', 'dupe', '--other', 'y', '--json'], env)
  assert.equal(partial.code, 0, partial.err)
  assert.deepEqual((hub.recorded.hits.at(-1)?.body as { input: unknown }).input, { other: 'y' })

  const ambiguous = await runCliCaptured(['test', 'dupe', '--foo-bar', 'z', '--json'], env)
  assert.equal(ambiguous.code, 1)
  assert.equal(parseCliError(ambiguous).code, 'unknown_flag')

  const help = await runCliCaptured(['test', 'dupe', '--help'], env)
  assert.equal(help.code, 0)
  assert.match(help.out, /fooBar/)
})

const WF_RUN_MANIFESTS = [
  {
    pluginId: 'builtin:workflow',
    id: 'run',
    description: 'Start a workflow run',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        script: { type: 'string' },
        args: {},
        resumeFromRunId: { type: 'string' },
        conversationId: { type: 'number' },
        wait: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    outputSchema: { type: 'object', properties: { run: { type: 'object' } }, required: ['run'], additionalProperties: false },
    cli: {
      command: ['workflows', 'run'],
      positional: [{ field: 'name', readFileInto: 'script' }],
      timeoutMs: 0,
    },
  },
  {
    pluginId: 'builtin:workflow',
    id: 'runs',
    description: 'List workflow runs',
    inputSchema: {
      type: 'object',
      properties: { conversationId: { type: 'number' } },
      additionalProperties: false,
    },
    outputSchema: { type: 'object', properties: { runs: { type: 'array' } }, required: ['runs'], additionalProperties: false },
    cli: { command: ['workflows', 'runs'] },
  },
]

test('conversations entry: parses and validates [id] <entryId> and --current', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const hub = await startMockHub(
    {
      'GET /api/conversations/7/entries/42': () => ({
        body: { id: '42', kind: 'pi.tool-result', model: [{ role: 'toolResult', content: [{ type: 'text', text: 'full text' }] }] },
      }),
      'GET /api/conversations/9/entries/42': () => ({ body: { id: '42', kind: 'pi.assistant' } }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)
  const envCurrent = makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '9' })

  const explicit = await runCliCaptured(['conversations', 'entry', '7', '42', '--json'], env)
  assert.equal(explicit.code, 0, explicit.err)
  assert.equal(hub.hits.at(-1)?.path, '/api/conversations/7/entries/42')
  assert.equal(JSON.parse(explicit.out).id, '42')

  const current = await runCliCaptured(['conversations', 'entry', '--current', '42', '--json'], envCurrent)
  assert.equal(current.code, 0, current.err)
  assert.equal(hub.hits.at(-1)?.path, '/api/conversations/9/entries/42')

  const currentFlag = await runCliCaptured(['conversations', 'entry', '--current', '42', '--json'], envCurrent)
  assert.equal(currentFlag.code, 0, currentFlag.err)
  assert.equal(hub.hits.at(-1)?.path, '/api/conversations/9/entries/42')

  // Missing entryId / invalid entryId / missing conversation target: fail explicitly without sending a request
  const noEntry = await runCliCaptured(['conversations', 'entry', '7', '--json'], env)
  assert.equal(noEntry.code, 1)
  assert.equal(parseCliError(noEntry).code, 'missing_conversation_target')

  // Conversation target is resolved before parsing entryId (preserves original diagnostic precedence).
  const badSingleTarget = await runCliCaptured(['conversations', 'entry', 'bad', '--json'], env)
  assert.equal(badSingleTarget.code, 1)
  assert.equal(parseCliError(badSingleTarget).code, 'missing_conversation_target')

  const badSingleCurrentMissing = await runCliCaptured(['conversations', 'entry', '--current', 'bad', '--json'], env)
  assert.equal(badSingleCurrentMissing.code, 1)
  assert.equal(parseCliError(badSingleCurrentMissing).code, 'current_conversation_missing')

  const badSingleCurrentInvalidEntry = await runCliCaptured(['conversations', 'entry', '--current', 'bad', '--json'], envCurrent)
  assert.equal(badSingleCurrentInvalidEntry.code, 1)
  assert.equal(parseCliError(badSingleCurrentInvalidEntry).code, 'invalid_id')

  const badEntry = await runCliCaptured(['conversations', 'entry', '7', 'abc', '--json'], env)
  assert.equal(badEntry.code, 1)
  assert.equal(parseCliError(badEntry).code, 'invalid_id')

  const zero = await runCliCaptured(['conversations', 'entry', '7', '0', '--json'], env)
  assert.equal(zero.code, 1)
  assert.equal(parseCliError(zero).code, 'invalid_id')

  const missing = await runCliCaptured(['conversations', 'entry', '--json'], env)
  assert.equal(missing.code, 1)
  assert.equal(parseCliError(missing).code, 'missing_positional')

  const conflict = await runCliCaptured(['conversations', 'entry', '--current', '7', '42', '--json'], envCurrent)
  assert.equal(conflict.code, 1)
  assert.equal(parseCliError(conflict).code, 'conflicting_flags')

  const missingCurrentEnv = await runCliCaptured(['conversations', 'entry', '--current', '42', '--json'], env)
  assert.equal(missingCurrentEnv.code, 1)
  assert.equal(parseCliError(missingCurrentEnv).code, 'current_conversation_missing')

  const extra = await runCliCaptured(['conversations', 'entry', '7', '42', 'x', '--json'], env)
  assert.equal(extra.code, 1)
  assert.equal(parseCliError(extra).code, 'unexpected_positional')

  const extraWithConflict = await runCliCaptured(['conversations', 'entry', '--current', '7', '42', 'x', '--json'], envCurrent)
  assert.equal(extraWithConflict.code, 1)
  assert.equal(parseCliError(extraWithConflict).code, 'unexpected_positional')

  // Existing table-driven commands (e.g. conversations get) retain positional-coercion-before-extra order.
  const getBadExtra = await runCliCaptured(['conversations', 'get', 'bad', 'extra', '--json'], env)
  assert.equal(getBadExtra.code, 1)
  assert.equal(parseCliError(getBadExtra).code, 'invalid_id')

  // conversations file keeps its exact original missing-positional guidance copy.
  const fileNoArgs = await runCliCaptured(['conversations', 'file', '--json'], env)
  assert.equal(fileNoArgs.code, 1)
  assert.equal(parseCliError(fileNoArgs).code, 'missing_positional')
  assert.equal(
    parseCliError(fileNoArgs).message,
    'missing <path> positional argument ([id] <path>, or pass --current for the conversation target)',
  )
})

test('conversations grep: parses [id] <pattern> with --current shift, preserves literal --limit rules, and renders human/json output', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-grep-')
  const grepHitBody = {
    conversationId: 7,
    scannedEntries: 12,
    hits: [
      { entryId: 15, role: 'tool', toolName: 'bash', matchCount: 2, snippets: ['...needle here...'] },
    ],
    hasMore: true,
    nextCursor: 'cur-2',
  }
  const grepEmptyBody = { conversationId: 9, scannedEntries: 4, hits: [], hasMore: false }
  const hub = await startMockHub(
    {
      'GET /api/conversations/7/grep?pattern=needle&regex=true&ignoreCase=false&scope=tool&afterResetOnly=true&limit=5&cursor=cur-1': () => ({
        body: grepHitBody,
      }),
      'GET /api/conversations/7/grep?pattern=needle&limit=1': () => ({ body: grepHitBody }),
      'GET /api/conversations/7/grep?pattern=needle&limit=101': () => ({
        status: 400,
        body: { error: { code: 'validation_error', message: 'limit must be <= 100' } },
      }),
      'GET /api/conversations/9/grep?pattern=missing': () => ({ body: grepEmptyBody }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)
  const envCurrent = makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '9' })

  const explicit = await runCliCaptured(
    [
      'conversations',
      'grep',
      '7',
      'needle',
      '--regex',
      '--ignore-case=false',
      '--scope',
      'tool',
      '--after-reset-only',
      '--limit',
      '5',
      '--cursor',
      'cur-1',
    ],
    env,
  )
  assert.equal(explicit.code, 0, explicit.err)
  assert.ok(explicit.out.includes('entry:15 [tool:bash] (2)'), explicit.out)
  assert.ok(explicit.out.includes('  ...needle here...'), explicit.out)
  assert.ok(explicit.out.includes('more: --cursor cur-2'), explicit.out)

  // Leading-zero integer literal "01" normalizes to 1 (parsePositiveInt), while 101 stays backend-validated (validation_error).
  const leadingZeroLimit = await runCliCaptured(['conversations', 'grep', '7', 'needle', '--limit', '01', '--json'], env)
  assert.equal(leadingZeroLimit.code, 0, leadingZeroLimit.err)
  assert.equal(hub.hits.at(-1)?.path, '/api/conversations/7/grep?pattern=needle&limit=1')

  const overMaxLimit = await runCliCaptured(['conversations', 'grep', '7', 'needle', '--limit', '101', '--json'], env)
  assert.equal(overMaxLimit.code, 1)
  assert.equal(parseCliError(overMaxLimit).code, 'validation_error')
  assert.equal(hub.hits.at(-1)?.path, '/api/conversations/7/grep?pattern=needle&limit=101')

  const currentEmpty = await runCliCaptured(['conversations', 'grep', '--current', 'missing'], envCurrent)
  assert.equal(currentEmpty.code, 0, currentEmpty.err)
  assert.equal(currentEmpty.out, '(no matches in #9; scanned 4 entries)\n')

  const currentJson = await runCliCaptured(['conversations', 'grep', '--current', 'missing', '--json'], envCurrent)
  assert.equal(currentJson.code, 0, currentJson.err)
  assert.deepEqual(JSON.parse(currentJson.out), grepEmptyBody)

  const hitsBeforeBad = hub.hits.length
  const badCases: Array<{ argv: string[]; envObj?: NodeJS.ProcessEnv; code: string }> = [
    { argv: ['conversations', 'grep', '--json'], code: 'missing_positional' },
    { argv: ['conversations', 'grep', '--current', '--json'], envObj: envCurrent, code: 'missing_positional' },
    { argv: ['conversations', 'grep', 'needle', '--json'], code: 'missing_conversation_target' },
    { argv: ['conversations', 'grep', '--current', 'needle', '--json'], code: 'current_conversation_missing' },
    { argv: ['conversations', 'grep', '--current', '7', 'needle', '--json'], envObj: envCurrent, code: 'conflicting_flags' },
    { argv: ['conversations', 'grep', '7', 'needle', '--limit', '0', '--json'], code: 'invalid_id' },
    { argv: ['conversations', 'grep', '7', 'needle', '--limit', '1.0', '--json'], code: 'invalid_id' },
    { argv: ['conversations', 'grep', '7', 'needle', '--limit', 'abc', '--json'], code: 'invalid_id' },
    { argv: ['conversations', 'grep', '7', 'needle', 'extra', '--json'], code: 'unexpected_positional' },
    { argv: ['conversations', 'grep', '7', 'needle', '--limit', '0', 'extra', '--json'], code: 'unexpected_positional' },
  ]
  for (const tc of badCases) {
    const res = await runCliCaptured(tc.argv, tc.envObj ?? env)
    assert.equal(res.code, 1, `expected failure for ${tc.argv.join(' ')}`)
    assert.equal(parseCliError(res).code, tc.code, `wrong error code for ${tc.argv.join(' ')}`)
  }
  assert.equal(hub.hits.length, hitsBeforeBad)
})

test('conversations get: --limit/--turns/--cursor map to query params; --current reads env var', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const hub = await startMockHub(
    {
      'GET /api/conversations/7': () => ({
        body: { id: 7, title: 'x', entries: [], nextCursor: '{"a":1}' },
      }),
      'GET /api/conversations/7?limit=10': () => ({ body: { id: 7, entries: [] } }),
      'GET /api/conversations/7?turns=5': () => ({ body: { id: 7, entries: [] } }),
      'GET /api/conversations/7?cursor=%7B%22a%22%3A1%7D': () => ({ body: { id: 7, entries: [] } }),
      'GET /api/conversations/7?limit=10&cursor=%7B%22a%22%3A1%7D': () => ({ body: { id: 7, entries: [] } }),
      'GET /api/conversations/7?turns=5&cursor=%7B%22a%22%3A1%7D': () => ({ body: { id: 7, entries: [] } }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  const plain = await runCliCaptured(['conversations', 'get', '7', '--json'], env)
  assert.equal(plain.code, 0, plain.err)
  assert.equal(JSON.parse(plain.out).id, 7)

  const limited = await runCliCaptured(['conversations', 'get', '7', '--limit', '10', '--json'], env)
  assert.equal(limited.code, 0, limited.err)
  assert.equal(hub.hits.at(-1)?.path, '/api/conversations/7?limit=10')

  const turned = await runCliCaptured(['conversations', 'get', '7', '--turns', '5', '--json'], env)
  assert.equal(turned.code, 0, turned.err)
  assert.equal(hub.hits.at(-1)?.path, '/api/conversations/7?turns=5')

  const cursor = await runCliCaptured(['conversations', 'get', '7', '--cursor', '{"a":1}', '--json'], env)
  assert.equal(cursor.code, 0, cursor.err)
  assert.equal(hub.hits.at(-1)?.path, '/api/conversations/7?cursor=%7B%22a%22%3A1%7D')

  const both = await runCliCaptured(
    ['conversations', 'get', '--current', '--limit', '10', '--cursor', '{"a":1}', '--json'],
    makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '7' }),
  )
  assert.equal(both.code, 0, both.err)
  assert.equal(hub.hits.at(-1)?.path, '/api/conversations/7?limit=10&cursor=%7B%22a%22%3A1%7D')

  const turnedCursor = await runCliCaptured(
    ['conversations', 'get', '--current', '--turns', '5', '--cursor', '{"a":1}', '--json'],
    makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '7' }),
  )
  assert.equal(turnedCursor.code, 0, turnedCursor.err)
  assert.equal(hub.hits.at(-1)?.path, '/api/conversations/7?turns=5&cursor=%7B%22a%22%3A1%7D')

  // Invalid limit / turns / conflict fail explicitly without sending request
  const hitsBeforeInvalid = hub.hits.length
  for (const args of [
    ['conversations', 'get', '7', '--limit', '0', '--json'],
    ['conversations', 'get', '7', '--limit', '501', '--json'],
    ['conversations', 'get', '7', '--limit', '1.5', '--json'],
    ['conversations', 'get', '7', '--turns', '0', '--json'],
    ['conversations', 'get', '7', '--turns', '51', '--json'],
    ['conversations', 'get', '7', '--turns', '1.5', '--json'],
    ['conversations', 'get', '7', '--limit', '10', '--turns', '5', '--json'],
  ]) {
    const bad = await runCliCaptured(args, env)
    assert.equal(bad.code, 1, args.join(' '))
    assert.equal(parseCliError(bad).code, 'invalid_flag_value', args.join(' '))
  }
  assert.equal(hub.hits.length, hitsBeforeInvalid, 'invalid flag combinations must not hit Hub')
})

test('conversations list: --profile maps to profileId and --status validates against enum', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const hub = await startMockHub(
    {
      'GET /api/conversations': () => ({ body: [] }),
      'GET /api/conversations?profileId=worker': () => ({ body: [] }),
      'GET /api/conversations?status=idle': () => ({ body: [] }),
      'GET /api/conversations?profileId=worker&status=working': () => ({ body: [] }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  const byProfile = await runCliCaptured(['conversations', 'list', '--profile', 'worker', '--json'], env)
  assert.equal(byProfile.code, 0, byProfile.err)
  assert.equal(hub.hits.at(-1)?.path, '/api/conversations?profileId=worker')

  const byStatus = await runCliCaptured(['conversations', 'list', '--status', 'idle', '--json'], env)
  assert.equal(byStatus.code, 0, byStatus.err)
  assert.equal(hub.hits.at(-1)?.path, '/api/conversations?status=idle')

  const both = await runCliCaptured(['conversations', 'list', '--profile', 'worker', '--status', 'working', '--json'], env)
  assert.equal(both.code, 0, both.err)
  assert.equal(hub.hits.at(-1)?.path, '/api/conversations?profileId=worker&status=working')

  const bad = await runCliCaptured(['conversations', 'list', '--status', 'bogus', '--json'], env)
  assert.equal(bad.code, 1)
  assert.equal(parseCliError(bad).code, 'invalid_flag_value')
  // The enum comes from protocol CONVERSATION_STATUSES; the user-facing wording follows core-input-rules.
  assert.equal(parseCliError(bad).message, '--status must be one of working|blocked|done|idle|error, got "bogus"')
})

test('send --meta: passes JSON object as body.meta; rejects non-object JSON at CLI boundary', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const hub = await startMockHub(
    {
      'POST /api/conversations/7/input': () => ({ status: 202, body: { submissionId: 'sub-9' } }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  const ok = await runCliCaptured(['send', '7', '你好', '--meta', '{"source":"cron","n":1}', '--json'], env)
  assert.equal(ok.code, 0, ok.err)
  const hit = hub.hits.find((h) => h.path === '/api/conversations/7/input')!
  assert.deepEqual(hit.body, { text: '你好', meta: { source: 'cron', n: 1 } })

  const asArray = await runCliCaptured(['send', '7', 'x', '--meta', '[1]', '--json'], env)
  assert.equal(asArray.code, 1)
  assert.equal(parseCliError(asArray).code, 'invalid_flag_value')

  // Omits meta key when --meta is not provided (preserving -- separator semantics: --json before -- is stripped, after -- stays in text)
  const noMeta = await runCliCaptured(['send', '7', '--json', '--', '--json'], env)
  assert.equal(noMeta.code, 0, noMeta.err)
  assert.deepEqual((hub.hits.at(-1)?.body as { text: string }).text, '--json')
  assert.ok(!('meta' in (hub.hits.at(-1)?.body as Record<string, unknown>)))
})

test('send --wait: uses ?wait=1; --json returns full result, human mode prints answer text', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const result = {
    conversationId: 7,
    submissionId: 'sub-9',
    text: 'answer body',
    entry: {
      id: 'e1',
      kind: 'pi.assistant',
      model: [{ role: 'assistant', content: [{ type: 'text', text: 'answer body' }] }],
    },
  }
  const hub = await startMockHub(
    {
      'POST /api/conversations/7/input?wait=1': () => ({ body: result }),
      'POST /api/conversations/7/input': () => ({ status: 202, body: { submissionId: 'sub-9' } }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  const json = await runCliCaptured(['send', '7', '你好', '--wait', '--json'], env)
  assert.equal(json.code, 0, json.err)
  assert.deepEqual(JSON.parse(json.out), result)
  assert.equal(hub.hits.at(-1)?.path, '/api/conversations/7/input?wait=1')

  const human = await runCliCaptured(['send', '7', '你好', '--wait'], env)
  assert.equal(human.code, 0, human.err)
  assert.equal(human.out, 'answer body\n')

  // Wait failure (input_unanswered 409) -> non-zero exit + error envelope
  const hub2 = await startMockHub(
    {
      'POST /api/conversations/7/input?wait=1': () => ({
        status: 409,
        body: { error: { code: 'input_unanswered', message: 'input did not receive an answer (aborted)' } },
      }),
    },
    { autoRegisterCleanup: t },
  )
  const failed = await runCliCaptured(['send', '7', 'x', '--wait', '--json'], makeCliEnv(hub2.url, dir))
  assert.equal(failed.code, 1)
  assert.equal(parseCliError(failed).code, 'input_unanswered')
})

test('workflows runs: lists all runs, --current filters by conversationId, extra positionals rejected', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const hub = await startMockHub(
    {
      'POST /api/actions/builtin%3Aworkflow/runs': (body) => {
        const input = (body as { input?: { conversationId?: number } }).input ?? {}
        return {
          body:
            input.conversationId === 7
              ? { runs: [] }
              : { runs: [{ id: 'wf_1', name: 'demo', conversationId: 1, status: 'completed', createdAt: 1, updatedAt: 1 }] },
        }
      },
    },
    { defaultActions: WF_RUN_MANIFESTS, autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  const all = await runCliCaptured(['workflows', 'runs', '--json'], env)
  assert.equal(all.code, 0, all.err)
  assert.equal((JSON.parse(all.out) as { runs: Array<{ id: string }> }).runs[0]?.id, 'wf_1')
  assert.equal(hub.hits.at(-1)?.path, '/api/actions/builtin%3Aworkflow/runs')

  const filtered = await runCliCaptured(['workflows', 'runs', '--current', '--json'], { ...env, HELMX_CONVERSATION_ID: '7' })
  assert.equal(filtered.code, 0, filtered.err)
  // --current injects conversationId context (body.conversationId);
  // server runs action uses it as filter (input.conversationId takes precedence).
  const filteredBody = (hub.hits.at(-1) as { body?: { conversationId?: number } }).body
  assert.equal(filteredBody?.conversationId, 7)

  const stray = await runCliCaptured(['workflows', 'runs', 'wf_1', '--json'], env)
  assert.equal(stray.code, 1)
  assert.equal(parseCliError(stray).code, 'unexpected_positional')
})

test('workflows run --wait: prints run/result on success and exits non-zero on failure', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const workflowName = `saved-${path.basename(dir)}`
  const doneRun = {
    id: 'wf_w',
    name: workflowName,
    conversationId: 1,
    status: 'completed',
    createdAt: 1,
    updatedAt: 2,
    result: { answer: 42 },
  }
  const hub = await startMockHub(
    {
      'POST /api/actions/builtin%3Aworkflow/run': (body) => {
        const input = (body as { input?: { wait?: boolean } }).input ?? {}
        if (input.wait === true) return { body: { run: doneRun } }
        return {
          status: 200,
          body: { run: { id: 'wf_w', name: workflowName, conversationId: 1, status: 'running', createdAt: 1, updatedAt: 1 } },
        }
      },
    },
    { defaultActions: WF_RUN_MANIFESTS, autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  const json = await runCliCaptured(['workflows', 'run', workflowName, '--wait', '--json'], env)
  assert.equal(json.code, 0, json.err)
  assert.deepEqual((JSON.parse(json.out) as { run: unknown }).run, doneRun)
  const waitBody = (hub.hits.at(-1) as { body?: { input?: { wait?: boolean; name?: string } } }).body
  assert.equal(waitBody?.input?.wait, true)
  assert.equal(waitBody?.input?.name, workflowName)

  const human = await runCliCaptured(['workflows', 'run', workflowName, '--wait'], env)
  assert.equal(human.code, 0, human.err)
  assert.match(human.out, /wf_w/)
  assert.match(human.out, /42/)

  // Without --wait, returns running run immediately
  const asyncRun = await runCliCaptured(['workflows', 'run', workflowName, '--json'], env)
  assert.equal(asyncRun.code, 0, asyncRun.err)
  assert.equal((JSON.parse(asyncRun.out) as { run: { status: string } }).run.status, 'running')

  // Failure terminal state: Hub error envelope -> non-zero exit (never mistakes empty result for success)
  const hub2 = await startMockHub(
    {
      'POST /api/actions/builtin%3Aworkflow/run': () => ({
        status: 500,
        body: { error: { code: 'workflow_failed', message: 'boom', details: { runId: 'wf_f', status: 'failed' } } },
      }),
    },
    { defaultActions: WF_RUN_MANIFESTS, autoRegisterCleanup: t },
  )
  const failed = await runCliCaptured(['workflows', 'run', workflowName, '--wait', '--json'], makeCliEnv(hub2.url, dir))
  assert.equal(failed.code, 1)
  assert.equal(parseCliError(failed).code, 'workflow_failed')
})

test('workflows run: file positional reads script, name positional sets name, passes --resume-from-run-id and --args', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const workflowName = `saved-${path.basename(dir)}`
  const hub = await startMockHub(
    {
      'POST /api/actions/builtin%3Aworkflow/run': () => ({ body: { run: { id: 'wf_x', status: 'running' } } }),
    },
    { defaultActions: WF_RUN_MANIFESTS, autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)
  const scriptPath = path.join(dir, 'demo.workflow.js')
  await fsp.writeFile(scriptPath, 'export const meta = { name: "f" }\nreturn 1\n', 'utf8')

  // File positional -> readFileInto script
  const byFile = await runCliCaptured(['workflows', 'run', scriptPath, '--json'], env)
  assert.equal(byFile.code, 0, byFile.err)
  let body = (hub.hits.at(-1) as { body?: { input?: Record<string, unknown> } }).body
  assert.match(String(body?.input?.script), /name: "f"/)
  assert.equal(body?.input?.name, undefined)

  // Missing file with ./ prefix fails explicitly (never falls back to name)
  const missing = await runCliCaptured(['workflows', 'run', './nope.js', '--json'], env)
  assert.equal(missing.code, 1)
  assert.equal(parseCliError(missing).code, 'positional_file_not_found')

  // Plain name (non-path) -> name field; kebab-case --resume-from-run-id maps to camelCase
  const byName = await runCliCaptured(
    ['workflows', 'run', workflowName, '--args', JSON.stringify({ x: 1 }), '--resume-from-run-id', 'wf_prev', '--json'],
    env,
  )
  assert.equal(byName.code, 0, byName.err)
  body = (hub.hits.at(-1) as { body?: { input?: Record<string, unknown> } }).body
  assert.equal(body?.input?.name, workflowName)
  assert.equal(body?.input?.script, undefined)
  assert.deepEqual(body?.input?.args, { x: 1 })
  assert.equal(body?.input?.resumeFromRunId, 'wf_prev')

  // Explicit --name flag bypasses readFileInto even if it matches a real directory, delegating validation to Hub
  const explicitName = await runCliCaptured(['workflows', 'run', '--name', dir, '--json'], env)
  assert.equal(explicitName.code, 0, explicitName.err)
  body = (hub.hits.at(-1) as { body?: { input?: Record<string, unknown> } }).body
  assert.equal(body?.input?.name, dir)
  assert.equal(body?.input?.script, undefined)
})

test('plugins doc: GET /api/plugins/:id/docs/:name; --json returns full envelope, human mode prints value', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-test-')
  const hub = await startMockHub(
    {
      'GET /api/plugins/builtin%3Astatusboard/docs/board': () => ({
        body: { pluginId: 'builtin:statusboard', name: 'board', value: { count: 42 } },
      }),
      'GET /api/plugins/builtin%3Astatusboard/docs/notes': () => ({
        body: { pluginId: 'builtin:statusboard', name: 'notes', value: 'plain text document' },
      }),
      'GET /api/plugins/builtin%3Astatusboard/docs/secret': () => ({
        status: 404,
        body: { error: { code: 'plugin_doc_not_found', message: 'document not published' } },
      }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  const json = await runCliCaptured(['plugins', 'doc', 'builtin:statusboard', 'board', '--json'], env)
  assert.equal(json.code, 0, json.err)
  assert.deepEqual(JSON.parse(json.out), { pluginId: 'builtin:statusboard', name: 'board', value: { count: 42 } })

  const human = await runCliCaptured(['plugins', 'doc', 'builtin:statusboard', 'board'], env)
  assert.equal(human.code, 0, human.err)
  assert.match(human.out, /count/)
  assert.match(human.out, /42/)

  const textValue = await runCliCaptured(['plugins', 'doc', 'builtin:statusboard', 'notes'], env)
  assert.equal(textValue.code, 0, textValue.err)
  assert.equal(textValue.out, 'notes\nplain text document\n')

  const missing = await runCliCaptured(['plugins', 'doc', 'builtin:statusboard', 'secret', '--json'], env)
  assert.equal(missing.code, 1)
  assert.equal(parseCliError(missing).code, 'plugin_doc_not_found')

  const noArgs = await runCliCaptured(['plugins', 'doc', 'builtin:statusboard', '--json'], env)
  assert.equal(noArgs.code, 1)
  assert.equal(parseCliError(noArgs).code, 'missing_id')
})

test('workflows run extensions: defaultCwd suppression, --args-file <path|->, and --result-only', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-wf-ext-')
  const manifests = [
    {
      pluginId: 'builtin:workflow',
      id: 'run',
      description: 'Start a workflow run',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          script: { type: 'string' },
          args: {},
          resumeFromRunId: { type: 'string' },
          conversationId: { type: 'integer' },
          nodeId: { type: 'string' },
          cwd: { type: 'string' },
          wait: { type: 'boolean' },
        },
        additionalProperties: false,
      },
      outputSchema: { type: 'object', properties: { run: { type: 'object' } }, required: ['run'], additionalProperties: false },
      cli: {
        command: ['workflows', 'run'],
        positional: [{ field: 'name', readFileInto: 'script' }],
        timeoutMs: 0,
        defaultCwd: { field: 'cwd', nodeIdField: 'nodeId', unlessFields: ['conversationId', 'resumeFromRunId'] },
        jsonFileFields: ['args'],
        resultExtract: { path: ['run', 'result'], requiresFlag: 'wait' },
      },
    },
  ]
  const hub = await startMockHub(
    {
      'POST /api/actions/builtin%3Aworkflow/run': (body) => {
        const input = ((body as { input?: Record<string, unknown> })?.input ?? {}) as Record<string, unknown>
        return {
          body: {
            run: {
              id: 'wf_ext',
              status: 'completed',
              ...(input['name'] !== 'void-wf' ? { result: { summary: 'ok', args: input['args'] } } : {}),
            },
          },
        }
      },
    },
    { defaultActions: manifests, autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  // 1. Standalone local call auto-injects ctx.cwd
  const stdLocal = await runCliCaptured(['workflows', 'run', 'my-wf', '--json'], env, { cwd: dir })
  assert.equal(stdLocal.code, 0, stdLocal.err)
  assert.deepEqual((hub.hits.at(-1)?.body as { input?: Record<string, unknown> })?.input, {
    name: 'my-wf',
    cwd: dir,
  })

  // 2. Non-local --node-id / --conversation-id / --current / --resume-from-run-id all suppress auto cwd
  await runCliCaptured(['workflows', 'run', 'my-wf', '--node-id', 'gpu-1', '--json'], env, { cwd: dir })
  assert.equal((hub.hits.at(-1)?.body as { input?: Record<string, unknown> })?.input?.['cwd'], undefined)

  await runCliCaptured(['workflows', 'run', 'my-wf', '--conversation-id', '5', '--json'], env, { cwd: dir })
  assert.equal((hub.hits.at(-1)?.body as { input?: Record<string, unknown> })?.input?.['cwd'], undefined)

  await runCliCaptured(['workflows', 'run', '--resume-from-run-id', 'wf_old', '--json'], env, { cwd: dir })
  assert.equal((hub.hits.at(-1)?.body as { input?: Record<string, unknown> })?.input?.['cwd'], undefined)

  await runCliCaptured(['workflows', 'run', 'my-wf', '--current', '--json'], { ...env, HELMX_CONVERSATION_ID: '3' }, { cwd: dir })
  assert.equal((hub.hits.at(-1)?.body as { input?: Record<string, unknown> })?.input?.['cwd'], undefined)

  // 3. --args-file <path> & --args-file - (piped stdin); conflict with --args; TTY error
  const argsFile = path.join(dir, 'args.json')
  await fsp.writeFile(argsFile, JSON.stringify({ env: 'staging', n: 2 }), 'utf8')
  const fromFile = await runCliCaptured(['workflows', 'run', 'my-wf', '--args-file', argsFile, '--json'], env, { cwd: dir })
  assert.equal(fromFile.code, 0, fromFile.err)
  assert.deepEqual((hub.hits.at(-1)?.body as { input?: Record<string, unknown> })?.input?.['args'], { env: 'staging', n: 2 })

  const fromStdin = await runCliCaptured(
    ['workflows', 'run', 'my-wf', '--args-file', '-', '--wait', '--result-only', '--json'],
    env,
    { cwd: dir, stdin: { isTTY: false, readAll: async () => '{"from":"pipe"}' } },
  )
  assert.equal(fromStdin.code, 0, fromStdin.err)
  assert.deepEqual(JSON.parse(fromStdin.out), { summary: 'ok', args: { from: 'pipe' } })

  // TTY stdin rejected
  const ttyErr = await runCliCaptured(
    ['workflows', 'run', 'my-wf', '--args-file', '-', '--json'],
    env,
    { cwd: dir, stdin: { isTTY: true, readAll: async () => '' } },
  )
  assert.equal(ttyErr.code, 1)
  assert.equal(parseCliError(ttyErr).code, 'missing_stdin')

  // Conflict --args + --args-file
  const conflict = await runCliCaptured(
    ['workflows', 'run', 'my-wf', '--args', '{}', '--args-file', argsFile, '--json'],
    env,
    { cwd: dir },
  )
  assert.equal(conflict.code, 1)
  assert.equal(parseCliError(conflict).code, 'conflicting_flags')

  // 4. --result-only without --wait fails; void result prints null in --json mode
  const noWait = await runCliCaptured(['workflows', 'run', 'my-wf', '--result-only', '--json'], env, { cwd: dir })
  assert.equal(noWait.code, 1)
  assert.equal(parseCliError(noWait).code, 'missing_required_flag')

  const voidResult = await runCliCaptured(['workflows', 'run', 'void-wf', '--wait', '--result-only', '--json'], env, { cwd: dir })
  assert.equal(voidResult.code, 0, voidResult.err)
  assert.equal(voidResult.out.trim(), 'null')
})
