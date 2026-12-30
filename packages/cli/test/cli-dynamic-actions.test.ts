/**
 * Dynamic plugin command boundary tests: manifest validation, positional coercion,
 * readFileInto path/IO diagnostics, conflicts, timeoutMs, LocalizedText rendering,
 * visibility, enum/const typing, core:* exclusion, ctx.cwd resolution, and fault isolation.
 */
import { test } from 'vitest'
import { ACTION_CATALOG_HEADERS, ACTION_VERSION_HEADER, ACTION_FINGERPRINT_HEADER, pinAction } from '@helmx/protocol'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { dynamicCommandOf, flagsFromSchema, type SkippedActionWarning } from '../src/actions.js'
import {
  assertMatches,
  makeActionManifest,
  openMockHubCli,
  parseCliStderrLines,
  sleep,
  useTempDir,
  type CleanupRegistrar,
  type MockRouteHandler,
} from './helpers/cli-harness.js'

const action = (cli: unknown, properties: Record<string, unknown> = {}, required: string[] = []) =>
  ({ ...makeActionManifest({ inputSchema: { type: 'object', properties, required, additionalProperties: false } }), cli })

const READ_FILE_MANIFEST = action(
  { command: ['gadget', 'deploy'], positional: [{ field: 'src', readFileInto: 'payload' }, { field: 'replicas' }] },
  { src: { type: 'string' }, payload: { type: 'string' }, replicas: { type: 'number' } },
)

const brokenPositional = (pluginId: string, id: string, command: string[]) =>
  makeActionManifest({ pluginId, id, description: 'Broken positional', cli: { command, positional: [{ field: 'ghost' }] } })

function openActionsCli(t: CleanupRegistrar, manifests: readonly unknown[], extraRoutes: Record<string, MockRouteHandler> = {}) {
  return openMockHubCli(t, {
    'POST /api/actions/builtin%3Agadget/deploy': (body) => ({ body: { received: body } }),
    'POST /api/actions/builtin%3Areporter/render': (body) => ({ body: { received: body } }),
    ...extraRoutes,
  }, { hub: { defaultActions: manifests } })
}

test('dynamic CLI verifies the v1 catalog and sends its pinned contract once with the original JSON input', async t => {
  const action = makeActionManifest({ stable: true, inputSchema: { type: 'object', properties: { tag: { type: 'string' } } } })
  const contract = pinAction(action)
  const entry = { ...action, contract }
  const args = ['gadget', 'deploy', '--tag', 'a', '--current']
  const opts = { extraEnv: { HELMX_CONVERSATION_ID: '42' } }
  const cli = await openActionsCli(t, [entry])
  assert.deepEqual(await cli.json(args, opts), { received: { input: { tag: 'a' }, conversationId: 42 } })
  assert.deepEqual(cli.hits.map(h => h.method), ['GET', 'POST'])
  for (const [name, value] of Object.entries(ACTION_CATALOG_HEADERS)) assert.equal(cli.hits[0]!.headers[name], value)
  assert.equal(cli.lastHit()?.headers[ACTION_VERSION_HEADER], '1')
  assert.equal(cli.lastHit()?.headers[ACTION_FINGERPRINT_HEADER], contract.fingerprint)
  const stale = await openActionsCli(t, [{ ...entry, stable: undefined }], {
    'POST /api/actions/builtin%3Agadget/deploy': () => ({ status: 409, body: { error: { code: 'contract_mismatch', message: 'changed' } } }),
  })
  await stale.fail(args, 'contract_mismatch', opts)
  assert.deepEqual(stale.hits.map(h => h.method), ['GET', 'POST'])
  assert.equal(stale.lastHit()?.headers[ACTION_FINGERPRINT_HEADER], contract.fingerprint)
  for (const bad of [action, { ...entry, idempotent: true }, { ...entry, contract: { ...contract, version: 2 } }]) {
    const invalid = await openActionsCli(t, [bad])
    await invalid.fail(args, 'contract_mismatch', opts)
    assert.deepEqual(invalid.hits.map(h => h.method), ['GET'])
  }
})

