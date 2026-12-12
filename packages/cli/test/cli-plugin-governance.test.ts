/**
 * Plugin governance CLI tests: `plugins disable --force` (409 plugin_in_use enrichment)
 * and `plugins config --unset` (null reset and same-key --set/--unset conflict rejection).
 * Uses real runCli + mock Hub HTTP contract (real fetch boundary).
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  makeCliEnv,
  makePluginSummary,
  parseCliError,
  runCliCaptured,
  startMockHub,
  useTempDir,
} from './helpers/cli-harness.js'

/** 409 plugin_in_use error envelope (with details.usages resource list). */
const inUseResponse = (usages: Array<{ kind: string; id: string; label: string }>) => ({
  status: 409,
  body: {
    error: {
      code: 'plugin_in_use',
      message: 'plugin has associated config or persistent resources that will become inactive once disabled',
      details: { pluginId: 'builtin:triggers', usages },
    },
  },
})

test('plugins disable: without --force sends no request body', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-gov-')
  const hub = await startMockHub(
    {
      'POST /api/plugins/builtin%3Atriggers/disable': () => ({
        body: [makePluginSummary({ id: 'builtin:triggers', name: 'Triggers', enabled: false })],
      }),
    },
    { autoRegisterCleanup: t },
  )
  const r = await runCliCaptured(['plugins', 'disable', 'builtin:triggers', '--json'], makeCliEnv(hub.url, dir))
  assert.equal(r.code, 0, r.err)
  // Key regression guard: omitting --force sends no body field (preserves bodyless call semantics)
  assert.equal(hub.hits[0]!.method, 'POST')
  assert.equal((hub.hits[0]!.body as { force?: boolean } | undefined)?.force, undefined)
  assert.equal(JSON.parse(r.out)[0]?.id, 'builtin:triggers')
})

test('plugins disable --force: sends { force: true } in request body', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-gov-')
  let sawForce: unknown
  const hub = await startMockHub(
    {
      'POST /api/plugins/builtin%3Atriggers/disable': (body) => {
        sawForce = (body as { force?: boolean } | undefined)?.force
        return {
          body: [makePluginSummary({ id: 'builtin:triggers', name: 'Triggers', enabled: false })],
        }
      },
    },
    { autoRegisterCleanup: t },
  )
  const r = await runCliCaptured(['plugins', 'disable', 'builtin:triggers', '--force', '--json'], makeCliEnv(hub.url, dir))
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(hub.hits[0]!.body, { force: true })
  assert.equal(sawForce, true)
})

test('plugins disable: 409 plugin_in_use prints usage list and --force hint in human mode; --json keeps raw envelope', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-gov-')
  const usages = [
    { kind: 'cron_job', id: 'rule-1', label: 'Daily check (cron 0 9 * * *)' },
    { kind: 'profile_runtime', id: 'watchdog', label: 'Profile watchdog runtime depends on this plugin' },
  ]
  let forceSeen = false
  const hub = await startMockHub(
    {
      'POST /api/plugins/builtin%3Atriggers/disable': (body) => {
        forceSeen = (body as { force?: boolean } | undefined)?.force === true
        return inUseResponse(usages)
      },
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)
  // Human mode: error message includes occupied resources and --force hint, exits non-zero
  const r = await runCliCaptured(['plugins', 'disable', 'builtin:triggers'], env)
  assert.equal(r.code, 1)
  assert.equal(forceSeen, false)
  assert.ok(r.err.includes('plugin has associated'), r.err)
  assert.ok(r.err.includes('[cron_job] rule-1'), r.err)
  assert.ok(r.err.includes('[profile_runtime] watchdog'), r.err)
  assert.ok(r.err.includes('--force'), r.err)

  // --json: error envelope preserves original code and details (machine-consumable)
  const rj = await runCliCaptured(['plugins', 'disable', 'builtin:triggers', '--json'], env)
  assert.equal(rj.code, 1)
  const err = parseCliError<{ usages: unknown[] }>(rj)
  assert.equal(err.code, 'plugin_in_use')
  assert.equal(err.details?.usages.length, 2)
})

