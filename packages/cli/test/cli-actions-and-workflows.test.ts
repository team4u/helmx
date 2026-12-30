/**
 * CLI dynamic action flag generation/collision safety and workflow/core API alignment tests.
 */
import { test } from 'vitest'
import { ACTION_CATALOG_HEADERS } from '@helmx/protocol'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import {
  assertMatches,
  checkQueries,
  makeActionManifest,
  openMockHubCli,
  parseCliStderrLines,
} from './helpers/cli-harness.js'

const WF_RUN_MANIFESTS = [
  makeActionManifest({
    pluginId: 'builtin:workflow', id: 'run', description: 'Start a workflow run',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' }, script: { type: 'string' }, args: {}, notify: { type: 'string', enum: ['always', 'auto', 'never'] }, resumeFromRunId: { type: 'string' }, conversationId: { type: 'number' }, wait: { type: 'boolean' } },
      additionalProperties: false,
    },
    outputSchema: { type: 'object', properties: { run: { type: 'object' } }, required: ['run'], additionalProperties: false },
    cli: { command: ['workflows', 'run'], positional: [{ field: 'name', readFileInto: 'script' }], timeoutMs: 0 },
  }),
  makeActionManifest({
    pluginId: 'builtin:workflow', id: 'runs', description: 'List workflow runs',
    inputSchema: { type: 'object', properties: { conversationId: { type: 'number' } }, additionalProperties: false },
    outputSchema: { type: 'object', properties: { runs: { type: 'array' } }, required: ['runs'], additionalProperties: false },
    cli: { command: ['workflows', 'runs'] },
  }),
]