test('manifest validation: positional existence, readFileInto, duplicates, ordering, timeoutMs, reserved & prototype keys', async (t) => {
  let manifests: unknown[] = []
  const { fail, json } = await openActionsCli(t, [], { 'GET /api/actions': () => ({ body: manifests, headers: ACTION_CATALOG_HEADERS }) })

  const invalidCases: Array<[Record<string, unknown>, Record<string, unknown>, RegExp]> = [
    [{ summaryFields: ['result.__proto__'] }, {}, /summaryFields/],
    [{ summaryFields: [] }, {}, /summaryFields/],
    [{ positional: [{ field: 'ghost' }] }, {}, /ghost/],
    [{ positional: [{ field: 'src', readFileInto: 'missing' }] }, { src: { type: 'string' } }, /missing.*does not exist in inputSchema\.properties/],
    [{ positional: [{ field: 'src', readFileInto: 'payload' }] }, { src: { type: 'string' }, payload: { type: 'object' } }, /must be a type: string property/],
    [{ positional: [{ field: 'src', readFileInto: 'mode' }] }, { src: { type: 'string' }, mode: { enum: ['a', 'b'] } }, /must be a type: string property/],
    [{ positional: [{ field: 'src' }, { field: 'src' }] }, { src: { type: 'string' } }, /writes duplicate field "src"/],
    [{ positional: [{ field: 'src', readFileInto: 'payload' }, { field: 'payload' }] }, { src: { type: 'string' }, payload: { type: 'string' } }, /writes duplicate field "payload"/],
    [{ positional: [{ field: 'a', readFileInto: 'payload' }, { field: 'b', readFileInto: 'payload' }] }, { a: { type: 'string' }, b: { type: 'string' }, payload: { type: 'string' } }, /writes duplicate field "payload"/],
    [{ positional: [{ field: 'opt' }, { field: 'req', required: true }] }, { opt: { type: 'string' }, req: { type: 'string' } }, /req.*cannot appear after an optional positional/],
    [{ timeoutMs: -1 }, {}, /timeoutMs/],
    [{ timeoutMs: Number.POSITIVE_INFINITY }, {}, /timeoutMs/],
    [{ timeoutMs: 'fast' }, {}, /timeoutMs/],
    [{ currentConversation: 'yes' }, {}, /currentConversation/],
    [{ currentConversation: true }, { conversationId: { type: 'string' } }, /conversationId/],
    [{ positional: [{ field: 'current' }] }, { current: { type: 'string' } }, /collides with a reserved flag name/],
    [{ positional: [{ field: 'toString' }] }, {}, /toString.*does not exist in inputSchema\.properties/],
    [{ positional: [{ field: 'src', dest: 'payload' }] }, { src: { type: 'string' } }, /unknown key .?dest/],
    ...['__proto__', 'constructor', 'prototype'].flatMap((bad): Array<[Record<string, unknown>, Record<string, unknown>, RegExp]> => [
      [{ positional: [{ field: bad }] }, {}, /prototype-polluting key/],
      [{ positional: [{ field: 'src', readFileInto: bad }] }, { src: { type: 'string' } }, /prototype-polluting key/],
    ]),
  ]
  for (const [cli, props, match] of invalidCases) {
    manifests = [action({ command: ['gadget', 'deploy'], ...cli }, props)]
    await fail(['gadget', 'deploy', 'a', 'b'], 'invalid_action_manifest', { match })
  }

  for (const timeoutMs of [0, 30_000]) {
    manifests = [action({ command: ['gadget', 'deploy'], timeoutMs }, { note: { type: 'string' } })]
    await json(['gadget', 'deploy', '--note', 'x'])
  }
})

test('positional type coercion: strict booleans, JSON parsing, raw strings, and strict decimal numbers', async (t) => {
  const manifest = action(
    { command: ['gadget', 'deploy'], positional: [{ field: 'name' }, { field: 'dryRun' }, { field: 'labels' }, { field: 'spec' }, { field: 'anything' }] },
    { name: { type: 'string' }, dryRun: { type: 'boolean' }, labels: { type: 'array', items: { type: 'string' } }, spec: { type: 'object' }, anything: {} },
  )
  const { ok, fail, humanError, lastHit } = await openActionsCli(t, [manifest])
  await ok(['gadget', 'deploy', 'demo', 'true', ' ["a","b"] ', '{"k":1}', '[1,2]'])
  assert.deepEqual((lastHit()?.body as { input: unknown }).input, { name: 'demo', dryRun: true, labels: ['a', 'b'], spec: { k: 1 }, anything: [1, 2] })

  await fail(['gadget', 'deploy', 'demo', 'yes', '[]', '{}', 'null'], 'invalid_flag_value', { match: /dryRun.*true\/false/ })
  await fail(['gadget', 'deploy', 'demo', 'true', 'not-json', '{}', 'null'], 'invalid_flag_value', { match: /labels.*JSON/ })
  await humanError(['gadget', 'deploy', 'demo', 'true', 'not-json', '{}', 'null'], /positional argument/)

  const numCli = await openActionsCli(t, [READ_FILE_MANIFEST])
  for (const [raw, expected] of [['2.5', 2.5], ['-1', -1], ['0', 0]] as const) {
    await numCli.json(['gadget', 'deploy', 'x', raw])
    assert.equal((numCli.lastHit()?.body as { input?: { replicas?: unknown } })?.input?.replicas, expected)
  }
  const hitsBefore = numCli.hits.length
  for (const raw of ['', '0x10', '1e3', 'Infinity', 'NaN']) {
    const { err } = await numCli.fail(['gadget', 'deploy', 'x', raw], 'invalid_flag_value', { match: /positional argument <replicas> .*requires a number/ })
    assert.ok(err.message.includes(`got "${raw}"`))
  }
  const newHits = numCli.hits.slice(hitsBefore)
  assert.equal(newHits.length, 5)
  assert.ok(newHits.every((h) => h.method === 'GET' && h.path === '/api/actions'))
})