test('plugins config --unset: PUT sends { values: { [key]: null } } and combines with --set', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-gov-')
  let lastBody: unknown
  const hub = await startMockHub(
    {
      'PUT /api/plugins/builtin%3Aherdr/config': (body) => {
        lastBody = body
        return { body: { ok: true } }
      },
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)
  const r = await runCliCaptured(['plugins', 'config', 'builtin:herdr', '--unset', 'socketPath', '--json'], env)
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(hub.hits[0]!.body, { values: { socketPath: null } })
  assert.deepEqual(lastBody, { values: { socketPath: null } })

  // Combine with --set: set takes effect, unset key becomes null
  const r2 = await runCliCaptured(
    [
      'plugins', 'config', 'builtin:herdr',
      '--set', 'retries=5',
      '--unset', 'socketPath',
      '--unset', 'verbose',
      '--json',
    ],
    env,
  )
  assert.equal(r2.code, 0, r2.err)
  assert.deepEqual(hub.hits[1]!.body, { values: { retries: 5, socketPath: null, verbose: null } })
})

test('plugins config: same key in --set and --unset rejects with conflicting_flags', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-gov-')
  const hub = await startMockHub(
    {
      'PUT /api/plugins/builtin%3Aherdr/config': () => ({ body: { ok: true } }),
    },
    { autoRegisterCleanup: t },
  )
  const r = await runCliCaptured(
    ['plugins', 'config', 'builtin:herdr', '--set', 'verbose=true', '--unset', 'verbose', '--json'],
    makeCliEnv(hub.url, dir),
  )
  assert.equal(r.code, 1)
  const err = parseCliError(r)
  assert.equal(err.code, 'conflicting_flags')
  assert.ok(err.message.includes('verbose'))
  // Must not send PUT request on conflict
  assert.equal(hub.hits.length, 0)
})

test('plugins config: prototype-chain & __proto__ keys can be set/unset safely without false conflicts', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-gov-')
  const rawBodies: string[] = []
  const hub = await startMockHub(
    {
      'PUT /api/plugins/builtin%3Aherdr/config': (body) => {
        rawBodies.push(JSON.stringify(body))
        return { body: { ok: true } }
      },
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  // --unset constructor alone must not collide with Object.prototype.constructor
  const unsetCtor = await runCliCaptured(
    ['plugins', 'config', 'builtin:herdr', '--unset', 'constructor', '--json'],
    env,
  )
  assert.equal(unsetCtor.code, 0, unsetCtor.err)
  assert.equal(Object.hasOwn((hub.hits[0]!.body as { values: Record<string, unknown> }).values, 'constructor'), true)
  assert.equal((hub.hits[0]!.body as { values: Record<string, unknown> }).values['constructor'], null)

  // Explicit --set constructor + --unset constructor still reports conflicting_flags
  const conflictCtor = await runCliCaptured(
    ['plugins', 'config', 'builtin:herdr', '--set', 'constructor=ok', '--unset', 'constructor', '--json'],
    env,
  )
  assert.equal(conflictCtor.code, 1)
  assert.equal(parseCliError(conflictCtor).code, 'conflicting_flags')

  // --set __proto__=safe & --unset toString serialize as own keys cleanly
  const protoSet = await runCliCaptured(
    ['plugins', 'config', 'builtin:herdr', '--set', '__proto__=safe', '--unset', 'toString', '--json'],
    env,
  )
  assert.equal(protoSet.code, 0, protoSet.err)
  const parsedValues = (hub.hits[1]!.body as { values: Record<string, unknown> }).values
  assert.equal(Object.hasOwn(parsedValues, '__proto__'), true)
  assert.equal(Object.getOwnPropertyDescriptor(parsedValues, '__proto__')?.value, 'safe')
  assert.equal(Object.getOwnPropertyDescriptor(parsedValues, 'toString')?.value, null)
  assert.match(rawBodies[1]!, /"__proto__":"safe"/)
})

test('plugins config --unset: rejects empty key or key containing = (invalid_flag_value)', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-gov-')
  const hub = await startMockHub({}, { autoRegisterCleanup: t })
  const bad = await runCliCaptured(['plugins', 'config', 'p1', '--unset', 'a=b', '--json'], makeCliEnv(hub.url, dir))
  assert.equal(bad.code, 1)
  assert.equal(parseCliError(bad).code, 'invalid_flag_value')
})