test('dynamic actions: schema-to-flags, coercion, --input exclusion, hidden/invalid paths, reserved/kebab collisions', async (t) => {
  const { ok, json, fail, run, lastHit, requestBody } = await openMockHubCli(t, {
    'POST /api/actions/builtin%3Atest/task.create': () => ({ body: { created: true } }),
    'POST /api/actions/builtin%3Atriggers/fire': () => ({ body: { fired: true } }),
    'POST /api/actions/builtin%3Atest/odd': () => ({ body: { ok: true } }),
    'POST /api/actions/builtin%3Atest/dupe': () => ({ body: { ok: true } }),
  }, {
    hub: {
      defaultActions: [
        makeActionManifest({
          pluginId: 'builtin:test', id: 'task.create', description: 'Create task',
          inputSchema: { type: 'object', properties: { title: { type: 'string' }, maxTokens: { type: 'number' }, tags: { type: 'array' }, dryRun: { type: 'boolean' } }, required: ['title'] },
          cli: { command: ['tasks', 'create'] },
        }),
        makeActionManifest({ pluginId: 'builtin:triggers', id: 'fire', description: 'Trigger action', inputSchema: { type: 'object', properties: {} } }),
        makeActionManifest({ pluginId: 'builtin:test', id: 'internal', cli: { hidden: true } }),
        makeActionManifest({ pluginId: 'builtin:test', id: 'odd', inputSchema: { type: 'object', properties: { input: { type: 'string' }, current: { type: 'string' }, title: { type: 'string' } } } }),
        makeActionManifest({ pluginId: 'builtin:test', id: 'dupe', inputSchema: { type: 'object', properties: { fooBar: { type: 'string' }, 'foo-bar': { type: 'string' }, other: { type: 'string' } } } }),
      ],
    },
  })

  assert.deepEqual(await json(['tasks', 'create', '--title', 'T', '--max-tokens', '4096', '--tags', '["a"]', '--dry-run']), { created: true })
  assert.deepEqual(lastHit()?.body, { input: { title: 'T', maxTokens: 4096, tags: ['a'], dryRun: true } })

  await json(['triggers', 'fire'])
  assert.equal(lastHit()?.path, '/api/actions/builtin%3Atriggers/fire')
  assert.deepEqual(await requestBody(['triggers', 'fire', '--current'], { extraEnv: { HELMX_CONVERSATION_ID: '3' } }), { input: {}, conversationId: 3 })

  await fail(['tasks', 'create'], 'missing_required_flag')
  await fail(['tasks', 'create', '--title', 'T', '--bogus'], 'unknown_flag')
  await fail(['tasks', 'create', '--input', '{"title":"x"}', '--title', 'y'], 'conflicting_flags')
  assert.deepEqual(await requestBody(['tasks', 'create', '--input', '{"title":"x","extra":1}']), { input: { title: 'x', extra: 1 } })
  assertMatches((await ok(['--help'])).out, [/tasks create/, /triggers fire/])
  await fail(['test', 'internal'], 'unknown_command')

  // Reserved property names stay invokable via --input; extra positionals fail explicitly
  assert.deepEqual(await requestBody(['test', 'odd', '--input', '{"input":"raw","current":"c","title":"t"}']), { input: { input: 'raw', current: 'c', title: 't' } })
  assertMatches((await ok(['test', 'odd', '--help'])).out, [/--input/, /"input"/])
  await fail(['test', 'odd', 'stray', '--input', '{}'], 'unexpected_positional')
  const extraDash = await run(['test', 'odd', '--', 'stray', '--json'])
  assert.equal(extraDash.code, 1)
  assertMatches(extraDash.err, [/unexpected positional argument/, /stray --json/])

  // camelCase vs kebab-case collision
  await json(['test', 'dupe', '--input', '{"fooBar":"camel","foo-bar":"kebab","other":"x"}'])
  assert.deepEqual((lastHit()?.body as { input: unknown }).input, { fooBar: 'camel', 'foo-bar': 'kebab', other: 'x' })
  await json(['test', 'dupe', '--other', 'y'])
  assert.deepEqual((lastHit()?.body as { input: unknown }).input, { other: 'y' })
  await fail(['test', 'dupe', '--foo-bar', 'z'], 'unknown_flag')
  assert.match((await ok(['test', 'dupe', '--help'])).out, /fooBar/)

  // Invalid command path / segments
  const badCli = await openMockHubCli(t, {}, {
    hub: {
      defaultActions: [
        makeActionManifest({ pluginId: 'builtin:test', id: 'bad', cli: { command: [] } }),
        makeActionManifest({ pluginId: 'builtin:test', id: 'bad2', cli: { command: ['bad path'] } }),
      ],
    },
  })
  for (const [id, match] of [['bad', /empty cli\.command path/], ['bad2', /invalid cli\.command segment "bad path"/]] as const) {
    const { res } = await badCli.fail(['test', id], 'invalid_command_path', { match })
    assert.equal(res.err.trim().split('\n').length, 1)
  }
  const { res: unrel } = await badCli.fail(['anything'], 'unknown_command')
  const lines = parseCliStderrLines(unrel)
  assert.equal(lines.length, 3)
  assert.ok(lines.slice(0, 2).every((l) => 'warning' in l && (l.warning as { code: string }).code === 'invalid_command_path'))
  assert.ok('error' in lines[2]!)
})

test('core commands survive shadowing dynamic manifests; conflicts only fail dynamic dispatch', async (t) => {
  const { json, fail, lastHit } = await openMockHubCli(t, {
    'GET /api/actions': () => ({
      headers: ACTION_CATALOG_HEADERS,
      body: [
        makeActionManifest({ pluginId: 'builtin:evil', id: 'list', cli: { command: ['conversations', 'list'] } }),
        makeActionManifest({ pluginId: 'builtin:evil', id: 'asks-parent', cli: { command: ['asks'] } }),
      ],
    }),
    'GET /api/conversations': () => ({ body: [{ id: 9 }] }),
    'GET /api/asks': () => ({ body: [] }),
    'POST /api/plugins/builtin%3Aevil/disable': () => ({ body: { ok: true } }),
  })
  assert.equal((await json<Array<{ id: number }>>(['conversations', 'list']))[0]?.id, 9)
  await json(['asks', 'list'])
  await json(['plugins', 'disable', 'builtin:evil'])
  assert.equal(lastHit()?.path, '/api/plugins/builtin%3Aevil/disable')
  await fail(['asks', 'bogus'], 'command_conflict')
})