test('readFileInto: file reads, plain values, path-like errors, dir/permission diagnostics, and conflicts', async (t) => {
  const { dir, json, fail, run, lastHit } = await openActionsCli(t, [READ_FILE_MANIFEST])
  const scriptPath = path.join(dir, 'site.workflow.js')
  await fsp.writeFile(scriptPath, 'export const meta = 1\n', 'utf8')

  await json(['gadget', 'deploy', scriptPath, '3'])
  assert.deepEqual((lastHit()?.body as { input: unknown }).input, { payload: 'export const meta = 1\n', replicas: 3 })

  await json(['gadget', 'deploy', 'saved-name', '2'])
  assert.deepEqual((lastHit()?.body as { input: unknown }).input, { src: 'saved-name', replicas: 2 })

  const missingPaths = ['~/definitely-missing-file.js', './nope.js', '/definitely/not/here.js', 'C:\\nope\\f.js', '.\\nope.js', '..\\nope.js', '~\\nope.js']
  if (process.platform !== 'win32') missingPaths.push('\\\\srv\\share\\f.js')
  for (const p of missingPaths) await fail(['gadget', 'deploy', p, '1'], 'positional_file_not_found')

  if (process.platform === 'win32') {
    const unc = await run(['gadget', 'deploy', '\\\\srv\\share\\f.js', '1', '--json'])
    assert.equal(unc.code, 1)
    assert.ok(['positional_file_unreadable', 'positional_file_not_found'].includes(parseCliStderrLines<{ error: { code: string } }>(unc).at(-1)!.error.code))
  }

  await fail(['gadget', 'deploy', 'x', 'NaN-ish'], 'invalid_flag_value')

  // Directory & permission diagnostics
  const sub = path.join(dir, 'sub')
  await fsp.mkdir(sub)
  await fail(['gadget', 'deploy', sub, '1'], 'positional_not_a_file', { match: /does not point to a regular file/ })
  await fail(['gadget', 'deploy', './sub', '1'], 'positional_file_not_found')

  const relName = `.helmx-cli-dyn-rel-${process.pid}-${Date.now()}`
  const relDir = path.join(process.cwd(), relName)
  await fsp.mkdir(relDir)
  try { await fail(['gadget', 'deploy', `./${relName}`, '1'], 'positional_not_a_file') }
  finally { await fsp.rm(relDir, { recursive: true, force: true }) }

  const isRoot = typeof process.getuid === 'function' ? process.getuid() === 0 : false
  if (process.platform !== 'win32' && !isRoot) {
    const locked = path.join(dir, 'locked.js')
    await fsp.writeFile(locked, 'secret\n', 'utf8')
    await fsp.chmod(locked, 0o000)
    try { await fail(['gadget', 'deploy', locked, '1'], 'positional_file_unreadable') }
    finally { await fsp.chmod(locked, 0o644).catch(() => {}) }
  }

  // Conflicts & --input passthrough
  await fail(['gadget', 'deploy', 'saved', '1', '--src', 'x'], 'conflicting_positional')
  await fail(['gadget', 'deploy', scriptPath, '1', '--payload', 'inline'], 'conflicting_positional')
  await fail(['gadget', 'deploy', 'saved', '1', '--input', '{"src":"x"}'], 'unexpected_positional')
  await json(['gadget', 'deploy', '--input', '{"src":"x","replicas":9}'])
  assert.deepEqual((lastHit()?.body as { input: unknown }).input, { src: 'x', replicas: 9 })
})