test('plugins list: passes through PluginSummary with status/error', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-gov-')
  const summary = [
    makePluginSummary({ id: 'builtin:mentions', name: 'Role Mentions', status: 'active' }),
    makePluginSummary({
      id: 'external:broken',
      name: 'Broken Plugin',
      status: 'failed',
      error: { code: 'plugin_load_failed', message: 'missing default export', stage: 'load' },
    }),
  ]
  const hub = await startMockHub({ 'GET /api/plugins': () => ({ body: summary }) }, { autoRegisterCleanup: t })
  const env = makeCliEnv(hub.url, dir)

  const r = await runCliCaptured(['plugins', 'list', '--json'], env)
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(JSON.parse(r.out), summary)
  // Human mode: table renders status and error info without failing
  const rh = await runCliCaptured(['plugins', 'list'], env)
  assert.equal(rh.code, 0, rh.err)
  assert.ok(rh.out.includes('failed'))
  assert.ok(rh.out.includes('plugin_load_failed'))
})

test('plugins list: human table resolves LocalizedText display copy; --json keeps raw maps', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-gov-')
  const summary = [
    makePluginSummary({
      id: 'demo:board',
      name: { en: 'Dashboard Plugin', 'zh-CN': '看板插件' },
      description: { 'zh-CN': '仅中文描述' },
    }),
  ]
  const hub = await startMockHub({ 'GET /api/plugins': () => ({ body: summary }) }, { autoRegisterCleanup: t })
  const env = makeCliEnv(hub.url, dir)

  // --json: contract passthrough keeps the raw localized shape untouched
  const rj = await runCliCaptured(['plugins', 'list', '--json'], env)
  assert.equal(rj.code, 0, rj.err)
  assert.deepEqual(JSON.parse(rj.out), summary)

  // human table: display copy resolves with the default locale ('en'); a map
  // without an 'en' entry falls back to the first declared locale entry
  const rh = await runCliCaptured(['plugins', 'list'], env)
  assert.equal(rh.code, 0, rh.err)
  assert.ok(rh.out.includes('Dashboard Plugin'), rh.out)
  assert.ok(rh.out.includes('仅中文描述'), rh.out)
  assert.ok(!rh.out.includes('"zh-CN"'), `raw localized map must not leak into human table:\n${rh.out}`)
})