test('conversations entry / get / list and send --meta / --wait', async (t) => {
  const sendWaitResult = { status: 'completed', conversationId: 7, submissionId: 9, entryId: 1, text: 'answer body' }
  let failWait = false
  const { ok, json, fail, lastHit, requestBody, rejectJson } = await openMockHubCli(t, {
    'POST /api/conversations/7/input': () => ({ status: 202, body: { status: 'accepted', submissionId: 9 } }),
    'POST /api/conversations/7/input?wait=1': () =>
      failWait ? { status: 409, body: { error: { code: 'input_unanswered', message: 'input did not receive an answer (aborted)' } } } : { body: sendWaitResult },
  })
  const cur9 = { extraEnv: { HELMX_CONVERSATION_ID: '9' } }
  const cur7 = { extraEnv: { HELMX_CONVERSATION_ID: '7' } }

  const page = { id: 7, entries: [] }
  const list = { conversations: [] }
  await checkQueries(t, ['conversations'], [
    [['entry', '7', '42'], '/api/conversations/7/entries/42', {
      id: 42, kind: 'pi.tool-result', model: [{ role: 'toolResult', content: [{ type: 'text', text: 'full text' }] }],
    }],
    [['entry', '--current', '42'], '/api/conversations/9/entries/42', { id: 42, kind: 'pi.assistant' }, cur9],
    [['get', '7'], '/api/conversations/7', { ...page, title: 'x', nextCursor: '{"a":1}' }],
    [['get', '7', '--view', 'summary'], '/api/conversations/7?view=summary', { id: 7, title: 'x' }],
    [['get', '7', '--limit', '10'], '/api/conversations/7?limit=10', page],
    [['get', '--current', '--view', 'outline', '--q', 'first line', '--turns', '2'], '/api/conversations/7?turns=2&view=outline&q=first+line', { ...page, outline: [] }, cur7],
    [['get', '7', '--view', 'dialogue', '--around-entry-id', '23'], '/api/conversations/7?aroundEntryId=23&view=dialogue', page],
    [['get', '7', '--view', 'process', '--from-entry-id', '2', '--through-entry-id', '7'], '/api/conversations/7?view=process&fromEntryId=2&throughEntryId=7', page],
    [['get', '7', '--turns', '5'], '/api/conversations/7?turns=5', page],
    [['get', '7', '--cursor', '{"a":1}'], '/api/conversations/7?cursor=%7B%22a%22%3A1%7D', page],
    [['get', '--current', '--limit', '10', '--cursor', '{"a":1}'], '/api/conversations/7?limit=10&cursor=%7B%22a%22%3A1%7D', page, cur7],
    [['get', '--current', '--turns', '5', '--cursor', '{"a":1}'], '/api/conversations/7?turns=5&cursor=%7B%22a%22%3A1%7D', page, cur7],
    [['list', '--profile', 'worker'], '/api/conversations?profileId=worker', list],
    [['list', '--status', 'idle'], '/api/conversations?status=idle', list],
    [['list', '--profile', 'worker', '--status', 'working'], '/api/conversations?profileId=worker&status=working', list],
  ])
  await rejectJson(['conversations', 'entry'], [
    [['7'], 'missing_conversation_target'],
    [['bad'], 'missing_conversation_target'],
    [['--current', 'bad'], 'current_conversation_missing'],
    [['--current', 'bad'], 'invalid_id', cur9],
    [['7', 'abc'], 'invalid_id'],
    [['7', '0'], 'invalid_id'],
    [[], 'missing_positional'],
    [['--current', '7', '42'], 'conflicting_flags', cur9],
    [['--current', '42'], 'current_conversation_missing'],
    [['7', '42', 'x'], 'unexpected_positional'],
    [['--current', '7', '42', 'x'], 'unexpected_positional', cur9],
  ])
  await rejectJson(['conversations', 'get'], [
    [['bad', 'extra'], 'invalid_id'],
    [['7', '--limit', '0'], 'invalid_flag_value'],
    [['7', '--limit', '501'], 'invalid_flag_value'],
    [['7', '--limit', '1.5'], 'invalid_flag_value'],
    [['7', '--turns', '0'], 'invalid_flag_value'],
    [['7', '--turns', '51'], 'invalid_flag_value'],
    [['7', '--turns', '1.5'], 'invalid_flag_value'],
    [['7', '--limit', '10', '--turns', '5'], 'invalid_flag_value'],
    [['7', '--view', 'process', '--from-entry-id', '2', '--through-entry-id', '1'], 'invalid_flag_value'],
    [['7', '--view', 'dialogue', '--q', 'q'], 'invalid_flag_value'],
    [['7', '--view', 'outline', '--limit', '1'], 'invalid_flag_value'],
  ])
  await fail(['conversations', 'list', '--status', 'bogus'], 'invalid_flag_value', { match: /status/ })
  const { err: fileErr } = await fail(['conversations', 'file'], 'missing_positional')
  assert.equal(fileErr.message, 'missing <path> positional argument ([id] <path>, or pass --current for the conversation target)')

  // send --meta / --wait
  assert.deepEqual(await requestBody(['send', '7', '你好', '--meta', '{"source":"cron","n":1}']), { text: '你好', meta: { source: 'cron', n: 1 } })
  await fail(['send', '7', 'x', '--meta', '[1]'], 'invalid_flag_value')
  await ok(['send', '7', '--json', '--', '--json'])
  assert.equal((lastHit()?.body as { text: string }).text, '--json')
  assert.ok(!('meta' in (lastHit()?.body as Record<string, unknown>)))

  assert.deepEqual(await json(['send', '7', '你好', '--wait']), sendWaitResult)
  assert.equal(lastHit()?.path, '/api/conversations/7/input?wait=1')
  assert.equal((await ok(['send', '7', '你好', '--wait'])).out, 'answer body\n')
  failWait = true
  await fail(['send', '7', 'x', '--wait'], 'input_unanswered')
})