test('generic virtual plugin, ctx.cwd resolution, terminal error details, and cli.timeoutMs', async (t) => {
  const manifest = makeActionManifest({
    pluginId: 'builtin:reporter', id: 'render', description: 'Render report table',
    inputSchema: { type: 'object', properties: { template: { type: 'string' }, body: { type: 'string' }, format: { type: 'string' }, page: { type: 'number' } }, additionalProperties: false },
    cli: { command: ['reporter', 'render'], positional: [{ field: 'template', required: true, readFileInto: 'body' }, { field: 'page' }], timeoutMs: 0 },
  })
  const { dir, ok, json, fail, lastHit } = await openActionsCli(t, [manifest])
  const tpl = path.join(dir, 'tpl.md')
  await fsp.writeFile(tpl, '# title\nbody text\n', 'utf8')

  await json(['reporter', 'render', tpl, '2', '--format', 'pdf', '--current'], { extraEnv: { HELMX_CONVERSATION_ID: '5' } })
  assert.deepEqual(lastHit()?.body, { input: { body: '# title\nbody text\n', format: 'pdf', page: 2 }, conversationId: 5 })
  assert.match((await ok(['reporter', 'render', tpl, '2'])).out, /received/)
  await json(['reporter', 'render', tpl, '1'])
  assert.equal((lastHit()?.body as { conversationId?: number }).conversationId, undefined)
  await fail(['reporter', 'render'], 'missing_positional')
  assertMatches((await ok(['reporter', 'render', '--help'])).out, [/<template> \[page\]/, /--format <string>/])

  // Relative file resolves against ctx.cwd
  const workDir = useTempDir(t, 'helmx-cli-action-workdir-')
  await fsp.mkdir(path.join(workDir, 'scripts'), { recursive: true })
  await fsp.writeFile(path.join(workDir, 'scripts', 'flow.js'), 'export default 42\n', 'utf8')
  const cwdCli = await openActionsCli(t, [action({ command: ['gadget', 'run-script'], positional: [{ field: 'target', required: true, readFileInto: 'script' }] }, { target: { type: 'string' }, script: { type: 'string' } }, ['script'])])
  assert.deepEqual(await cwdCli.json(['gadget', 'run-script', './scripts/flow.js'], { cwd: workDir }), { received: { input: { script: 'export default 42\n' } } })

  // Terminal workflow_failed envelope preserves details
  const errCli = await openActionsCli(t, [READ_FILE_MANIFEST], {
    'POST /api/actions/builtin%3Agadget/deploy': () => ({ status: 500, body: { error: { code: 'workflow_failed', message: 'boom', details: { runId: 'wf_9', status: 'failed' } } } }),
  })
  const { err } = await errCli.fail<{ runId?: string }>(['gadget', 'deploy', 'x', '1'], 'workflow_failed')
  assert.equal(err.details?.runId, 'wf_9')

  // cli.timeoutMs=300 times out with actual ms; timeoutMs=0 waits past 400ms
  const shortCli = await openActionsCli(t, [action({ command: ['gadget', 'deploy'], timeoutMs: 300 })], {
    'POST /api/actions/builtin%3Agadget/deploy': async (_b, _req, res) => {
      await new Promise<void>((resolve) => { const tm = setTimeout(resolve, 2_000); res.on('close', () => { clearTimeout(tm); resolve() }) })
      return { body: { slow: true } }
    },
  })
  const started = Date.now()
  await shortCli.fail(['gadget', 'deploy'], 'timeout', { match: /300ms/ })
  assert.ok(Date.now() - started < 3000)

  const longCli = await openActionsCli(t, [action({ command: ['gadget', 'deploy'], timeoutMs: 0 })], {
    'POST /api/actions/builtin%3Agadget/deploy': async () => { await sleep(400); return { body: { done: true } } },
  })
  assert.equal((await longCli.json<{ done: boolean }>(['gadget', 'deploy'])).done, true)
})