test('plugins manifest: GET /api/plugins/:id/manifest with URI encoding, --json passthrough, and human display copy resolution', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-gov-')
  const projection = {
    id: 'builtin:triggers',
    name: { en: 'Triggers', 'zh-CN': '触发器' },
    description: { 'zh-CN': '定时与回调' },
    enabled: true,
    status: 'active',
    dependencies: [],
    hooks: ['trigger'],
    actions: [],
    tools: [],
    ui: [],
    routes: [],
    docs: [],
    configFields: [],
    providers: [],
    services: [],
    clientModules: [],
  }
  const hub = await startMockHub(
    {
      'GET /api/plugins/builtin%3Atriggers/manifest': () => ({ body: projection }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  const rj = await runCliCaptured(['plugins', 'manifest', 'builtin:triggers', '--json'], env)
  assert.equal(rj.code, 0, rj.err)
  assert.deepEqual(JSON.parse(rj.out), projection)
  assert.equal(hub.hits[0]!.path, '/api/plugins/builtin%3Atriggers/manifest')

  const rh = await runCliCaptured(['plugins', 'manifest', 'builtin:triggers'], env)
  assert.equal(rh.code, 0, rh.err)
  assert.ok(rh.out.includes('Triggers'), rh.out)
  assert.ok(rh.out.includes('定时与回调'), rh.out)
  assert.ok(!rh.out.includes('"zh-CN"'), `raw localized map must not leak into human output:\n${rh.out}`)

  const missing = await runCliCaptured(['plugins', 'manifest', '--json'], env)
  assert.notEqual(missing.code, 0)
  const extra = await runCliCaptured(['plugins', 'manifest', 'builtin:triggers', 'extra', '--json'], env)
  assert.notEqual(extra.code, 0)
})

test('plugins list and manifest surface humanChannel metadata with LocalizedText resolution', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-hc-')
  const summary = [
    makePluginSummary({
      id: 'ext:wechat',
      name: { en: 'WeChat Bridge', 'zh-CN': '微信桥接' },
      enabled: false,
      status: 'disabled',
      humanChannel: {
        label: { en: 'WeChat', 'zh-CN': '微信' },
        icon: 'message-circle',
      },
    }),
  ]
  const manifest = {
    id: 'ext:wechat',
    name: { en: 'WeChat Bridge', 'zh-CN': '微信桥接' },
    enabled: false,
    status: 'disabled',
    dependencies: [],
    humanChannel: {
      label: { en: 'WeChat', 'zh-CN': '微信' },
      icon: 'message-circle',
      description: { en: 'Relay messages', 'zh-CN': '转发消息' },
    },
    hooks: [],
    actions: [],
    tools: [],
    ui: [],
    routes: [],
    docs: [],
    configFields: [],
    providers: [],
    services: [],
    clientModules: [],
  }
  const hub = await startMockHub(
    {
      'GET /api/plugins': () => ({ body: summary }),
      'GET /api/plugins/ext%3Awechat/manifest': () => ({ body: manifest }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  const lj = await runCliCaptured(['plugins', 'list', '--json'], env)
  assert.equal(lj.code, 0, lj.err)
  assert.deepEqual(JSON.parse(lj.out), summary)

  const lh = await runCliCaptured(['plugins', 'list'], env)
  assert.equal(lh.code, 0, lh.err)
  assert.ok(lh.out.includes('channel'), lh.out)
  assert.ok(lh.out.includes('WeChat'), lh.out)

  const mh = await runCliCaptured(['plugins', 'manifest', 'ext:wechat'], env)
  assert.equal(mh.code, 0, mh.err)
  assert.ok(mh.out.includes('humanChannel'), mh.out)
  assert.ok(mh.out.includes('WeChat'), mh.out)
  assert.ok(!mh.out.includes('"zh-CN"'), `raw localized map must not leak into human output:\n${mh.out}`)
})

test('plugins config-catalog: GET /api/plugins/config-catalog with --json passthrough and human table formatting', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-gov-')
  const catalog = [
    {
      pluginId: 'builtin:triggers',
      pluginName: { en: 'Triggers', 'zh-CN': '触发器' },
      pluginIcon: 'clock',
      enabled: true,
      fields: [
        { key: 'defaultTimezone', type: 'string', secret: false, required: false, default: 'UTC' },
        { key: 'signingSecret', type: 'string', secret: true, required: false },
      ],
    },
  ]
  const hub = await startMockHub(
    {
      'GET /api/plugins/config-catalog': () => ({ body: catalog }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  const rj = await runCliCaptured(['plugins', 'config-catalog', '--json'], env)
  assert.equal(rj.code, 0, rj.err)
  assert.deepEqual(JSON.parse(rj.out), catalog)
  assert.equal(hub.hits[0]!.path, '/api/plugins/config-catalog')

  const rh = await runCliCaptured(['plugins', 'config-catalog'], env)
  assert.equal(rh.code, 0, rh.err)
  assert.ok(rh.out.includes('builtin:triggers'), rh.out)
  assert.ok(rh.out.includes('Triggers'), rh.out)
  assert.ok(rh.out.includes('defaultTimezone, signingSecret'), rh.out)
  assert.ok(!rh.out.includes('"zh-CN"'), `raw localized map must not leak into human output:\n${rh.out}`)
})

test('omnibox search: GET /api/omnibox/search supports --limit/--locale/--conversation/--current/--json and surfaces degraded warnings', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-gov-')
  const response = {
    query: 'nebula deploy',
    messages: [{ conversationId: 4, title: 'Nebula Ops', snippet: 'nebula deploy finished' }],
    pluginItems: [
      {
        pluginId: 'builtin:workflow',
        itemId: 'nebula',
        id: 'builtin:workflow/nebula',
        kind: 'resource',
        title: { en: 'Nebula Workflow', 'zh-CN': '星云工作流' },
        target: 'screen:builtin:workflow/library?wf=nebula',
        score: 90,
      },
    ],
    messagesUnavailable: true,
    failedPlugins: ['ext:slow'],
  }
  const hub = await startMockHub(
    {
      'GET /api/omnibox/search?q=nebula+deploy&limit=6&locale=zh-CN&conversationId=9': () => ({ body: response }),
      'GET /api/omnibox/search?q=nebula+deploy&conversationId=12': () => ({ body: response }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  const rj = await runCliCaptured(
    ['omnibox', 'search', 'nebula', 'deploy', '--limit', '6', '--locale', 'zh-CN', '--conversation', '9', '--json'],
    env,
  )
  assert.equal(rj.code, 0, rj.err)
  assert.deepEqual(JSON.parse(rj.out), response)

  const rc = await runCliCaptured(
    ['omnibox', 'search', 'nebula', 'deploy', '--current'],
    { ...env, HELMX_CONVERSATION_ID: '12' },
  )
  assert.equal(rc.code, 0, rc.err)
  assert.ok(rc.out.includes('Nebula Workflow'), rc.out)
  assert.ok(rc.out.includes('builtin:workflow'), rc.out)
  assert.ok(rc.err.includes('unavailable'), rc.err)
  assert.ok(rc.err.includes('ext:slow'), rc.err)

  // Mutually exclusive --conversation and --current rejected cleanly
  const bad = await runCliCaptured(
    ['omnibox', 'search', 'nebula', '--conversation', '9', '--current'],
    { ...env, HELMX_CONVERSATION_ID: '12' },
  )
  assert.notEqual(bad.code, 0)
  assert.ok(bad.err.includes('mutually exclusive'), bad.err)
})

test('omnibox search context flags & omnibox suggest: forwards surface context, validates client-side, and renders human/json output', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-omnibox-ctx-')
  const searchResponse = {
    query: 'alpha',
    messages: [],
    pluginItems: [
      {
        pluginId: 'builtin:notes',
        itemId: 'note-1',
        id: 'builtin:notes/note-1',
        kind: 'resource',
        title: { en: 'Alpha Note', 'zh-CN': '阿尔法笔记' },
        target: 'screen:builtin:notes/notes?note=1',
        contextMatch: 'primary',
        score: 95,
      },
    ],
  }
  const suggestResponse = {
    surface: {
      kind: 'screen',
      pluginId: 'builtin:notes',
      screenId: 'notes',
      profileId: 'assistant',
      entityId: 'note-1',
      conversationId: 12,
      params: { folder: 'work' },
    },
    items: [
      {
        pluginId: 'builtin:notes',
        itemId: 'recent-1',
        id: 'builtin:notes/recent-1',
        kind: 'resource',
        title: { en: 'Recent Work Note', 'zh-CN': '最近工作笔记' },
        target: 'screen:builtin:notes/notes?note=recent-1',
        contextMatch: 'primary',
        score: 90,
      },
    ],
    failedPlugins: ['ext:flaky'],
  }
  const encodedParams = encodeURIComponent('{"folder":"work"}')
  const hub = await startMockHub(
    {
      [`GET /api/omnibox/search?q=alpha&limit=10&locale=en&conversationId=7&surface=screen&pluginId=builtin%3Anotes&screenId=notes&profileId=assistant&entityId=note-1&surfaceParams=${encodedParams}&contextOnly=true`]: () => ({
        body: searchResponse,
      }),
      [`GET /api/omnibox/suggest?limit=5&locale=zh-CN&conversationId=12&surface=screen&pluginId=builtin%3Anotes&screenId=notes&profileId=assistant&entityId=note-1&surfaceParams=${encodedParams}`]: () => ({
        body: suggestResponse,
      }),
      'GET /api/omnibox/suggest?surface=models': () => ({
        body: { surface: { kind: 'models' }, items: [] },
      }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '12' })

  const searchCtx = await runCliCaptured(
    [
      'omnibox',
      'search',
      'alpha',
      '--surface',
      'screen',
      '--plugin',
      'builtin:notes',
      '--screen',
      'notes',
      '--profile',
      'assistant',
      '--entity',
      'note-1',
      '--surface-params',
      '{"folder":"work"}',
      '--context-only',
      '--limit',
      '10',
      '--locale',
      'en',
      '--conversation',
      '7',
      '--json',
    ],
    env,
  )
  assert.equal(searchCtx.code, 0, searchCtx.err)
  assert.deepEqual(JSON.parse(searchCtx.out), searchResponse)

  const suggestJson = await runCliCaptured(
    [
      'omnibox',
      'suggest',
      '--surface',
      'screen',
      '--plugin',
      'builtin:notes',
      '--screen',
      'notes',
      '--profile',
      'assistant',
      '--entity',
      'note-1',
      '--surface-params',
      '{"folder":"work"}',
      '--limit',
      '5',
      '--locale',
      'zh-CN',
      '--current',
      '--json',
    ],
    env,
  )
  assert.equal(suggestJson.code, 0, suggestJson.err)
  assert.deepEqual(JSON.parse(suggestJson.out), suggestResponse)

  const suggestHuman = await runCliCaptured(
    [
      'omnibox',
      'suggest',
      '--surface',
      'screen',
      '--plugin',
      'builtin:notes',
      '--screen',
      'notes',
      '--profile',
      'assistant',
      '--entity',
      'note-1',
      '--surface-params',
      '{"folder":"work"}',
      '--limit',
      '5',
      '--locale',
      'zh-CN',
      '--current',
    ],
    env,
  )
  assert.equal(suggestHuman.code, 0, suggestHuman.err)
  assert.ok(suggestHuman.out.includes('Recent Work Note'), suggestHuman.out)
  assert.ok(suggestHuman.out.includes('primary'), suggestHuman.out)
  assert.ok(suggestHuman.err.includes('ext:flaky'), suggestHuman.err)

  const minimalSuggest = await runCliCaptured(['omnibox', 'suggest', '--surface', 'models', '--json'], env)
  assert.equal(minimalSuggest.code, 0, minimalSuggest.err)
  assert.deepEqual(JSON.parse(minimalSuggest.out), { surface: { kind: 'models' }, items: [] })

  // Client-side validation rejects invalid inputs without contacting Hub (including multi-error precedence)
  const envNoCurrent = makeCliEnv(hub.url, dir)
  const hitsBeforeBad = hub.recorded.hits.length
  const badCases: Array<{ argv: string[]; expectedCode: string; envObj?: NodeJS.ProcessEnv }> = [
    { argv: ['omnibox', 'suggest'], expectedCode: 'missing_required_flag' },
    { argv: ['omnibox', 'suggest', '--surface', 'bogus'], expectedCode: 'invalid_flag_value' },
    { argv: ['omnibox', 'suggest', '--surface', 'screen', 'extra'], expectedCode: 'unexpected_positional' },
    { argv: ['omnibox', 'suggest', '--surface', 'screen', '--conversation', '1', '--current'], expectedCode: 'conflicting_flags' },
    { argv: ['omnibox', 'suggest', '--surface', 'screen', '--surface-params', '{bad-json'], expectedCode: 'invalid_flag_value' },
    { argv: ['omnibox', 'suggest', '--surface', 'screen', '--surface-params', '{"__proto__":"x"}'], expectedCode: 'invalid_flag_value' },
    { argv: ['omnibox', 'search', 'alpha', '--surface', 'nope'], expectedCode: 'invalid_flag_value' },
    { argv: ['omnibox', 'search', 'alpha', '--plugin', '\x01'], expectedCode: 'invalid_flag_value' },
    { argv: ['omnibox', 'search', 'alpha', '--surface-params', '[1,2]'], expectedCode: 'invalid_flag_value' },
    { argv: ['omnibox', 'search', 'alpha', '--limit', '0', '--current', '--conversation', '1'], expectedCode: 'invalid_flag_value' },
    { argv: ['omnibox', 'search', 'alpha', '--locale', 'bogus', '--current', '--conversation', '1'], expectedCode: 'invalid_flag_value' },
    { argv: ['omnibox', 'search', 'alpha', '--current', '--surface', 'bogus'], expectedCode: 'current_conversation_missing', envObj: envNoCurrent },
  ]
  for (const tc of badCases) {
    const res = await runCliCaptured([...tc.argv, '--json'], tc.envObj ?? env)
    assert.equal(res.code, 1, `expected failure for ${tc.argv.join(' ')}`)
    const errPayload = JSON.parse(res.err) as { error?: { code?: string } }
    assert.equal(errPayload.error?.code, tc.expectedCode, `wrong error code for ${tc.argv.join(' ')}`)
  }
  const convBeforeParams = await runCliCaptured(
    ['omnibox', 'search', 'alpha', '--conversation', '0', '--surface-params', 'bad', '--json'],
    env,
  )
  assert.equal(convBeforeParams.code, 1)
  const convBeforeParamsErr = JSON.parse(convBeforeParams.err) as { error?: { code?: string; message?: string } }
  assert.equal(convBeforeParamsErr.error?.code, 'invalid_flag_value')
  assert.equal(convBeforeParamsErr.error?.message, '--conversation must be a positive integer conversation ID')
  assert.equal(hub.recorded.hits.length, hitsBeforeBad)
})
