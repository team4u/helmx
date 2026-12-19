/**
 * Plugin governance & omnibox CLI tests: `plugins disable --force` (409 plugin_in_use),
 * `plugins config --unset` (prototype keys & conflicts), `plugins list/manifest/config-catalog`
 * (LocalizedText & humanChannel), and `omnibox search/suggest` context flags & validation.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { assertMatches, makePluginSummary, openMockHubCli } from './helpers/cli-harness.js'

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

test('plugins disable (--force & 409 plugin_in_use) and plugins config (--unset, conflicts, prototype keys)', async (t) => {
  let rejectInUse = false
  let lastForce: unknown
  const rawPutBodies: string[] = []
  const usages = [
    { kind: 'cron_job', id: 'rule-1', label: 'Daily check (cron 0 9 * * *)' },
    { kind: 'profile_runtime', id: 'watchdog', label: 'Profile watchdog runtime depends on this plugin' },
  ]
  const { hub, json, fail, run, lastHit } = await openMockHubCli(t, {
    'POST /api/plugins/builtin%3Atriggers/disable': (body) => {
      lastForce = (body as { force?: boolean } | undefined)?.force
      return rejectInUse ? inUseResponse(usages) : { body: [makePluginSummary({ id: 'builtin:triggers', name: 'Triggers', enabled: false })] }
    },
    'PUT /api/plugins/builtin%3Aherdr/config': (body) => { rawPutBodies.push(JSON.stringify(body)); return { body: { ok: true } } },
  })

  // disable without & with --force
  assert.equal((await json<Array<{ id: string }>>(['plugins', 'disable', 'builtin:triggers']))[0]?.id, 'builtin:triggers')
  assert.equal(lastHit()?.method, 'POST')
  assert.equal(lastForce, undefined)

  await json(['plugins', 'disable', 'builtin:triggers', '--force'])
  assert.deepEqual(lastHit()?.body, { force: true })
  assert.equal(lastForce, true)

  // 409 plugin_in_use in human & --json modes
  rejectInUse = true
  const inUseHuman = await run(['plugins', 'disable', 'builtin:triggers'])
  assert.equal(inUseHuman.code, 1)
  assert.equal(lastForce, undefined)
  assertMatches(inUseHuman.err, ['plugin has associated', '[cron_job] rule-1', '[profile_runtime] watchdog', '--force'])
  const { err: inUseErr } = await fail<{ usages: unknown[] }>(['plugins', 'disable', 'builtin:triggers'], 'plugin_in_use')
  assert.equal(inUseErr.details?.usages.length, 2)

  // config --unset, combined with --set, conflict, invalid key
  await json(['plugins', 'config', 'builtin:herdr', '--unset', 'socketPath'])
  assert.deepEqual(lastHit()?.body, { values: { socketPath: null } })
  await json(['plugins', 'config', 'builtin:herdr', '--set', 'retries=5', '--unset', 'socketPath', '--unset', 'verbose'])
  assert.deepEqual(lastHit()?.body, { values: { retries: 5, socketPath: null, verbose: null } })

  const hitsBeforeConflict = hub.hits.length
  await fail(['plugins', 'config', 'builtin:herdr', '--set', 'verbose=true', '--unset', 'verbose'], 'conflicting_flags', { match: /verbose/ })
  await fail(['plugins', 'config', 'p1', '--unset', 'a=b'], 'invalid_flag_value')
  assert.equal(hub.hits.length, hitsBeforeConflict)

  // prototype-chain & __proto__ keys
  await json(['plugins', 'config', 'builtin:herdr', '--unset', 'constructor'])
  const ctorVals = (lastHit()?.body as { values: Record<string, unknown> }).values
  assert.equal(Object.hasOwn(ctorVals, 'constructor'), true)
  assert.equal(ctorVals['constructor'], null)
  await fail(['plugins', 'config', 'builtin:herdr', '--set', 'constructor=ok', '--unset', 'constructor'], 'conflicting_flags')

  await json(['plugins', 'config', 'builtin:herdr', '--set', '__proto__=safe', '--unset', 'toString'])
  const protoVals = (lastHit()?.body as { values: Record<string, unknown> }).values
  assert.equal(Object.hasOwn(protoVals, '__proto__'), true)
  assert.equal(Object.getOwnPropertyDescriptor(protoVals, '__proto__')?.value, 'safe')
  assert.equal(Object.getOwnPropertyDescriptor(protoVals, 'toString')?.value, null)
  assert.match(rawPutBodies.at(-1)!, /"__proto__":"safe"/)
})

test('plugins list, manifest, humanChannel, and config-catalog: LocalizedText human resolution vs raw --json', async (t) => {
  const summaries = [
    makePluginSummary({ id: 'builtin:mentions', name: 'Role Mentions', status: 'active' }),
    makePluginSummary({ id: 'external:broken', name: 'Broken Plugin', status: 'failed', error: { code: 'plugin_load_failed', message: 'missing default export', stage: 'load' } }),
    makePluginSummary({ id: 'demo:board', name: { en: 'Dashboard Plugin', 'zh-CN': '看板插件' }, description: { 'zh-CN': '仅中文描述' } }),
    makePluginSummary({ id: 'ext:wechat', name: { en: 'WeChat Bridge', 'zh-CN': '微信桥接' }, enabled: false, status: 'disabled', humanChannel: { label: { en: 'WeChat', 'zh-CN': '微信' }, icon: 'message-circle' } }),
  ]
  const baseManifest = { dependencies: [], hooks: [], actions: [], tools: [], ui: [], routes: [], docs: [], configFields: [], providers: [], services: [], clientModules: [] }
  const trigManifest = { ...baseManifest, id: 'builtin:triggers', name: { en: 'Triggers', 'zh-CN': '触发器' }, description: { 'zh-CN': '定时与回调' }, enabled: true, status: 'active', hooks: ['trigger'] }
  const wechatManifest = { ...baseManifest, id: 'ext:wechat', name: { en: 'WeChat Bridge', 'zh-CN': '微信桥接' }, enabled: false, status: 'disabled', humanChannel: { label: { en: 'WeChat', 'zh-CN': '微信' }, icon: 'message-circle', description: { en: 'Relay messages', 'zh-CN': '转发消息' } } }
  const catalog = [{
    pluginId: 'builtin:triggers', pluginName: { en: 'Triggers', 'zh-CN': '触发器' }, pluginIcon: 'clock', enabled: true,
    fields: [{ key: 'defaultTimezone', type: 'string', secret: false, required: false, default: 'UTC' }, { key: 'signingSecret', type: 'string', secret: true, required: false }],
  }]

  const { ok, json, run, lastHit } = await openMockHubCli(t, {
    'GET /api/plugins': () => ({ body: summaries }),
    'GET /api/plugins/builtin%3Atriggers/manifest': () => ({ body: trigManifest }),
    'GET /api/plugins/ext%3Awechat/manifest': () => ({ body: wechatManifest }),
    'GET /api/plugins/config-catalog': () => ({ body: catalog }),
  })

  assert.deepEqual(await json(['plugins', 'list']), summaries)
  const lh = (await ok(['plugins', 'list'])).out
  assertMatches(lh, ['failed', 'plugin_load_failed', 'Dashboard Plugin', '仅中文描述', 'channel', 'WeChat'])
  assert.ok(!lh.includes('"zh-CN"'))

  assert.deepEqual(await json(['plugins', 'manifest', 'builtin:triggers']), trigManifest)
  assert.equal(lastHit()?.path, '/api/plugins/builtin%3Atriggers/manifest')
  const mh1 = (await ok(['plugins', 'manifest', 'builtin:triggers'])).out
  assertMatches(mh1, ['Triggers', '定时与回调'])
  assert.ok(!mh1.includes('"zh-CN"'))
  assert.notEqual((await run(['plugins', 'manifest', '--json'])).code, 0)
  assert.notEqual((await run(['plugins', 'manifest', 'builtin:triggers', 'extra', '--json'])).code, 0)

  const mh2 = (await ok(['plugins', 'manifest', 'ext:wechat'])).out
  assertMatches(mh2, ['humanChannel', 'WeChat'])
  assert.ok(!mh2.includes('"zh-CN"'))

  assert.deepEqual(await json(['plugins', 'config-catalog']), catalog)
  assert.equal(lastHit()?.path, '/api/plugins/config-catalog')
  const ch = (await ok(['plugins', 'config-catalog'])).out
  assertMatches(ch, ['builtin:triggers', 'Triggers', 'defaultTimezone, signingSecret'])
  assert.ok(!ch.includes('"zh-CN"'))
})

test('omnibox search & suggest: context flags, degraded warnings, and client-side validation precedence', async (t) => {
  const nebulaResp = {
    query: 'nebula deploy',
    messages: [{ conversationId: 4, title: 'Nebula Ops', snippet: 'nebula deploy finished' }],
    pluginItems: [{ pluginId: 'builtin:workflow', itemId: 'nebula', id: 'builtin:workflow/nebula', kind: 'resource', title: { en: 'Nebula Workflow', 'zh-CN': '星云工作流' }, target: 'screen:builtin:workflow/library?wf=nebula', score: 90 }],
    messagesUnavailable: true, failedPlugins: ['ext:slow'],
  }
  const alphaResp = {
    query: 'alpha', messages: [],
    pluginItems: [{ pluginId: 'builtin:notes', itemId: 'note-1', id: 'builtin:notes/note-1', kind: 'resource', title: { en: 'Alpha Note', 'zh-CN': '阿尔法笔记' }, target: 'screen:builtin:notes/notes?note=1', contextMatch: 'primary', score: 95 }],
  }
  const suggestResp = {
    surface: { kind: 'screen', pluginId: 'builtin:notes', screenId: 'notes', profileId: 'assistant', entityId: 'note-1', conversationId: 12, params: { folder: 'work' } },
    items: [{ pluginId: 'builtin:notes', itemId: 'recent-1', id: 'builtin:notes/recent-1', kind: 'resource', title: { en: 'Recent Work Note', 'zh-CN': '最近工作笔记' }, target: 'screen:builtin:notes/notes?note=recent-1', contextMatch: 'primary', score: 90 }],
    failedPlugins: ['ext:flaky'],
  }
  const encParams = encodeURIComponent('{"folder":"work"}')
  const { hub, ok, json, fail, run } = await openMockHubCli(t, {
    'GET /api/omnibox/search?q=nebula+deploy&limit=6&locale=zh-CN&conversationId=9': () => ({ body: nebulaResp }),
    'GET /api/omnibox/search?q=nebula+deploy&conversationId=12': () => ({ body: nebulaResp }),
    [`GET /api/omnibox/search?q=alpha&limit=10&locale=en&conversationId=7&surface=screen&pluginId=builtin%3Anotes&screenId=notes&profileId=assistant&entityId=note-1&surfaceParams=${encParams}&contextOnly=true`]: () => ({ body: alphaResp }),
    [`GET /api/omnibox/suggest?limit=5&locale=zh-CN&conversationId=12&surface=screen&pluginId=builtin%3Anotes&screenId=notes&profileId=assistant&entityId=note-1&surfaceParams=${encParams}`]: () => ({ body: suggestResp }),
    'GET /api/omnibox/suggest?surface=models': () => ({ body: { surface: { kind: 'models' }, items: [] } }),
  }, { env: { HELMX_CONVERSATION_ID: '12' } })

  assert.deepEqual(await json(['omnibox', 'search', 'nebula', 'deploy', '--limit', '6', '--locale', 'zh-CN', '--conversation', '9']), nebulaResp)
  const rc = await ok(['omnibox', 'search', 'nebula', 'deploy', '--current'])
  assertMatches(rc.out, ['Nebula Workflow', 'builtin:workflow'])
  assertMatches(rc.err, ['unavailable', 'ext:slow'])
  const badMutex = await run(['omnibox', 'search', 'nebula', '--conversation', '9', '--current'])
  assert.notEqual(badMutex.code, 0)
  assert.ok(badMutex.err.includes('mutually exclusive'))

  const ctxFlags = ['--surface', 'screen', '--plugin', 'builtin:notes', '--screen', 'notes', '--profile', 'assistant', '--entity', 'note-1', '--surface-params', '{"folder":"work"}']
  assert.deepEqual(await json(['omnibox', 'search', 'alpha', ...ctxFlags, '--context-only', '--limit', '10', '--locale', 'en', '--conversation', '7']), alphaResp)
  assert.deepEqual(await json(['omnibox', 'suggest', ...ctxFlags, '--limit', '5', '--locale', 'zh-CN', '--current']), suggestResp)
  const sh = await ok(['omnibox', 'suggest', ...ctxFlags, '--limit', '5', '--locale', 'zh-CN', '--current'])
  assertMatches(sh.out, ['Recent Work Note', 'primary'])
  assert.ok(sh.err.includes('ext:flaky'))
  assert.deepEqual(await json(['omnibox', 'suggest', '--surface', 'models']), { surface: { kind: 'models' }, items: [] })

  const hitsBeforeBad = hub.hits.length
  const badCases: Array<[string[], string, Record<string, string | undefined>?]> = [
    [['omnibox', 'suggest'], 'missing_required_flag'],
    [['omnibox', 'suggest', '--surface', 'bogus'], 'invalid_flag_value'],
    [['omnibox', 'suggest', '--surface', 'screen', 'extra'], 'unexpected_positional'],
    [['omnibox', 'suggest', '--surface', 'screen', '--conversation', '1', '--current'], 'conflicting_flags'],
    [['omnibox', 'suggest', '--surface', 'screen', '--surface-params', '{bad-json'], 'invalid_flag_value'],
    [['omnibox', 'suggest', '--surface', 'screen', '--surface-params', '{"__proto__":"x"}'], 'invalid_flag_value'],
    [['omnibox', 'search', 'alpha', '--surface', 'nope'], 'invalid_flag_value'],
    [['omnibox', 'search', 'alpha', '--plugin', '\x01'], 'invalid_flag_value'],
    [['omnibox', 'search', 'alpha', '--surface-params', '[1,2]'], 'invalid_flag_value'],
    [['omnibox', 'search', 'alpha', '--limit', '0', '--current', '--conversation', '1'], 'invalid_flag_value'],
    [['omnibox', 'search', 'alpha', '--locale', 'bogus', '--current', '--conversation', '1'], 'invalid_flag_value'],
    [['omnibox', 'search', 'alpha', '--current', '--surface', 'bogus'], 'current_conversation_missing', { HELMX_CONVERSATION_ID: undefined }],
  ]
  for (const [argv, code, extraEnv] of badCases) await fail(argv, code, extraEnv ? { extraEnv } : undefined)
  const { err } = await fail(['omnibox', 'search', 'alpha', '--conversation', '0', '--surface-params', 'bad'], 'invalid_flag_value')
  assert.equal(err.message, '--conversation must be a positive integer conversation ID')
  const badParam = await fail(['omnibox', 'search', 'alpha', '--surface-params', '{"tab":1}'], 'invalid_flag_value')
  assert.equal(badParam.err.message, '--surface-params.tab must be a single-line string (max 128 chars)')
  assert.equal(hub.hits.length, hitsBeforeBad)
})