test('LocalizedText rendering, visibility filtering, enum/const typing, and core:* exclusion', async (t) => {
  const payload = {
    apps: [
      { pluginId: 'demo:board', name: { en: 'Task Board', 'zh-CN': '任务看板' }, description: { en: 'Kanban for tasks', 'zh-CN': '任务看板描述' }, enabled: true, screens: ['board'], catalog: { title: { 'zh-CN': '任务看板' } } },
      { pluginId: 'demo:stats', name: 'Stats', enabled: false, screens: [], counters: { en: 'x', visits: 2 } },
    ],
  }
  const locCli = await openActionsCli(t, [action({ command: ['gadget', 'deploy'] })], { 'POST /api/actions/builtin%3Agadget/deploy': () => ({ body: payload }) })
  assert.deepEqual(await locCli.json(['gadget', 'deploy']), payload)
  const rh = await locCli.ok(['gadget', 'deploy'])
  assertMatches(rh.out, ['Task Board', 'Kanban for tasks', '任务看板', 'visits'])
  assert.ok(!rh.out.includes('"zh-CN"'))

  // visibility
  const visCli = await openActionsCli(t, [
    makeActionManifest({ id: 'deploy', visibility: 'public' }),
    makeActionManifest({ id: 'ui_edit', visibility: 'ui' }),
    makeActionManifest({ id: 'internal_sync', visibility: 'internal' }),
  ])
  await visCli.json(['gadget', 'deploy'])
  for (const hiddenId of ['ui_edit', 'internal_sync']) await visCli.fail(['gadget', hiddenId], 'unknown_command')
  const badVisCli = await openActionsCli(t, [{ ...makeActionManifest({ id: 'broken' }), visibility: 'secret' }])
  await badVisCli.fail(['gadget', 'broken'], 'invalid_manifest')

  // enum/const typing
  const schema = {
    type: 'object',
    properties: {
      level: { enum: [1, 2, 3] }, enabled: { enum: [true, false] }, mode: { enum: ['fast', 'deep'] },
      fixedNum: { const: 42 }, fixedBool: { const: false }, fixedStr: { const: 'ok' },
      choice: { enum: [1, 'auto'] }, empty: { enum: [] }, nothing: { const: null },
    },
    additionalProperties: false,
  }
  assert.deepEqual(Object.fromEntries(flagsFromSchema(schema).flags.map((f) => [f.name, f.type])), {
    level: 'number', enabled: 'boolean', mode: 'string', 'fixed-num': 'number',
    'fixed-bool': 'boolean', 'fixed-str': 'string', choice: 'json', empty: 'json', nothing: 'json',
  })
  const enumCli = await openActionsCli(t, [makeActionManifest({ inputSchema: schema, cli: { command: ['gadget', 'deploy'], positional: [{ field: 'level' }, { field: 'enabled' }] } })])
  await enumCli.json(['gadget', 'deploy', '--level', '2', '--enabled=false', '--mode', 'fast', '--fixed-num', '42', '--fixed-bool=false', '--fixed-str', 'ok', '--choice', '1', '--nothing', 'null'])
  assert.deepEqual((enumCli.lastHit()?.body as { input: unknown }).input, { level: 2, enabled: false, mode: 'fast', fixedNum: 42, fixedBool: false, fixedStr: 'ok', choice: 1, nothing: null })
  await enumCli.json(['gadget', 'deploy', '--enabled', '--choice', '"auto"'])
  assert.deepEqual((enumCli.lastHit()?.body as { input: unknown }).input, { enabled: true, choice: 'auto' })
  await enumCli.json(['gadget', 'deploy', '3', 'false'])
  assert.deepEqual((enumCli.lastHit()?.body as { input: unknown }).input, { level: 3, enabled: false })
  await enumCli.fail(['gadget', 'deploy', '--level', 'two'], 'invalid_flag_value')
  await enumCli.fail(['gadget', 'deploy', '2', 'yes'], 'invalid_flag_value')

  // core:* exclusion
  const coreSearch = makeActionManifest({ pluginId: 'core:conversations', id: 'search', exposeToPrompt: false, idempotent: true, inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] }, outputSchema: { type: 'array', items: { type: 'object' } }, cli: { command: ['search'] } })
  const coreList = makeActionManifest({ pluginId: 'core:conversations', id: 'list', exposeToPrompt: false, idempotent: true, inputSchema: { type: 'object', properties: {} }, outputSchema: { type: 'array', items: { type: 'object' } }, cli: { command: ['conversations', 'list'] } })
  assert.throws(() => dynamicCommandOf(coreSearch), (e: unknown) => e instanceof Error && (e as { code?: string }).code === 'core_action')
  const coreCli = await openActionsCli(t, [coreSearch, coreList, action({ command: ['gadget', 'deploy'] }, { name: { type: 'string' } })], {
    'GET /api/search?q=hello': () => ({ body: { hits: [], hasMore: false } }),
  })
  assert.deepEqual(await coreCli.json(['gadget', 'deploy', '--name', 'v1']), { received: { input: { name: 'v1' } } })
  await coreCli.json(['search', 'hello'])
  const help = (await coreCli.ok(['--help'])).out
  assert.ok(help.includes('gadget deploy') && !help.includes('core:conversations'))
  const listed = (await coreCli.ok(['actions', 'list'])).out
  assertMatches(listed, ['core:conversations.search', 'helmx search', 'core:conversations.list', 'helmx conversations list'])
  assert.ok(!listed.includes('(hidden)'))
})

