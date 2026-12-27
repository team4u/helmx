/**
 * `builtin:triggers` CLI top-level command mapping tests (`cron` / `webhook`).
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import type { ActionManifest } from '@helmx/protocol'
import {
  assertMatches,
  makeActionManifest,
  openMockHubCli,
  type CleanupRegistrar,
  type MockRouteHandler,
} from './helpers/cli-harness.js'

const TRIGGER_ACTION_IDS = ['cron_list', 'cron_create', 'cron_delete', 'cron_trigger', 'webhook_list', 'webhook_create', 'webhook_delete'] as const

function triggersManifests(): ActionManifest[] {
  const targetProps = { mode: { type: 'string', enum: ['isolated', 'dedicated'] }, profileId: { type: 'string' }, keepLast: { type: 'integer' }, targetConversationId: { type: 'integer' } }
  const workflowProps = { workflowPresetId: { type: 'string' }, notify: { type: 'string', enum: ['inherit', 'always', 'auto', 'never'] } }
  const idSchema = { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }
  return [
    makeActionManifest({ pluginId: 'builtin:triggers', id: 'cron_list', description: 'List cron tasks', cli: { command: ['cron', 'list'] } }),
    makeActionManifest({
      pluginId: 'builtin:triggers', id: 'cron_create', description: 'Create cron task',
      inputSchema: { type: 'object', properties: { id: { type: 'string' }, schedule: { type: 'string' }, text: { type: 'string' }, description: { type: 'string' }, timezone: { type: 'string' }, enabled: { type: 'boolean' }, catchUp: { type: 'boolean' }, ...targetProps, ...workflowProps }, required: ['id', 'schedule'] },
      cli: { command: ['cron', 'create'] },
    }),
    makeActionManifest({ pluginId: 'builtin:triggers', id: 'cron_delete', inputSchema: idSchema, cli: { command: ['cron', 'delete'] } }),
    makeActionManifest({ pluginId: 'builtin:triggers', id: 'cron_trigger', inputSchema: idSchema, cli: { command: ['cron', 'trigger'] } }),
    makeActionManifest({ pluginId: 'builtin:triggers', id: 'webhook_list', cli: { command: ['webhook', 'list'] } }),
    makeActionManifest({
      pluginId: 'builtin:triggers', id: 'webhook_create',
      inputSchema: { type: 'object', properties: { id: { type: 'string' }, secret: { type: 'string' }, description: { type: 'string' }, ...targetProps, ...workflowProps, passPayload: { type: 'boolean' } }, required: ['id', 'secret'] },
      cli: { command: ['webhook', 'create'] },
    }),
    makeActionManifest({ pluginId: 'builtin:triggers', id: 'webhook_delete', inputSchema: idSchema, cli: { command: ['webhook', 'delete'] } }),
  ]
}

function openTriggersCli(t: CleanupRegistrar, respond?: (actionId: string, body: unknown) => { status?: number; body?: unknown }, env?: NodeJS.ProcessEnv) {
  const routes: Record<string, MockRouteHandler> = Object.fromEntries(
    TRIGGER_ACTION_IDS.map((id) => [`POST /api/actions/builtin%3Atriggers/${id}`, (body: unknown) => respond?.(id, body) ?? { body: { ok: true, action: id } }]),
  )
  return openMockHubCli(t, routes, { env, hub: { defaultActions: triggersManifests() } })
}

test('cron & webhook subcommand families: paths, coercion, --current, --input, validation, help, and server errors', async (t) => {
  let conflictMode = false
  const { ok, json, fail, lastHit } = await openTriggersCli(t, (actionId, body) => {
    if (conflictMode) return { status: 409, body: { error: { code: 'triggers_job_exists', message: 'job already exists' } } }
    if (actionId === 'cron_list') return { body: { jobs: [{ id: 'nightly', schedule: '0 3 * * *', text: 'aggregate', timezone: 'UTC', enabled: true, catchUp: false, nextRunAt: null }] } }
    if (actionId === 'cron_create') return { body: { job: (body as { input: object }).input } }
    if (actionId === 'cron_delete' || actionId === 'webhook_delete') return { body: { deleted: true } }
    if (actionId === 'cron_trigger') return { body: { triggered: true, runId: 'run-workflow-preview' } }
    if (actionId === 'webhook_create') return { body: { webhook: { id: (body as { input: { id: string } }).input.id, hasSecret: true } } }
    return { body: { webhooks: [{ id: 'ci', hasSecret: true }] } }
  }, { HELMX_CONVERSATION_ID: '5' })

  // cron family
  assert.equal((await json<{ jobs: Array<{ id: string }> }>(['cron', 'list'])).jobs[0]?.id, 'nightly')
  assert.equal(lastHit()?.path, '/api/actions/builtin%3Atriggers/cron_list')

  await ok(['cron', 'create', '--id', 'ci-watch', '--schedule', '*/5 * * * *', '--text', 'check CI status and summarize', '--description', '5-minute check', '--timezone', 'Asia/Shanghai', '--catch-up', '--mode', 'isolated', '--profile-id', 'ops', '--keep-last', '5'])
  assert.deepEqual(lastHit()?.body, {
    input: { id: 'ci-watch', schedule: '*/5 * * * *', text: 'check CI status and summarize', description: '5-minute check', timezone: 'Asia/Shanghai', catchUp: true, mode: 'isolated', profileId: 'ops', keepLast: 5 },
  })
  await json(['cron', 'create', '--id', 'run-check', '--schedule', '*/5 * * * *', '--workflow-preset-id', 'check', '--notify', 'inherit'])
  assert.deepEqual(lastHit()?.body, { input: { id: 'run-check', schedule: '*/5 * * * *', workflowPresetId: 'check', notify: 'inherit' } })
  assert.deepEqual(await json(['cron', 'trigger', '--id', 'run-check']), { triggered: true, runId: 'run-workflow-preview' })
  assert.deepEqual(await json(['cron', 'delete', '--id', 'ci-watch']), { deleted: true })

  // webhook family
  const whCreated = await ok(['webhook', 'create', '--id', 'ci', '--secret', 'WHSECRET_CLI_PROBE', '--description', 'CI callback', '--json'])
  assert.deepEqual(lastHit()?.body, { input: { id: 'ci', secret: 'WHSECRET_CLI_PROBE', description: 'CI callback' } })
  assert.doesNotMatch(whCreated.out, /WHSECRET_CLI_PROBE/)
  await json(['webhook', 'create', '--id', 'run-check', '--secret', 'WHSECRET_CLI_PROBE', '--workflow-preset-id', 'check', '--pass-payload', '--notify', 'never'])
  assert.deepEqual(lastHit()?.body, { input: { id: 'run-check', secret: 'WHSECRET_CLI_PROBE', workflowPresetId: 'check', passPayload: true, notify: 'never' } })
  assert.equal((await json<{ webhooks: Array<{ id: string }> }>(['webhook', 'list'])).webhooks[0]?.id, 'ci')
  assert.deepEqual(await json(['webhook', 'delete', '--id', 'ci']), { deleted: true })

  // --current & --input
  await json(['cron', 'list', '--current'])
  assert.deepEqual(lastHit()?.body, { input: {}, conversationId: 5 })
  await json(['cron', 'create', '--input', '{"id":"w","schedule":"0 * * * *","text":"full payload","catchUp":true}'])
  assert.deepEqual(lastHit()?.body, { input: { id: 'w', schedule: '0 * * * *', text: 'full payload', catchUp: true } })

  // validation & unknown subcommand
  for (const [argv, code] of [
    [['cron', 'create', '--id', 'x'], 'missing_required_flag'],
    [['cron', 'create', '--id', 'x', '--schedule', '* * * * *', '--text', 't', '--bogus'], 'unknown_flag'],
    [['cron', 'create', '--input', '{"id":"w"}', '--id', 'w'], 'conflicting_flags'],
    [['cron', 'trigger', 'stray', '--id', 'x'], 'unexpected_positional'],
    [['cron', 'bogus'], 'unknown_command'],
  ] as const) await fail(argv, code)

  // help & server 409 envelope
  assertMatches((await ok(['--help'])).out, ['cron list', 'cron create', 'cron delete', 'cron trigger', 'webhook list', 'webhook create', 'webhook delete'])
  assertMatches((await ok(['cron', 'create', '--help'])).out, [/--schedule/, /--catch-up/, /--target-conversation-id/])
  conflictMode = true
  await fail(['cron', 'create', '--id', 'd', '--schedule', '* * * * *', '--text', 't'], 'triggers_job_exists')
})