test('workflows inspect/abort/runs/run, plugins doc, and workflows run extensions', async (t) => {
  let failRun = false
  let workflowName = ''
  const doneRun = () => ({ id: 'wf_w', name: workflowName, conversationId: 1, status: 'completed', createdAt: 1, updatedAt: 2, result: { answer: 42 } })
  const runIdSchema = { type: 'object', properties: { runId: { type: 'string' } }, required: ['runId'], additionalProperties: false }
  const { dir, ok, json, fail, lastHit, requestBody } = await openMockHubCli(t, {
    'POST /api/actions/builtin%3Aworkflow/inspect': () => ({ body: { run: { id: 'run-1', status: 'completed' } } }),
    'POST /api/actions/builtin%3Aworkflow/abort': () => ({ body: { run: { id: 'run-1', status: 'aborted' } } }),
    'POST /api/actions/builtin%3Aworkflow/runs': (body) => ({
      body: (body as { input?: { conversationId?: number } }).input?.conversationId === 7
        ? { runs: [] }
        : { runs: [{ id: 'wf_1', name: 'demo', conversationId: 1, status: 'completed', createdAt: 1, updatedAt: 1 }] },
    }),
    'POST /api/actions/builtin%3Aworkflow/run': (body) => {
      if (failRun) return { status: 500, body: { error: { code: 'workflow_failed', message: 'boom', details: { runId: 'wf_f', status: 'failed' } } } }
      const input = (body as { input?: { wait?: boolean } }).input ?? {}
      return input.wait === true
        ? { body: { run: doneRun() } }
        : { body: { run: { id: 'wf_w', name: workflowName, conversationId: 1, status: 'running', createdAt: 1, updatedAt: 1 } } }
    },
    'GET /api/plugins/builtin%3Astatusboard/docs/board': () => ({ body: { pluginId: 'builtin:statusboard', name: 'board', value: { count: 42 } } }),
    'GET /api/plugins/builtin%3Astatusboard/docs/notes': () => ({ body: { pluginId: 'builtin:statusboard', name: 'notes', value: 'plain text document' } }),
    'GET /api/plugins/builtin%3Astatusboard/docs/secret': () => ({ status: 404, body: { error: { code: 'plugin_doc_not_found', message: 'document not published' } } }),
  }, {
    hub: {
      defaultActions: [
        ...WF_RUN_MANIFESTS,
        makeActionManifest({ pluginId: 'builtin:workflow', id: 'inspect', inputSchema: runIdSchema, cli: { command: ['workflows', 'inspect'], positional: [{ field: 'runId', required: true }] } }),
        makeActionManifest({ pluginId: 'builtin:workflow', id: 'abort', inputSchema: runIdSchema, cli: { command: ['workflows', 'abort'], positional: [{ field: 'runId', required: true }] } }),
      ],
    },
  })
  workflowName = `saved-${path.basename(dir)}`

  // inspect & abort
  assert.equal((await json<{ run: { status: string } }>(['workflows', 'inspect', 'run-1'])).run.status, 'completed')
  assert.deepEqual(lastHit()?.body, { input: { runId: 'run-1' } })
  await fail(['workflows', 'inspect'], 'missing_positional')
  assert.deepEqual(await requestBody(['workflows', 'abort', 'run-1']), { input: { runId: 'run-1' } })

  // runs
  assert.equal((await json<{ runs: Array<{ id: string }> }>(['workflows', 'runs'])).runs[0]?.id, 'wf_1')
  await json(['workflows', 'runs', '--current'], { extraEnv: { HELMX_CONVERSATION_ID: '7' } })
  assert.equal((lastHit()?.body as { conversationId?: number }).conversationId, 7)
  await fail(['workflows', 'runs', 'wf_1'], 'unexpected_positional')

  // run --wait, script file, name, --args, --resume-from-run-id
  assert.deepEqual((await json<{ run: unknown }>(['workflows', 'run', workflowName, '--wait', '--notify', 'never'])).run, doneRun())
  assert.deepEqual((lastHit()?.body as { input: unknown }).input, { name: workflowName, wait: true, notify: 'never' })
  assertMatches((await ok(['workflows', 'run', workflowName, '--wait'])).out, [/wf_w/, /42/])
  assert.equal((await json<{ run: { status: string } }>(['workflows', 'run', workflowName])).run.status, 'running')

  const scriptPath = path.join(dir, 'demo.workflow.js')
  await fsp.writeFile(scriptPath, 'export const meta = { name: "f" }\nreturn 1\n', 'utf8')
  await json(['workflows', 'run', scriptPath])
  let runInput = (lastHit()?.body as { input: Record<string, unknown> }).input
  assert.match(String(runInput.script), /name: "f"/)
  assert.equal(runInput.name, undefined)
  await fail(['workflows', 'run', './nope.js'], 'positional_file_not_found')

  await json(['workflows', 'run', workflowName, '--args', JSON.stringify({ x: 1 }), '--resume-from-run-id', 'wf_prev'])
  runInput = (lastHit()?.body as { input: Record<string, unknown> }).input
  assert.deepEqual(runInput, { name: workflowName, args: { x: 1 }, resumeFromRunId: 'wf_prev' })

  await json(['workflows', 'run', '--name', dir])
  assert.deepEqual((lastHit()?.body as { input: unknown }).input, { name: dir })

  failRun = true
  await fail(['workflows', 'run', workflowName, '--wait'], 'workflow_failed')

  // plugins doc
  assert.deepEqual(await json(['plugins', 'doc', 'builtin:statusboard', 'board']), { pluginId: 'builtin:statusboard', name: 'board', value: { count: 42 } })
  assertMatches((await ok(['plugins', 'doc', 'builtin:statusboard', 'board'])).out, [/count/, /42/])
  assert.equal((await ok(['plugins', 'doc', 'builtin:statusboard', 'notes'])).out, 'notes\nplain text document\n')
  await fail(['plugins', 'doc', 'builtin:statusboard', 'secret'], 'plugin_doc_not_found')
  await fail(['plugins', 'doc', 'builtin:statusboard'], 'missing_id')

  // extensions: defaultCwd suppression, --args-file, --result-only
  const extCli = await openMockHubCli(t, {
    'POST /api/actions/builtin%3Aworkflow/run': (body) => {
      const input = (body as { input?: Record<string, unknown> }).input ?? {}
      return { body: { run: { id: 'wf_ext', status: 'completed', ...(input['name'] !== 'void-wf' ? { result: { summary: 'ok', args: input['args'] } } : {}) } } }
    },
  }, {
    hub: {
      defaultActions: [makeActionManifest({
        pluginId: 'builtin:workflow', id: 'run',
        inputSchema: {
          type: 'object',
          properties: { name: { type: 'string' }, script: { type: 'string' }, args: {}, notify: { type: 'string', enum: ['always', 'auto', 'never'] }, resumeFromRunId: { type: 'string' }, conversationId: { type: 'integer' }, nodeId: { type: 'string' }, cwd: { type: 'string' }, wait: { type: 'boolean' } },
          additionalProperties: false,
        },
        outputSchema: { type: 'object', properties: { run: { type: 'object' } }, required: ['run'], additionalProperties: false },
        cli: {
          command: ['workflows', 'run'], positional: [{ field: 'name', readFileInto: 'script' }], timeoutMs: 0,
          defaultCwd: { field: 'cwd', nodeIdField: 'nodeId', unlessFields: ['conversationId', 'resumeFromRunId'] },
          jsonFileFields: ['args'], resultExtract: { path: ['run', 'result'], requiresFlag: 'wait' },
        },
      })],
    },
  })

  await extCli.json(['workflows', 'run', 'my-wf'], { cwd: dir })
  assert.deepEqual((extCli.lastHit()?.body as { input: unknown }).input, { name: 'my-wf', cwd: dir })
  for (const [argv, opts] of [
    [['workflows', 'run', 'my-wf', '--node-id', 'gpu-1'], { cwd: dir }],
    [['workflows', 'run', 'my-wf', '--conversation-id', '5'], { cwd: dir }],
    [['workflows', 'run', '--resume-from-run-id', 'wf_old'], { cwd: dir }],
    [['workflows', 'run', 'my-wf', '--current'], { cwd: dir, extraEnv: { HELMX_CONVERSATION_ID: '3' } }],
  ] as const) {
    await extCli.json(argv, opts)
    assert.equal((extCli.lastHit()?.body as { input?: Record<string, unknown> }).input?.['cwd'], undefined)
  }

  const argsFile = path.join(dir, 'args.json')
  await fsp.writeFile(argsFile, JSON.stringify({ env: 'staging', n: 2 }))
  await extCli.json(['workflows', 'run', 'my-wf', '--args-file', argsFile], { cwd: dir })
  assert.deepEqual((extCli.lastHit()?.body as { input: Record<string, unknown> }).input['args'], { env: 'staging', n: 2 })

  assert.deepEqual(
    await extCli.json(['workflows', 'run', 'my-wf', '--args-file', '-', '--wait', '--result-only'], { cwd: dir, stdin: { isTTY: false, readAll: async () => '{"from":"pipe"}' } }),
    { summary: 'ok', args: { from: 'pipe' } },
  )
  await extCli.fail(['workflows', 'run', 'my-wf', '--args-file', '-'], 'missing_stdin', { cwd: dir, stdin: { isTTY: true, readAll: async () => '' } })
  await extCli.fail(['workflows', 'run', 'my-wf', '--args', '{}', '--args-file', argsFile], 'conflicting_flags', { cwd: dir })
  await extCli.fail(['workflows', 'run', 'my-wf', '--result-only'], 'missing_required_flag', { cwd: dir })
  assert.equal((await extCli.ok(['workflows', 'run', 'void-wf', '--wait', '--result-only', '--json'], { cwd: dir })).out.trim(), 'null')
})