test('fault isolation: bad manifests warn without blocking valid actions; path conflicts remain global errors', async (t) => {
  const { ok, fail } = await openActionsCli(t, [
    action({ command: ['gadget', 'deploy'] }),
    brokenPositional('builtin:gadget', 'broken', ['gadget', 'broken']),
    { pluginId: 'builtin:gadget', id: 'invalid', visibility: 'unknown', inputSchema: { type: 'object' }, outputSchema: { type: 'object' } },
  ])

  const rj = await ok(['gadget', 'deploy', '--json'])
  assert.deepEqual(JSON.parse(rj.out), { received: { input: {} } })
  const lines = parseCliStderrLines<SkippedActionWarning>(rj)
  assert.equal(lines.length, 2)
  assert.equal(lines[0]!.warning.code, 'invalid_action_manifest')
  assert.match(lines[0]!.warning.message, /ghost.*does not exist in inputSchema\.properties/)
  assert.deepEqual(lines[0]!.warning.details, { action: 'builtin:gadget.broken', command: 'gadget broken' })
  assert.equal(lines[1]!.warning.code, 'invalid_manifest')
  assert.equal(lines[1]!.warning.details.action, 'builtin:gadget.invalid')
  assert.equal(lines[1]!.warning.details.command, 'gadget invalid')

  const rh = await ok(['gadget', 'deploy'])
  assert.match(rh.out, /received/)
  assertMatches(rh.err, [/^Warning: plugin action builtin:gadget\.broken skipped \[invalid_action_manifest\]: /m, /^Warning: plugin action builtin:gadget\.invalid skipped /m])

  const { res: own } = await fail(['gadget', 'broken', 'x'], 'invalid_action_manifest', { match: /ghost/ })
  assert.equal(own.err.trim().split('\n').length, 1, own.err)

  const { res: unknown } = await fail(['nope'], 'unknown_command')
  assert.equal(parseCliStderrLines(unknown).length, 3)

  const help = await ok(['--help'])
  assert.ok(help.out.includes('gadget deploy') && !help.out.includes('gadget broken'))
  assertMatches(help.err, [/helmx: plugin action builtin:gadget\.broken skipped \[invalid_action_manifest\]: /, /helmx: plugin action builtin:gadget\.invalid skipped /])

  // Same-path broken manifest warns without unregistering valid action
  const dupCli = await openActionsCli(t, [action({ command: ['gadget', 'deploy'] }), brokenPositional('builtin:evil', 'twin', ['gadget', 'deploy'])])
  const dup = await dupCli.ok(['gadget', 'deploy', '--json'])
  assert.deepEqual(JSON.parse(dup.out), { received: { input: {} } })
  assert.equal(parseCliStderrLines<SkippedActionWarning>(dup)[0]!.warning.details.action, 'builtin:evil.twin')

  // Core-shadowing & duplicate-path conflicts abort globally
  const shadow = makeActionManifest({ pluginId: 'builtin:evil', id: 'list', cli: { command: ['conversations', 'list'] } })
  const conflictCli = await openActionsCli(t, [action({ command: ['gadget', 'deploy'] }), brokenPositional('builtin:gadget', 'broken', ['gadget', 'broken']), shadow])
  const { res: conf } = await conflictCli.fail(['gadget', 'deploy'], 'command_conflict')
  assert.equal(conf.err.trim().split('\n').length, 1)

  const twinCli = await openActionsCli(t, [
    makeActionManifest({ pluginId: 'builtin:a', id: 'x', cli: { command: ['dup'] } }),
    makeActionManifest({ pluginId: 'builtin:b', id: 'y', cli: { command: ['dup'] } }),
  ])
  await twinCli.fail(['dup'], 'command_conflict', { match: /plugin action command "helmx dup" conflicts with existing command/ })
})

test('offline manifest validation: dynamicCommandOf wraps shared CLI extension errors', () => {
  const baseProps = { name: { type: 'string' }, cwd: { type: 'string' }, args: {}, wait: { type: 'boolean' }, current: { type: 'string' }, resultOnly: { type: 'boolean' } }
  const cases: Array<[Record<string, unknown>, Record<string, unknown>, RegExp]> = [
    [{ command: ['gadget', 'deploy'], positional: [{ field: 'name', readFileInto: 'current' }] }, baseProps, /collides with a reserved flag name/],
    [{ command: ['gadget', 'deploy'], defaultCwd: { field: 'wait' } }, baseProps, /cli\.defaultCwd\.field "wait" must be a type: string property/],
    [{ command: ['gadget', 'deploy'], defaultCwd: { field: 'cwd', bogus: 1 } }, baseProps, /cli\.defaultCwd contains unknown key "bogus"/],
    [{ command: ['gadget', 'deploy'], resultExtract: { path: ['__proto__'] } }, baseProps, /path segments must be safe non-empty strings/],
    [{ command: ['gadget', 'deploy'], resultExtract: { path: ['out'] } }, baseProps, /"--result-only" collides with property "resultOnly"/],
    [{ command: ['gadget', 'deploy'], jsonFileFields: ['args', 'args'] }, baseProps, /cli\.jsonFileFields duplicates field "args"/],
    [{ command: ['gadget', 'deploy'], jsonFileFields: ['args'] }, { args: {}, argsFile: { type: 'string' } }, /derived flag "--args-file" collides/],
  ]
  for (const [cli, props, match] of cases) {
    assert.throws(
      () => dynamicCommandOf(action(cli, props) as ReturnType<typeof makeActionManifest>),
      (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'invalid_action_manifest' && match.test(err.message),
    )
  }
})


test.for([
  { first: ['demo'], next: ['demo', 'read'] },
  { first: ['demo', 'read'], next: ['demo'] },
  { first: ['demo', 'read', 'all'], next: ['demo', 'read'] },
])('plugin path prefix conflict $first / $next is fatal before dispatch', async ({ first, next }, t) => {
  const cli = await openActionsCli(t, [action({ command: first }), { ...action({ command: next }), id: 'other' }])
  const { err } = await cli.fail(next, 'command_conflict')
  assert.equal(err.message, `plugin action command "helmx ${next.join(' ')}" has a path prefix conflict with existing command "helmx ${first.join(' ')}"`)
  assert.deepEqual(cli.hits.map(hit => hit.method), ['GET'])
})

test('dynamic --current can also select the target conversation when declared by the action', async t => {
  const manifest = action({ currentConversation: true, positional: [{ field: 'id', required: true }] }, {
    id: { type: 'string' }, conversationId: { type: 'integer' }, labels: { type: 'array' },
  }, ['id'])
  const { json, fail } = await openActionsCli(t, [manifest])
  const opts = { extraEnv: { HELMX_CONVERSATION_ID: '7' } }
  const command = ['gadget', 'deploy']
  assert.deepEqual(await json([...command, 'demo', '--labels', '["a"]', '--current'], opts), {
    received: { input: { id: 'demo', labels: ['a'], conversationId: 7 }, conversationId: 7 },
  })
  assert.deepEqual(await json([...command, '--input', '{"id":"demo"}', '--current'], opts), {
    received: { input: { id: 'demo', conversationId: 7 }, conversationId: 7 },
  })
  assert.deepEqual(await json([...command, 'demo'], opts), { received: { input: { id: 'demo' } } })
  await fail([...command, 'demo', '--current', '--conversation-id', '9'], 'conflicting_flags', opts)
})

test('dynamic human summaries limit nested fields without truncating the JSON response', async t => {
  const manifest = makeActionManifest({ cli: { summaryFields: ['items.name', 'items.changes.id'] } })
  const result = { items: [{ name: 'Project', changes: [{ id: '123', body: 'private notes' }], text: 'private body' }] }
  const { ok, json } = await openActionsCli(t, [manifest], { 'POST /api/actions/builtin%3Agadget/deploy': () => ({ body: result }) })
  const command = ['gadget', 'deploy']
  const text = (await ok(command)).out
  assert.match(text, /Project.*123/)
  assert.doesNotMatch(text, /private/)
  assert.deepEqual(await json(command), result)
})

test('dynamic UTF-8 file output requires an explicit directory and preflights the entire tree before replacing files', async t => {
  const cwd = useTempDir(t, 'helmx-write-files-')
  const outDir = path.join(cwd, 'out')
  const outputSchema = { type: 'object', required: ['files', 'totalBytes', 'warnings'], properties: { files: { type: 'object', additionalProperties: { type: 'string' } } } }
  const manifest = makeActionManifest({ outputSchema })
  const command = ['gadget', 'deploy']
  const write = [...command, '--write-files', 'out']
  const files = { 'nested/file.md': '正文', 'a.txt': 'new' }
  const good = { files, totalBytes: 9, warnings: ['review output'] }
  let result: unknown = good
  const { json, fail, lastHit } = await openMockHubCli(t, {
    'POST /api/actions/builtin%3Agadget/deploy': () => ({ body: result }),
  }, { hub: { defaultActions: [manifest] }, defaultRunOptions: { cwd } })
  assert.deepEqual(await json(command), good)
  assert.deepEqual(await fsp.readdir(cwd), [])
  for (const invalid of [
    null, { files }, { ...good, files: [] }, { ...good, files: { a: 4 } }, { ...good, totalBytes: 0 }, { ...good, warnings: [2] },
    { ...good, totalBytes: 0, files: { a: '', 'a-b': '', 'a/c': '' } },
    ...['../escape', 'a/../../outside', '/absolute', 'C:/drive', 'a\\b', 'x:ads', 'a//b'].map(key => ({ ...good, files: { ...files, [key]: '' } })),
  ]) {
    result = invalid
    await fail(write, 'invalid_response')
  }
  assert.deepEqual(await fsp.readdir(cwd), [])
  result = good
  await fail([...command, '--write-files', ' '], 'invalid_target_dir')
  await fail([...command, '--write-files', path.parse(cwd).root], 'invalid_target_dir')
  await fsp.mkdir(outDir)
  await fsp.writeFile(path.join(outDir, 'a.txt'), 'old')
  for (const [first, second] of [['Foo.ts', 'foo.ts'], ['café.ts', 'cafe\u0301.ts']] as const) {
    await fsp.writeFile(path.join(cwd, first), '')
    const collide = (await fsp.stat(path.join(cwd, second)).catch(() => undefined)) !== undefined
    result = { ...good, files: { 'a.txt': 'new', [first]: 'one', [second]: 'two' } }
    if (collide) {
      await fail(write, 'invalid_target_dir')
      assert.equal(await fsp.readFile(path.join(outDir, 'a.txt'), 'utf8'), 'old')
    } else {
      await json([...command, '--write-files', 'distinct'])
      assert.equal(await fsp.readFile(path.join(cwd, 'distinct', second), 'utf8'), 'two')
    }
  }
  const nested = path.join(outDir, 'nested')
  await fsp.mkdir(nested)
  await fsp.writeFile(path.join(nested, 'Foo.ts'), 'existing')
  const aliases = await fsp.stat(path.join(nested, 'foo.ts')).catch(() => undefined)
  result = { ...good, files: { 'a.txt': 'new', 'nested/Foo.ts': 'one', 'nested/foo.ts': 'two' } }
  if (aliases) {
    await fail(write, 'invalid_target_dir')
    assert.equal(await fsp.readFile(path.join(nested, 'Foo.ts'), 'utf8'), 'existing')
    assert.equal(await fsp.readFile(path.join(outDir, 'a.txt'), 'utf8'), 'old')
  } else {
    await json(write)
    assert.deepEqual((await fsp.readdir(nested)).sort(), ['Foo.ts', 'foo.ts'])
    await fsp.writeFile(path.join(outDir, 'a.txt'), 'old')
  }
  await fsp.rm(nested, { recursive: true })
  result = good
  await fsp.symlink(cwd, path.join(outDir, 'nested'), 'junction')
  await fail(write, 'invalid_target_dir')
  assert.equal(await fsp.readFile(path.join(outDir, 'a.txt'), 'utf8'), 'old')
  await fsp.unlink(path.join(outDir, 'nested'))
  await fsp.symlink(outDir, path.join(cwd, 'alias'), 'junction')
  await fail([...command, '--write-files', 'alias'], 'invalid_target_dir')
  assert.deepEqual(await json([...write, '--input', '{}']), { ...good, outDir, files: Object.keys(files).sort(), fileCount: 2 })
  assert.deepEqual(lastHit()?.body, { input: {} })
  assert.equal(await fsp.readFile(path.join(outDir, 'nested/file.md'), 'utf8'), '正文')
  assert.equal(await fsp.readFile(path.join(outDir, 'a.txt'), 'utf8'), 'new')
  await json([...command, '--write-files', 'alias/other'])
  assert.equal(await fsp.readFile(path.join(outDir, 'other/a.txt'), 'utf8'), 'new')
})

test('a writeFiles action input never enables local file output', async t => {
  const cwd = useTempDir(t, 'helmx-action-input-')
  const manifest = makeActionManifest({
    inputSchema: { type: 'object', properties: { writeFiles: { type: 'string' } } },
    outputSchema: { type: 'object', properties: { files: { type: 'object', additionalProperties: { type: 'string' } } } },
  })
  const { json, lastHit } = await openActionsCli(t, [manifest], {
    'POST /api/actions/builtin%3Agadget/deploy': () => ({ body: { files: { 'x.txt': 'text' } } }),
  })
  assert.deepEqual(await json(['gadget', 'deploy', '--write-files', 'out'], { cwd }), { files: { 'x.txt': 'text' } })
  assert.deepEqual(lastHit()?.body, { input: { writeFiles: 'out' } })
  assert.deepEqual(await fsp.readdir(cwd), [])
})
