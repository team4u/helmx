/**
 * End-to-end integration tests for kernel-owned `core:*` actions (`packages/kernel/src/runtime/core-actions/`):
 * - Every domain (`core:conversations`, `core:profiles`, `core:models`, `core:nodes`, `core:plugins`, `core:asks`,
 *   `core:skills`) exercised through real `KernelRuntime.open`, `POST /api/actions/core%3A<domain>/<action>`, and
 *   `run_action` tool;
 * - Plugin isolation, full agent-human parity, self-mutation & self-approval guard (`409 self_mutation_forbidden`),
 *   honest `origin: 'agent'` forcing, optional `expectedStateSeq` CAS, secret masking, discovery, and FTS bounds.
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import {
  assertSchemaCompilable,
  CORE_CLI_COMMAND_PATHS,
  HelmxError,
  validateOrThrow,
  type ActionManifest,
  type ConversationSummary,
  type JsonSchema,
} from '@helmx/protocol'
import { createPluginManagement } from '@helmx/plugin-build'
import { handleApi } from '@helmx/hub-http'
import { actionCliCommand } from '../src/runtime/action-prompts.js'
import { getModelDefaults, updateModelDefaults } from '../src/runtime/model-config-helpers.js'
import { systemSectionsOf } from '../src/runtime/hook-projection.js'
import type { KernelRuntime } from '../src/runtime/index.js'
import { deferred, waitFor, type CleanupRegistrar } from './helpers.js'
import { apiCall, type ApiCallResult } from './helpers/http-api.js'
import { openTestRuntime } from './helpers/runtime-fixture.js'

const useCoreRuntime = (t: CleanupRegistrar) =>
  openTestRuntime(t, { pluginManagementProvider: createPluginManagement, prefix: 'helmx-core-actions-' })

async function postCoreAction(
  kernel: KernelRuntime,
  domain: string,
  actionId: string,
  input: unknown,
  conversationId?: number,
): Promise<ApiCallResult> {
  const owner = `core:${domain}`
  return apiCall(kernel, 'POST', `/api/actions/${encodeURIComponent(owner)}/${encodeURIComponent(actionId)}`, {
    input,
    ...(conversationId !== undefined ? { conversationId } : {}),
  })
}

async function postOk(
  kernel: KernelRuntime,
  domain: string,
  actionId: string,
  input: unknown,
  conversationId?: number,
): Promise<any> {
  const res = await postCoreAction(kernel, domain, actionId, input, conversationId)
  assert.equal(
    res.status,
    200,
    `core:${domain}.${actionId} expected 200, got ${res.status}: ${JSON.stringify(res.body)}`,
  )
  return res.body
}

async function postErr(
  kernel: KernelRuntime,
  domain: string,
  actionId: string,
  input: unknown,
  status: number,
  code?: string,
  conversationId?: number,
): Promise<ApiCallResult> {
  const res = await postCoreAction(kernel, domain, actionId, input, conversationId)
  assert.equal(res.status, status, `core:${domain}.${actionId} expected ${status}, got ${res.status}`)
  if (code !== undefined) assert.equal(res.code, code, `core:${domain}.${actionId} expected ${code}, got ${res.code}`)
  return res
}

async function apiOk(kernel: KernelRuntime, method: string, path: string, body?: unknown): Promise<any> {
  const res = await apiCall(kernel, method, path, body)
  assert.equal(res.status, 200, `${method} ${path} expected 200, got ${res.status}: ${JSON.stringify(res.body)}`)
  return res.body
}

async function apiErr(
  kernel: KernelRuntime,
  method: string,
  path: string,
  status: number,
  code: string,
  body?: unknown,
): Promise<ApiCallResult> {
  const res = await apiCall(kernel, method, path, body)
  assert.equal(res.status, status, `${method} ${path} expected ${status}, got ${res.status}`)
  assert.equal(res.code, code, `${method} ${path} expected ${code}, got ${res.code}`)
  return res
}

async function invokeRunActionTool(
  kernel: KernelRuntime,
  args: Record<string, unknown>,
  conversationId: number,
): Promise<{ text: string; isError?: boolean }> {
  const tool = kernel.registry
    .snapshot()
    .tools()
    .find((entry) => entry.tool.name === 'run_action')?.tool as unknown as
    | {
        execute(
          args: Record<string, unknown>,
          api: { conversationId: number },
          context: { abortSignal?: AbortSignal },
        ): Promise<{ output: Array<{ type: 'text'; text: string }>; isError?: boolean }>
      }
    | undefined
  assert.ok(tool, 'run_action tool must be registered on KernelRuntime.registry')
  const res = await tool.execute(args, { conversationId }, {})
  return { text: res.output[0]?.text ?? '', isError: res.isError }
}

async function assertSearchResolvesEntry(
  kernel: KernelRuntime,
  conversationId: number,
  q: string,
  expectedKind: string,
  checkEntry: (entry: Record<string, unknown>) => void,
): Promise<number> {
  const search = (await postOk(kernel, 'conversations', 'search', { q })) as {
    hits: Array<{ conversationId: number; entryId?: number }>
  }
  const hit = search.hits.find((h) => h.conversationId === conversationId)
  assert.ok(
    hit !== undefined && typeof hit.entryId === 'number' && Number.isSafeInteger(hit.entryId) && hit.entryId > 0,
  )
  const entry = (await postOk(kernel, 'conversations', 'entry', {
    conversationId: hit.conversationId,
    entryId: hit.entryId,
  })) as Record<string, unknown>
  assert.equal(entry['id'], String(hit.entryId))
  assert.equal(entry['kind'], expectedKind)
  checkEntry(entry)
  return hit.entryId
}

describe('Core actions (core:*) parity, discovery, and security invariants', () => {
  it('registers all 7 core domains, excludes core:* from /api/plugins, enforces discovery/CLI', async (t) => {
    const kernel = await useCoreRuntime(t)

    // GET /api/plugins & PluginHost.list() must NEVER include `core:*`.
    const pluginsBody = (await apiOk(kernel, 'GET', '/api/plugins')) as Array<{ id: string }>
    assert.ok(Array.isArray(pluginsBody))
    assert.equal(pluginsBody.some((p) => p.id.startsWith('core:')), false, 'GET /api/plugins must exclude core:*')
    assert.equal(kernel.plugins.list().some((p) => p.id.startsWith('core:')), false)
    assert.equal(kernel.plugins.listManifests().some((m) => m.id.startsWith('core:')), false)

    const coreManifests = kernel.plugins.listActions().filter((m) => m.pluginId.startsWith('core:'))
    const domains = [...new Set(coreManifests.map((m) => m.pluginId))].sort()
    assert.deepEqual(domains, [
      'core:asks',
      'core:conversations',
      'core:models',
      'core:nodes',
      'core:plugins',
      'core:preferences',
      'core:profiles',
      'core:skills',
      'core:templates',
    ])

    const idsOf = (pluginId: string) => coreManifests.filter((m) => m.pluginId === pluginId).map((m) => m.id)
    assert.deepEqual(idsOf('core:templates'), ['list', 'save', 'delete'])
    assert.deepEqual(idsOf('core:profiles'), ['list', 'get', 'create', 'update', 'delete'])
    assert.deepEqual(idsOf('core:models'), ['list', 'providers', 'refresh', 'test', 'default_get', 'default', 'filter'])

    const coreCliPathSet = new Set<string>(CORE_CLI_COMMAND_PATHS)
    for (const m of coreManifests) {
      assert.equal(m.exposeToPrompt, false, `${m.pluginId}.${m.id} must set exposeToPrompt: false`)
      assert.equal(m.cli?.hidden, undefined, `${m.pluginId}.${m.id} must not use legacy cli.hidden: true`)
      assert.ok(Array.isArray(m.cli?.command) && m.cli!.command!.length > 0, `${m.pluginId}.${m.id} needs cli.command`)
      const joined = m.cli!.command!.join(' ')
      assert.ok(
        coreCliPathSet.has(joined),
        `${m.pluginId}.${m.id} cli.command "${joined}" not in CORE_CLI_COMMAND_PATHS`,
      )
      assert.equal(actionCliCommand(m), `helmx ${joined}`)
    }

    const qualifiedIds = new Set(coreManifests.map((m) => `${m.pluginId}.${m.id}`))
    for (const forbidden of [
      'core:credentials.set',
      'core:credentials.delete',
      'core:providers.set',
      'core:nodes.issue',
      'core:env.exec',
    ]) {
      assert.equal(qualifiedIds.has(forbidden), false, `forbidden action ${forbidden} must not be registered`)
    }
    assert.equal(coreManifests.some((m) => m.pluginId === 'core:credentials' || m.pluginId === 'core:env'), false)

    // run_action({ discover: true, pluginId: 'core:' }) discovers all actionable core:* actions.
    const listed = await invokeRunActionTool(kernel, { discover: true, pluginId: 'core:' }, 1)
    assert.equal(listed.isError, undefined)
    const items = JSON.parse(listed.text) as Array<{ actionId: string; idempotent?: boolean; parameterSummary: string }>
    const listedIds = new Set(items.map((i) => i.actionId))
    for (const expected of [
      'core:conversations.search',
      'core:profiles.list',
      'core:models.default_get',
      'core:plugins.config_get',
      'core:nodes.endpoints',
      'core:nodes.dirs',
      'core:nodes.remove',
      'core:asks.answer',
      'core:skills.list',
      'core:skills.catalog',
      'core:skills.read',
      'core:skills.save',
      'core:skills.delete',
      'core:conversations.runtime_model',
      'core:conversations.bulk_delete',
    ]) {
      assert.ok(listedIds.has(expected), `expected ${expected} to be discoverable`)
    }
    for (const excluded of ['core:skills.kits_status', 'core:skills.kits_record', 'core:skills.kits_export']) {
      assert.equal(listedIds.has(excluded), false)
    }
    const defaultGetMeta = items.find((i) => i.actionId === 'core:models.default_get')!
    assert.equal(defaultGetMeta.idempotent, true)
    assert.equal(Object.hasOwn(defaultGetMeta, 'cli'), false)
    assert.equal(items.find((i) => i.actionId === 'core:nodes.endpoints')!.idempotent, true)
    assert.equal(items.find((i) => i.actionId === 'core:conversations.search')!.idempotent, true)

    const queried = await invokeRunActionTool(kernel, { discover: true, pluginId: 'core:', query: 'endpoints' }, 1)
    assert.equal(queried.isError, undefined)
    assert.deepEqual((JSON.parse(queried.text) as Array<{ actionId: string }>).map((i) => i.actionId), [
      'core:nodes.endpoints',
    ])

    // run_action describe returns full schema + cli metadata for core actions.
    const descOk = await invokeRunActionTool(kernel, { describe: true, actionId: 'core:conversations.search' }, 1)
    assert.equal(descOk.isError, undefined)
    const manifest = JSON.parse(descOk.text) as ActionManifest
    assert.equal(manifest.pluginId, 'core:conversations')
    assert.equal(manifest.id, 'search')
    assert.deepEqual(manifest.cli?.command, ['search'])
    assert.ok((manifest.inputSchema.properties as Record<string, unknown>)['maxPerConversation'])
    const skillReadDesc = await invokeRunActionTool(kernel, { describe: true, actionId: 'core:skills.read' }, 1)
    assert.equal(skillReadDesc.isError, undefined)

    // Subagent (child) and helmx-owned sessions have full discovery parity across core:* actions.
    const child = await kernel.conversations.createConversation({
      title: 'child-subagent',
      parentConversationId: 1,
      ownedBy: 'helmx',
    })
    const childListed = await invokeRunActionTool(kernel, { discover: true, pluginId: 'core:' }, child.id)
    assert.equal(childListed.isError, undefined)
    const childIds = new Set((JSON.parse(childListed.text) as Array<{ actionId: string }>).map((i) => i.actionId))
    for (const expected of [
      'core:conversations.search',
      'core:nodes.remove',
      'core:plugins.enable',
      'core:asks.answer',
      'core:asks.cancel',
      'core:skills.list',
      'core:skills.read',
      'core:skills.save',
      'core:skills.delete',
    ]) {
      assert.ok(childIds.has(expected))
    }
    for (const excluded of ['core:skills.kits_status', 'core:skills.kits_record', 'core:skills.kits_export']) {
      assert.equal(childIds.has(excluded), false)
    }

    // Zero prompt bloat: outgoing LLM <available_actions> includes plugin actions while excluding core:*.
    await kernel.plugins.register({
      id: 'test:prompt-spy',
      definePlugin: (ctx) => {
        ctx.action({
          id: 'ping',
          description: 'Public probe action for prompt projection verification',
          inputSchema: { type: 'object', additionalProperties: false },
          outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
          handler: async () => ({ ok: true }),
        })
      },
    })
    const capturedSections: Array<{ id: string; text: string }> = []
    kernel.__faux.setResponses([
      (context) => {
        capturedSections.push(...systemSectionsOf(context.messages))
        return fauxAssistantMessage('ok')
      },
    ])
    await kernel.conversations.submitInput(1, 'check prompt')
    await kernel.conversations.waitForIdle(1)
    const promptActions = capturedSections.find((s) => s.id === 'prompt.actions')
    assert.ok(promptActions, 'expected prompt.actions section for exposeToPrompt:true plugin action')
    assert.ok(promptActions.text.includes('test:prompt-spy.ping'))
    assert.equal(promptActions.text.includes('core:'), false, 'core:* actions must never appear in <available_actions>')
  })

  it('core:conversations end-to-end lifecycle + FTS maxPerConversation (1..20) via HTTP and run_action', async (t) => {
    const kernel = await useCoreRuntime(t)

    const convA = (await postOk(kernel, 'conversations', 'create', {
      title: 'Searchable Alpha',
      tags: ['alpha'],
    })) as ConversationSummary
    assert.equal(convA.title, 'Searchable Alpha')

    const updated = await postOk(kernel, 'conversations', 'update', {
      conversationId: convA.id,
      title: 'Searchable Alpha Updated',
      pinned: true,
    })
    assert.equal(updated.title, 'Searchable Alpha Updated')
    assert.equal(updated.pinned, true)

    kernel.__faux.setResponses([
      fauxAssistantMessage('quantumreply one'),
      fauxAssistantMessage('quantumreply two'),
      fauxAssistantMessage('quantumreply three'),
    ])
    for (const idx of [1, 2, 3]) {
      const sent = await postOk(kernel, 'conversations', 'send', {
        conversationId: convA.id,
        text: `quantumtoken message ${idx}`,
        wait: true,
      })
      assert.match(sent.text, /quantumreply/)
    }

    // Search via GET /api/search?maxPerConversation=1 vs 3 and reject out-of-range values
    for (const max of [1, 3]) {
      const body = (await apiOk(kernel, 'GET', `/api/search?q=quantumtoken&maxPerConversation=${max}`)) as {
        hits: Array<{ conversationId: number }>
      }
      assert.equal(body.hits.filter((h) => h.conversationId === convA.id).length, max)
    }
    for (const badVal of ['0', '21', '-1', 'abc']) {
      await apiErr(kernel, 'GET', `/api/search?q=quantumtoken&maxPerConversation=${badVal}`, 400, 'validation_error')
    }
    for (const badQuery of [Array.from({ length: 33 }, (_, i) => `t${i}`).join(' '), 'a'.repeat(1001)]) {
      await apiErr(kernel, 'GET', `/api/search?q=${encodeURIComponent(badQuery)}`, 400, 'validation_error')
      await postErr(kernel, 'conversations', 'search', { q: badQuery }, 400, 'validation_error')
    }

    // Same search via run_action (core:conversations.search) with pagination & metadata enrichment
    const searchToolRes = await invokeRunActionTool(
      kernel,
      {
        actionId: 'core:conversations.search',
        input: { q: 'quantumtoken', conversationId: convA.id, maxPerConversation: 2, topLevelOnly: true },
      },
      1,
    )
    assert.equal(searchToolRes.isError, undefined)
    const toolSearchBody = JSON.parse(searchToolRes.text) as {
      hits: Array<{
        conversationId: number
        entryId?: number
        profileId?: string
        ownedBy?: string
        updatedAt?: number
      }>
      hasMore: boolean
    }
    assert.equal(toolSearchBody.hits.filter((h) => h.conversationId === convA.id).length, 2)
    assert.equal(toolSearchBody.hasMore, false)
    for (const hit of toolSearchBody.hits) {
      assert.ok(typeof hit.entryId === 'number' && Number.isSafeInteger(hit.entryId) && hit.entryId > 0)
      assert.equal(typeof hit.profileId, 'string')
      assert.equal(hit.ownedBy, 'human')
      assert.equal(typeof hit.updatedAt, 'number')
    }

    // Offset pagination + hasMore + invalid maxPerConversation
    const searchPage1 = await postOk(kernel, 'conversations', 'search', {
      q: 'quantumtoken',
      conversationId: convA.id,
      maxPerConversation: 3,
      limit: 1,
      offset: 0,
    })
    assert.equal(searchPage1.hits.length, 1)
    assert.equal(searchPage1.hasMore, true)

    const searchPage2 = await postOk(kernel, 'conversations', 'search', {
      q: 'quantumtoken',
      conversationId: convA.id,
      maxPerConversation: 3,
      limit: 2,
      offset: 1,
    })
    assert.equal(searchPage2.hits.length, 2)
    assert.equal(searchPage2.hasMore, false)
    assert.notEqual(searchPage2.hits[0].entryId, searchPage1.hits[0].entryId)
    await postErr(
      kernel,
      'conversations',
      'search',
      { q: 'quantumtoken', maxPerConversation: 21 },
      400,
      'validation_error',
    )

    // core:conversations.get pagination + core:conversations.entry + search->entry parity
    const page1 = await postOk(kernel, 'conversations', 'get', { conversationId: convA.id, limit: 2 })
    assert.equal(page1.entries.length, 2)
    assert.equal(typeof page1.nextCursor, 'string')
    const page2 = await postOk(kernel, 'conversations', 'get', {
      conversationId: convA.id,
      limit: 2,
      cursor: page1.nextCursor,
    })
    assert.ok(page2.entries.length >= 1)

    const firstEntryId = Number(page1.entries[0].id)
    const entryBody = await postOk(kernel, 'conversations', 'entry', {
      conversationId: convA.id,
      entryId: firstEntryId,
    })
    assert.equal(entryBody.id, String(firstEntryId))

    await assertSearchResolvesEntry(kernel, convA.id, 'quantumtoken message 2', 'helmx.input', (e) => {
      assert.equal((e['data'] as { text?: string } | undefined)?.text, 'quantumtoken message 2')
    })
    await assertSearchResolvesEntry(kernel, convA.id, 'quantumreply two', 'pi.assistant', (e) => {
      assert.match(JSON.stringify(e['model']), /quantumreply two/)
    })

    // core:conversations.list defaults, filters, pagination & mutually exclusive flags
    const childHelmx = await kernel.conversations.createConversation({
      title: 'Child Helmx',
      parentConversationId: convA.id,
      ownedBy: 'helmx',
    })
    const defaultIds = ((await postOk(kernel, 'conversations', 'list', {})) as ConversationSummary[]).map((c) => c.id)
    assert.ok(defaultIds.includes(convA.id))
    assert.equal(defaultIds.includes(childHelmx.id), false)
    assert.ok(
      ((await postOk(kernel, 'conversations', 'list', { all: true })) as ConversationSummary[]).some(
        (c) => c.id === childHelmx.id,
      ),
    )
    const convAChildren = (await postOk(kernel, 'conversations', 'list', {
      parentConversationId: convA.id,
    })) as ConversationSummary[]
    assert.deepEqual(
      convAChildren.map((c) => c.id),
      [childHelmx.id],
    )
    await postErr(
      kernel,
      'conversations',
      'list',
      { all: true, parentConversationId: convA.id },
      400,
      'validation_error',
    )
    assert.ok(
      ((await postOk(kernel, 'conversations', 'list', { topLevelOnly: false })) as ConversationSummary[]).some(
        (c) => c.id === childHelmx.id,
      ),
    )
    await postOk(kernel, 'conversations', 'list', { all: true, status: 'idle' })
    await postErr(kernel, 'conversations', 'list', { all: true, status: 'paused' }, 400, 'validation_error')

    assert.deepEqual(
      ((await postOk(kernel, 'conversations', 'list', { all: true, q: 'Child Helmx' })) as ConversationSummary[]).map(
        (c) => c.id,
      ),
      [childHelmx.id],
    )
    assert.ok(
      ((await postOk(kernel, 'conversations', 'list', { all: true, nodeId: 'local' })) as ConversationSummary[]).some(
        (c) => c.id === convA.id,
      ),
    )
    assert.ok(
      ((await postOk(kernel, 'conversations', 'list', { all: true, cwd: convA.cwd })) as ConversationSummary[]).some(
        (c) => c.id === convA.id,
      ),
    )
    const listPaged1 = (await postOk(kernel, 'conversations', 'list', {
      all: true,
      sort: 'updatedAt',
      limit: 1,
      offset: 0,
    })) as ConversationSummary[]
    const listPaged2 = (await postOk(kernel, 'conversations', 'list', {
      all: true,
      sort: 'updatedAt',
      limit: 1,
      offset: 1,
    })) as ConversationSummary[]
    assert.equal(listPaged1.length, 1)
    assert.equal(listPaged2.length, 1)
    assert.notEqual(listPaged1[0]!.id, listPaged2[0]!.id)

    // fork / reset / abort / compact / withdraw / delete
    const forked = await postOk(kernel, 'conversations', 'fork', { conversationId: convA.id, title: 'Forked Alpha' })
    const forkedId = forked.id as number
    assert.equal(forked.title, 'Forked Alpha')
    assert.equal(forked.parentConversationId, undefined)

    const resetRes = await postOk(kernel, 'conversations', 'reset', {
      conversationId: forkedId,
      handoff: 'fresh start',
    })
    assert.equal(resetRes.id, forkedId)
    assert.deepEqual(await postOk(kernel, 'conversations', 'abort', { conversationId: forkedId }), { ok: true })
    const compactRes = await postOk(kernel, 'conversations', 'compact', {
      conversationId: convA.id,
      instructions: 'keep key facts',
    })
    assert.equal(typeof compactRes.taskId, 'number')
    await postErr(
      kernel,
      'conversations',
      'withdraw',
      { conversationId: forkedId, submissionId: 999999 },
      404,
      'not_found',
    )
    assert.deepEqual(await postOk(kernel, 'conversations', 'delete', { conversationId: forkedId }), { ok: true })
  })

  it('core:conversations.search -> entry resolves queued inbox and rewind resend via integer entryId', async (t) => {
    const kernel = await useCoreRuntime(t)
    const conv = await kernel.conversations.createConversation({ title: 'Search Entry E2E' })
    kernel.__faux.setResponses([
      fauxAssistantMessage('initial reply needle_alpha'),
      fauxAssistantMessage('queued reply needle_beta'),
      fauxAssistantMessage('rewritten reply needle_gamma'),
    ])

    await kernel.conversations.submitInput(conv.id, 'initial user needle_one')
    await kernel.conversations.submitInput(conv.id, 'queued user needle_two', { whenBusy: 'followUp' })
    await kernel.conversations.waitForIdle(conv.id)

    const queuedUserEntryId = await assertSearchResolvesEntry(kernel, conv.id, 'needle_two', 'helmx.input', (e) => {
      assert.equal((e['data'] as { text?: string }).text, 'queued user needle_two')
    })
    await assertSearchResolvesEntry(kernel, conv.id, 'needle_beta', 'pi.assistant', (e) => {
      assert.match(JSON.stringify(e['model']), /needle_beta/)
    })

    // Rewind from queuedUserEntryId: old queued turn vanishes from search, rewritten turn is searchable & readable
    await kernel.conversations.submitInput(conv.id, 'rewritten user needle_three', {
      replaceFromEntryId: queuedUserEntryId,
    })
    await kernel.conversations.waitForIdle(conv.id)

    for (const stale of ['needle_two', 'needle_beta']) {
      const res = (await postOk(kernel, 'conversations', 'search', { q: stale })) as { hits: unknown[] }
      assert.equal(res.hits.length, 0, `rewound entry "${stale}" must be removed from FTS`)
    }
    const rewrittenEntryId = await assertSearchResolvesEntry(kernel, conv.id, 'needle_three', 'helmx.input', (e) => {
      assert.equal((e['data'] as { text?: string }).text, 'rewritten user needle_three')
    })
    assert.ok(rewrittenEntryId > queuedUserEntryId)
  })

  it('allows helmx sessions to mutate human targets with self-mutation guard & honest origin', async (t) => {
    const kernel = await useCoreRuntime(t)
    const humanTarget = await kernel.conversations.createConversation({ title: 'Human Owned Target', ownedBy: 'human' })
    const helmxCaller = await kernel.conversations.createConversation({
      title: 'Helmx Background Caller',
      ownedBy: 'helmx',
    })
    const helmxTarget = await kernel.conversations.createConversation({ title: 'Helmx Owned Target', ownedBy: 'helmx' })
    const helmxParentWithHumanChild = await kernel.conversations.createConversation({
      title: 'Helmx Parent',
      ownedBy: 'helmx',
    })
    await kernel.conversations.createConversation({
      title: 'Human Child',
      parentConversationId: helmxParentWithHumanChild.id,
      ownedBy: 'human',
    })

    // 1. Full agent-human parity: helmx-owned caller can read and mutate human-owned targets cleanly.
    await postOk(kernel, 'conversations', 'get', { conversationId: humanTarget.id }, helmxCaller.id)
    const updated = await postOk(
      kernel,
      'conversations',
      'update',
      { conversationId: humanTarget.id, title: 'Human Updated By Helmx' },
      helmxCaller.id,
    )
    assert.equal(updated.title, 'Human Updated By Helmx')

    kernel.__faux.setResponses([fauxAssistantMessage('human target reply')])
    await postOk(
      kernel,
      'conversations',
      'send',
      { conversationId: humanTarget.id, text: 'hello from helmx agent', origin: 'human', wait: true },
      helmxCaller.id,
    )
    const humanDetail = await kernel.conversations.getConversationDetail(humanTarget.id, { limit: 20 })
    const lastInput = humanDetail.entries.find((e) => e.kind === 'helmx.input')
    assert.equal((lastInput?.data as { origin?: string } | undefined)?.origin, 'agent')

    await postOk(kernel, 'conversations', 'abort', { conversationId: humanTarget.id }, helmxCaller.id)
    await postOk(
      kernel,
      'conversations',
      'reset',
      { conversationId: humanTarget.id, handoff: 'reset by helmx' },
      helmxCaller.id,
    )
    await postOk(kernel, 'conversations', 'compact', { conversationId: humanTarget.id }, helmxCaller.id)
    await postOk(kernel, 'conversations', 'delete', { conversationId: humanTarget.id }, helmxCaller.id)
    await postOk(kernel, 'conversations', 'delete', { conversationId: helmxParentWithHumanChild.id }, helmxCaller.id)

    const mutateHelmx = await postOk(
      kernel,
      'conversations',
      'update',
      { conversationId: helmxTarget.id, title: 'Helmx Updated' },
      helmxCaller.id,
    )
    assert.equal(mutateHelmx.title, 'Helmx Updated')

    // 2. Self-Mutation Guard: continue/abort/reset/delete targeting caller's own conversationId -> 409.
    for (const callerId of [1, helmxCaller.id]) {
      for (const actionId of ['continue', 'abort', 'reset', 'delete'] as const) {
        await postErr(
          kernel,
          'conversations',
          actionId,
          { conversationId: callerId },
          409,
          'self_mutation_forbidden',
          callerId,
        )
      }
    }

    // 3. Honest origin: core:conversations.send inside conversation context forces origin: 'agent'.
    const observedOrigins: string[] = []
    await kernel.plugins.register({
      id: 'test:origin-spy',
      definePlugin: (ctx) => {
        ctx.hook.onInput((payload) => {
          observedOrigins.push(payload.input.origin)
        })
      },
    })
    kernel.__faux.setResponses([
      fauxAssistantMessage('ack 1'),
      fauxAssistantMessage('ack 2'),
      fauxAssistantMessage('ack 3'),
    ])
    await postOk(
      kernel,
      'conversations',
      'send',
      { conversationId: helmxTarget.id, text: 'from session', origin: 'human', wait: true },
      1,
    )
    const spoofTrigger = await invokeRunActionTool(
      kernel,
      {
        actionId: 'core:conversations.send',
        input: { conversationId: helmxTarget.id, text: 'from run_action', origin: 'trigger', wait: true },
      },
      helmxCaller.id,
    )
    assert.equal(spoofTrigger.isError, undefined)
    await postOk(kernel, 'conversations', 'send', {
      conversationId: helmxTarget.id,
      text: 'from direct http',
      origin: 'trigger',
      wait: true,
    })
    assert.deepEqual(observedOrigins, ['agent', 'agent', 'trigger'])
  })

  it('core:profiles, models, nodes, plugins, asks, and skills end-to-end + secret/scope enforcement', async (t) => {
    const kernel = await useCoreRuntime(t)
    const dir = kernel.dataDir

    // ---- core:profiles ----
    const createdProfile = await postOk(kernel, 'profiles', 'create', {
      id: 'reviewer',
      name: 'Reviewer',
      cwd: dir,
      restrictToCwd: true,
      system: 'You review code carefully.',
    })
    assert.equal(createdProfile.id, 'reviewer')
    assert.equal(createdProfile.restrictToCwd, true)
    assert.equal(createdProfile.system, 'You review code carefully.')

    await postErr(
      kernel,
      'profiles',
      'create',
      { id: 'spoofed', managedByPlugin: 'builtin:mentions' },
      403,
      'profile_managed_by_plugin',
    )

    const updatedProfile = await postOk(kernel, 'profiles', 'update', { id: 'reviewer', name: 'Senior Reviewer' })
    assert.equal(updatedProfile.name, 'Senior Reviewer')
    assert.equal(updatedProfile.cwd, dir)
    assert.equal(updatedProfile.restrictToCwd, true)
    assert.equal(updatedProfile.system, 'You review code carefully.')

    await kernel.profiles.save({ id: 'managed-role', name: 'Managed', managedByPlugin: 'builtin:demo' })
    const keepManaged = await postOk(kernel, 'profiles', 'update', { id: 'managed-role', name: 'Managed Renamed' })
    assert.equal(keepManaged.managedByPlugin, 'builtin:demo')
    await postErr(
      kernel,
      'profiles',
      'update',
      { id: 'managed-role', managedByPlugin: 'other:plugin' },
      403,
      'profile_managed_by_plugin',
    )
    await postErr(kernel, 'profiles', 'delete', { id: 'managed-role' }, 403, 'profile_managed_by_plugin')

    const profileList = (await postOk(kernel, 'profiles', 'list', {})) as Array<{ id: string }>
    assert.ok(profileList.some((p) => p.id === 'reviewer'))
    assert.equal((await postOk(kernel, 'profiles', 'get', { id: 'reviewer' })).name, 'Senior Reviewer')
    assert.deepEqual(await postOk(kernel, 'profiles', 'delete', { id: 'reviewer' }), { ok: true })

    // ---- core:models ----
    const secretApiKey = 'sk-super-secret-provider-key-9999'
    await kernel.credentials.set('openai', secretApiKey)
    kernel.stash.addRedaction(secretApiKey)

    assert.ok(Array.isArray((await postOk(kernel, 'models', 'list', {})).models))
    const filteredModels = await postOk(kernel, 'models', 'list', { q: 'faux' })
    assert.ok((filteredModels.models as Array<{ provider: string }>).length >= 1)
    assert.ok(
      (filteredModels.models as Array<{ provider: string; modelId: string }>).every((m) =>
        `${m.provider}/${m.modelId}`.toLowerCase().includes('faux'),
      ),
    )
    const noModels = await postOk(kernel, 'models', 'list', { q: 'nonexistent-model-xyz' })
    assert.deepEqual(noModels.models, [])
    assert.deepEqual(noModels.thinkingLevels, {})

    const providersBody = await postOk(kernel, 'models', 'providers', {})
    assert.ok(Array.isArray(providersBody))
    assert.equal(JSON.stringify(providersBody).includes(secretApiKey), false)

    const setDefault = await postOk(kernel, 'models', 'default', { model: 'faux/faux-1', thinkingLevel: 'low' })
    assert.equal(setDefault.ok, true)
    assert.equal(setDefault.defaultModel, 'faux/faux-1')
    assert.equal(setDefault.defaultThinkingLevel, 'low')
    assert.equal((await postOk(kernel, 'models', 'filter', { provider: 'faux', disabledModels: ['faux-2'] })).ok, true)
    await postOk(kernel, 'models', 'filter', { provider: 'faux', disabledModels: [] })
    await postErr(kernel, 'models', 'refresh', { force: true }, 400, 'runtime_provider_unsupported')

    // ---- core:nodes + host-governance scope ----
    const subagentConv = await kernel.conversations.createConversation({
      title: 'subagent',
      parentConversationId: 1,
      ownedBy: 'human',
    })
    const helmxConv = await kernel.conversations.createConversation({ title: 'bg-helmx', ownedBy: 'helmx' })

    assert.ok(((await postOk(kernel, 'nodes', 'list', {})) as Array<{ id: string }>).some((n) => n.id === 'local'))
    assert.deepEqual(await postOk(kernel, 'nodes', 'forwards', {}), [])
    await postErr(
      kernel,
      'nodes',
      'forward_inspect',
      { id: 'fwd-11111111-2222-3333-4444-555555555555' },
      404,
    )
    await postErr(kernel, 'nodes', 'upgrade_check', {}, 400, 'cannot_upgrade_local', 1)

    for (const callerConvId of [subagentConv.id, helmxConv.id]) {
      for (const [actionId, payload] of [
        ['remove', { id: 'node-1' }],
        ['upgrade', { id: 'node-1' }],
        ['forward_stop', { id: 'fwd-11111111-2222-3333-4444-555555555555' }],
      ] as const) {
        const res = await postCoreAction(kernel, 'nodes', actionId, payload, callerConvId)
        assert.notEqual(res.status, 403, `core:nodes.${actionId} must not be scope-blocked`)
        assert.notEqual(res.code, 'conversation_scope_violation')
      }
    }

    // ---- core:plugins + secret masking + host-governance scope ----
    const secretCfgValue = 'plugin-secret-token-xyz-789'
    await kernel.plugins.register({
      id: 'test:secret-cfg',
      name: 'Secret Config Test',
      definePlugin: (ctx) => {
        ctx.configSchema({
          apiToken: { type: 'string', secret: true },
          mode: { type: 'string', default: 'standard' },
        })
        ctx.doc('status', { ready: true }, { public: true })
      },
    })
    await kernel.plugins.setConfig('test:secret-cfg', { apiToken: secretCfgValue, mode: 'fast' })

    const cfgGet = await postOk(kernel, 'plugins', 'config_get', { id: 'test:secret-cfg' }, 1)
    assert.equal(cfgGet.values.apiToken, '******', 'secret config field must be masked')
    assert.equal(cfgGet.values.mode, 'fast')
    assert.equal(JSON.stringify(cfgGet).includes(secretCfgValue), false)

    assert.deepEqual(
      (await postOk(kernel, 'plugins', 'doc', { pluginId: 'test:secret-cfg', name: 'status' }, 1)).value,
      { ready: true },
    )
    assert.equal((await postOk(kernel, 'plugins', 'manifest', { id: 'test:secret-cfg' }, 1)).id, 'test:secret-cfg')
    const allManifests = (await postOk(kernel, 'plugins', 'manifest', {}, 1)) as Array<{ id: string }>
    assert.ok(Array.isArray(allManifests) && !allManifests.some((m) => m.id.startsWith('core:')))
    const pluginList = (await postOk(kernel, 'plugins', 'list', {}, 1)) as Array<{ id: string }>
    assert.ok(pluginList.some((p) => p.id === 'test:secret-cfg') && !pluginList.some((p) => p.id.startsWith('core:')))
    await postErr(kernel, 'plugins', 'doctor', { target: './relative-dir' }, 400, 'validation_error', 1)

    for (const callerConvId of [subagentConv.id, helmxConv.id, 1]) {
      await postOk(
        kernel,
        'plugins',
        'config_set',
        { id: 'test:secret-cfg', values: { mode: `turbo-${callerConvId}` } },
        callerConvId,
      )
      assert.equal(kernel.plugins.getConfig('test:secret-cfg').mode, `turbo-${callerConvId}`)
    }
    await postOk(kernel, 'plugins', 'disable', { id: 'test:secret-cfg' }, helmxConv.id)
    assert.equal(kernel.plugins.get('test:secret-cfg')?.enabled, false)
    await postOk(kernel, 'plugins', 'enable', { id: 'test:secret-cfg' }, subagentConv.id)
    assert.equal(kernel.plugins.get('test:secret-cfg')?.enabled, true)
    assert.ok(Array.isArray((await postOk(kernel, 'plugins', 'rescan', {}, helmxConv.id)).registered))

    // ---- core:asks ----
    const askPromise1 = kernel.asks.createAsk({
      id: 'ask-answer-test',
      conversationId: 1,
      title: 'Approve action?',
      fields: [{ name: 'ok', label: 'Confirm', type: 'confirm', required: true }],
    })
    const askPromise2 = kernel.asks.createAsk({
      id: 'ask-cancel-test',
      conversationId: 1,
      title: 'Cancel me?',
      fields: [{ name: 'note', label: 'Note', type: 'text' }],
    })
    await waitFor(() => kernel.asks.listAsks('pending').length >= 2)

    assert.equal((await postOk(kernel, 'asks', 'list', { conversationId: 1, status: 'pending' }, 1)).length, 2)
    const pendingAsks = (await apiOk(kernel, 'GET', '/api/asks?conversationId=1&status=pending')) as Array<{
      id: string
    }>
    assert.deepEqual(
      pendingAsks.map((a) => a.id),
      ['ask-answer-test', 'ask-cancel-test'],
    )
    assert.deepEqual(await apiOk(kernel, 'GET', `/api/asks?conversationId=${subagentConv.id}&status=pending`), [])

    // Self-approval guard
    await postErr(
      kernel,
      'asks',
      'answer',
      { id: 'ask-answer-test', answers: { ok: 'yes' } },
      409,
      'self_mutation_forbidden',
      1,
    )
    const selfAnswerFromTool = await invokeRunActionTool(
      kernel,
      { actionId: 'core:asks.answer', input: { id: 'ask-answer-test', answers: { ok: 'yes' } } },
      1,
    )
    assert.equal(selfAnswerFromTool.isError, true)
    assert.match(selfAnswerFromTool.text, /cannot invoke core:asks\.answer on itself/i)

    // Cross-conversation approval honors expectedStateSeq CAS
    await postErr(
      kernel,
      'asks',
      'answer',
      { id: 'ask-answer-test', answers: { ok: 'true' }, expectedStateSeq: 999_999 },
      409,
      'ask_state_conflict',
      helmxConv.id,
    )
    await postOk(
      kernel,
      'asks',
      'answer',
      {
        id: 'ask-answer-test',
        answers: { ok: 'true' },
        expectedStateSeq: kernel.conversations.getConversation(1).stateChangeSeq,
      },
      helmxConv.id,
    )
    const ask1Result = await askPromise1
    assert.equal(ask1Result.status, 'answered')
    assert.equal(ask1Result.answers.ok, 'true')

    await postOk(kernel, 'asks', 'cancel', { id: 'ask-cancel-test' }, helmxConv.id)
    assert.equal((await askPromise2).status, 'cancelled')
    const answeredAsks = (await apiOk(kernel, 'GET', '/api/asks?conversationId=1&status=answered')) as Array<{
      id: string
    }>
    assert.deepEqual(answeredAsks.map((a) => a.id), ['ask-answer-test'])
    assert.deepEqual(
      ((await apiOk(kernel, 'GET', '/api/asks?status=cancelled')) as Array<{ id: string }>).map((a) => a.id),
      ['ask-cancel-test'],
    )

    // Own `__proto__` answer key: action rejects unknown field; HTTP route's object-assignment clone drops it.
    const protoAsk = kernel.asks.createAsk({
      id: 'ask-proto-key',
      conversationId: 1,
      title: 'Proto key?',
      fields: [{ name: 'ok', label: 'OK', type: 'confirm' }],
    })
    await waitFor(() => kernel.asks.listAsks('pending').some((a) => a.id === 'ask-proto-key'))
    const protoAnswers = JSON.parse('{"ok":"true","__proto__":"polluted"}') as Record<string, string>
    assert.ok(Object.hasOwn(protoAnswers, '__proto__'))
    await assert.rejects(
      () => kernel.plugins.invokeAction('core:asks', 'answer', { id: 'ask-proto-key', answers: protoAnswers }),
      (err: unknown) =>
        err instanceof HelmxError && err.code === 'validation_error' && /unknown answer field/.test(err.message),
    )
    const httpProto = await handleApi(
      new Request('http://hub/api/asks/ask-proto-key/answer', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ answers: protoAnswers }),
      }),
      kernel as never,
    )
    assert.equal(httpProto.status, 200)
    assert.deepEqual((await protoAsk).answers, { ok: 'true' })

    // ---- core:skills ----
    const skillDir = join(dir, 'skills', 'demo-skill')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\nname: demo-skill\ndescription: Demo skill\n---\n# Demo\nHello skill.',
    )

    for (const callerConvId of [1, helmxConv.id]) {
      const skills = (await postOk(kernel, 'skills', 'list', {}, callerConvId)) as Array<{ id: string }>
      assert.ok(skills.some((s) => s.id === 'demo-skill'))
      const cat = await postOk(kernel, 'skills', 'catalog', { nodeId: 'local' }, callerConvId)
      assert.ok((cat.skills as Array<{ id: string }>).some((s) => s.id === 'demo-skill'))
      assert.match((await postOk(kernel, 'skills', 'read', { id: 'demo-skill' }, callerConvId)).text, /Hello skill/)
    }
    const allSkills = (await postOk(kernel, 'skills', 'list', {})) as Array<{ id: string }>
    assert.ok(allSkills.some((s) => s.id === 'demo-skill'))
    assert.deepEqual(
      ((await postOk(kernel, 'skills', 'list', { q: 'demo skill' })) as Array<{ id: string }>).map((s) => s.id),
      ['demo-skill'],
    )
    const skillsCatalog = await postOk(kernel, 'skills', 'catalog', { nodeId: 'local' })
    assert.equal(skillsCatalog.nodeId, 'local')
    assert.ok((skillsCatalog.skills as Array<{ id: string }>).some((s) => s.id === 'demo-skill'))
    const catalogRes = await postOk(kernel, 'skills', 'catalog', { nodeId: 'local', q: 'demo-skill' })
    assert.deepEqual(
      (catalogRes.skills as Array<{ id: string }>).map((s) => s.id),
      ['demo-skill'],
    )
    await postErr(kernel, 'skills', 'catalog', { nodeId: '  ' }, 400, 'validation_error')
    assert.match((await postOk(kernel, 'skills', 'read', { id: 'demo-skill' })).text, /Hello skill/)
    assert.match((await postOk(kernel, 'skills', 'read', { id: 'demo-skill', nodeId: 'local' })).text, /Hello skill/)
    await postErr(kernel, 'skills', 'read', { id: 'demo-skill', cwd: '/x' }, 400, 'validation_error')
    await postErr(kernel, 'skills', 'read', { id: 'demo-skill', path: '../escape.txt' }, 400, 'path_traversal')
  })

  it('enforces optional expectedStateSeq CAS on send/abort and closes mid-await TOCTOU races', async (t) => {
    const kernel = await useCoreRuntime(t)
    const helmxCaller = await kernel.conversations.createConversation({
      title: 'Helmx Automated Caller',
      ownedBy: 'helmx',
    })
    const sendRaceTarget = await kernel.conversations.createConversation({
      title: 'Send Race Target',
      ownedBy: 'human',
    })
    const abortRaceTarget = await kernel.conversations.createConversation({
      title: 'Abort Race Target',
      ownedBy: 'human',
    })
    const casTarget = await kernel.conversations.createConversation({ title: 'CAS Watermark Target', ownedBy: 'human' })

    // 1. Deterministic TOCTOU race on core:conversations.send
    const hookEntered = deferred<void>()
    const hookGate = deferred<void>()
    await kernel.plugins.register({
      id: 'test:send-race-barrier',
      definePlugin: (ctx) => {
        ctx.hook.onInput(async (payload) => {
          if (payload.conversationId === sendRaceTarget.id) {
            hookEntered.resolve()
            await hookGate.promise
          }
        })
      },
    })

    const sendSeqBefore = kernel.conversations.getConversation(sendRaceTarget.id).stateChangeSeq
    const sendRacePromise = postErr(
      kernel,
      'conversations',
      'send',
      { conversationId: sendRaceTarget.id, text: 'race payload', expectedStateSeq: sendSeqBefore },
      409,
      'state_seq_conflict',
      helmxCaller.id,
    )
    await hookEntered.promise
    await kernel.conversations.updateConversation(sendRaceTarget.id, { title: 'Advanced Mid-Send' })
    hookGate.resolve()
    await sendRacePromise
    const sendDetail = await kernel.conversations.getConversationDetail(sendRaceTarget.id)
    assert.equal(sendDetail.entries.some((e) => JSON.stringify(e).includes('race payload')), false)

    // 2. Deterministic TOCTOU race on core:conversations.abort
    type ConversationFn = (id: never, ctx: unknown) => Promise<unknown>
    const harness = (kernel as unknown as { harness: { conversation: ConversationFn } }).harness
    const realConversation = harness.conversation.bind(harness) as ConversationFn
    const abortLookupEntered = deferred<void>()
    const abortLookupGate = deferred<void>()
    let interceptOnce = true
    harness.conversation = async (id, ctx) => {
      const conv = await realConversation(id, ctx)
      if (interceptOnce && (id as unknown as number) === abortRaceTarget.id) {
        interceptOnce = false
        abortLookupEntered.resolve()
        await abortLookupGate.promise
      }
      return conv
    }

    const abortSeqBefore = kernel.conversations.getConversation(abortRaceTarget.id).stateChangeSeq
    const abortRacePromise = postErr(
      kernel,
      'conversations',
      'abort',
      { conversationId: abortRaceTarget.id, expectedStateSeq: abortSeqBefore },
      409,
      'state_seq_conflict',
      helmxCaller.id,
    )
    await abortLookupEntered.promise
    await kernel.conversations.updateConversation(abortRaceTarget.id, { title: 'Advanced Mid-Abort' })
    abortLookupGate.resolve()
    harness.conversation = realConversation
    await abortRacePromise

    // 3. Stale expectedStateSeq rejects with 409; double-fault order matches transport; exact seq succeeds.
    const currentSeq = kernel.conversations.getConversation(casTarget.id).stateChangeSeq
    await postErr(
      kernel,
      'conversations',
      'send',
      { conversationId: casTarget.id, text: 'stale', expectedStateSeq: currentSeq + 99 },
      409,
      'state_seq_conflict',
      helmxCaller.id,
    )
    await postErr(
      kernel,
      'conversations',
      'abort',
      { conversationId: casTarget.id, expectedStateSeq: currentSeq + 99 },
      409,
      'state_seq_conflict',
      helmxCaller.id,
    )

    const doubleFault = {
      conversationId: casTarget.id,
      text: 'x',
      modelScope: 'nextTurn',
      expectedStateSeq: currentSeq + 99,
    }
    await postErr(kernel, 'conversations', 'send', doubleFault, 409, 'state_seq_conflict', helmxCaller.id)
    await apiErr(kernel, 'POST', `/api/conversations/${casTarget.id}/input`, 400, 'validation_error', {
      text: 'x',
      modelScope: 'nextTurn',
      expectedStateSeq: currentSeq + 99,
    })

    kernel.__faux.setResponses([fauxAssistantMessage('cas accepted')])
    const okSend = await postOk(
      kernel,
      'conversations',
      'send',
      { conversationId: casTarget.id, text: 'fresh cas', expectedStateSeq: currentSeq, wait: true },
      helmxCaller.id,
    )
    assert.match(okSend.text, /cas accepted/)

    const nextSeq = kernel.conversations.getConversation(casTarget.id).stateChangeSeq
    assert.ok(nextSeq > currentSeq)
    assert.deepEqual(
      await postOk(
        kernel,
        'conversations',
        'abort',
        { conversationId: casTarget.id, expectedStateSeq: nextSeq },
        helmxCaller.id,
      ),
      { ok: true },
    )
    await postErr(
      kernel,
      'conversations',
      'abort',
      { conversationId: casTarget.id, expectedStateSeq: currentSeq },
      409,
      'state_seq_conflict',
    )
  })

  it('honors create defaults, fork ownership inheritance, explicit ownedBy, and forkedFrom lineage', async (t) => {
    const kernel = await useCoreRuntime(t)
    const helmxCaller = await kernel.conversations.createConversation({ title: 'Helmx Caller', ownedBy: 'helmx' })
    const humanSource = await kernel.conversations.createConversation({ title: 'Human Source', ownedBy: 'human' })
    const helmxSource = await kernel.conversations.createConversation({ title: 'Helmx Source', ownedBy: 'helmx' })

    kernel.__faux.setResponses([fauxAssistantMessage('human history'), fauxAssistantMessage('helmx history')])
    await kernel.conversations.submitInput(humanSource.id, 'seed human')
    await kernel.conversations.waitForIdle(humanSource.id)
    await kernel.conversations.submitInput(helmxSource.id, 'seed helmx')
    await kernel.conversations.waitForIdle(helmxSource.id)

    // 1. Create defaults & explicit ownedBy across top-level and child conversations
    const createCases: Array<[Record<string, unknown>, number | undefined, 'human' | 'helmx']> = [
      [{ title: 'Auto Created Default' }, helmxCaller.id, 'human'],
      [{ title: 'Explicit Human', ownedBy: 'human' }, helmxCaller.id, 'human'],
      [{ title: 'Explicit Helmx', ownedBy: 'helmx' }, helmxCaller.id, 'helmx'],
      [{ title: 'Child Under Helmx', parentConversationId: helmxSource.id }, undefined, 'helmx'],
      [
        { title: 'Explicit Human Under Helmx', parentConversationId: helmxSource.id, ownedBy: 'human' },
        undefined,
        'human',
      ],
    ]
    for (const [input, callerId, expectedOwner] of createCases) {
      const created = await postOk(kernel, 'conversations', 'create', input, callerId)
      assert.equal(created.ownedBy, expectedOwner)
      assert.equal(kernel.ownership.getOwnership(created.id), expectedOwner)
    }

    // 2. Forking inherits source ownership, stays peer-level, preserves forkedFrom, and honors ownedBy override
    const forkCases: Array<[Record<string, unknown>, number | undefined, 'human' | 'helmx', number]> = [
      [{ conversationId: humanSource.id, title: 'Fork From Human' }, helmxCaller.id, 'human', humanSource.id],
      [{ conversationId: helmxSource.id, title: 'Fork From Helmx' }, helmxCaller.id, 'helmx', helmxSource.id],
      [
        { conversationId: helmxSource.id, title: 'Promoted Fork', ownedBy: 'human' },
        helmxCaller.id,
        'human',
        helmxSource.id,
      ],
      [
        { conversationId: humanSource.id, title: 'Explicit Helmx Fork', ownedBy: 'helmx' },
        undefined,
        'helmx',
        humanSource.id,
      ],
    ]
    for (const [input, callerId, expectedOwner, expectedFrom] of forkCases) {
      const forked = await postOk(kernel, 'conversations', 'fork', input, callerId)
      assert.equal(forked.ownedBy, expectedOwner)
      assert.equal(forked.parentConversationId, undefined)
      assert.equal(forked.forkedFrom?.conversationId, expectedFrom)
      assert.equal(kernel.ownership.getOwnership(forked.id), expectedOwner)
    }
  })

  it('closes mid-await expectedStateSeq CAS races across all core:conversations mutations', async (t) => {
    const kernel = await useCoreRuntime(t)
    const harness = (kernel as unknown as {
      harness: {
        conversation: (id: never, ctx: unknown) => Promise<unknown>
        submission: (id: never, ctx: unknown) => Promise<unknown>
      }
    }).harness
    const realConversation = harness.conversation.bind(harness)
    const realSubmission = harness.submission.bind(harness)
    let pendingRelease: (() => void) | undefined
    const pauseNextConversationLookup = (targetId: number) => {
      const gate = deferred<void>()
      const entered = deferred<void>()
      pendingRelease = gate.resolve
      let armed = true
      harness.conversation = (id: never, ctx: unknown) => {
        if (!armed || Number(id) !== targetId) return realConversation(id, ctx)
        armed = false
        entered.resolve()
        return gate.promise.then(() => realConversation(id, ctx))
      }
      return {
        entered: entered.promise,
        release: () => {
          harness.conversation = realConversation
          gate.resolve()
        },
      }
    }

    try {
      const helmxCaller = await kernel.conversations.createConversation({ title: 'Helmx Caller', ownedBy: 'helmx' })
      const targetConv = await kernel.conversations.createConversation({ title: 'CAS Check Target', ownedBy: 'human' })

      // 1. Stale expectedStateSeq rejects with 409 state_seq_conflict across all core:conversations mutations.
      const seqNow = kernel.conversations.getConversation(targetConv.id).stateChangeSeq
      for (const [actionId, payload] of [
        ['update', { conversationId: targetConv.id, title: 'stale', expectedStateSeq: seqNow + 50 }],
        ['runtime_model', { conversationId: targetConv.id, model: 'faux/faux-1', expectedStateSeq: seqNow + 50 }],
        ['send', { conversationId: targetConv.id, text: 'stale', expectedStateSeq: seqNow + 50 }],
        ['continue', { conversationId: targetConv.id, expectedStateSeq: seqNow + 50 }],
        ['abort', { conversationId: targetConv.id, expectedStateSeq: seqNow + 50 }],
        ['reset', { conversationId: targetConv.id, expectedStateSeq: seqNow + 50 }],
        ['compact', { conversationId: targetConv.id, expectedStateSeq: seqNow + 50 }],
        ['delete', { conversationId: targetConv.id, expectedStateSeq: seqNow + 50 }],
      ] as const) {
        await postErr(kernel, 'conversations', actionId, payload, 409, 'state_seq_conflict', helmxCaller.id)
      }

      // 2. Mid-await stateChangeSeq bump race tests across send/continue/update/abort/reset/compact/delete.
      const checkSeqSame = (convId: number, seqAfterBump: number) => {
        assert.equal(kernel.conversations.getConversation(convId).stateChangeSeq, seqAfterBump)
      }
      const raceOps: Array<{
        actionId: string
        buildPayload: (convId: number, seq: number) => Record<string, unknown>
        verifyUntouched: (convId: number, seqAfterBump: number) => Promise<void> | void
      }> = [
        {
          actionId: 'send',
          buildPayload: (convId, seq) => ({ conversationId: convId, text: 'race inject', expectedStateSeq: seq }),
          verifyUntouched: async (convId) => {
            const detail = await kernel.conversations.getConversationDetail(convId, { limit: 20 })
            assert.equal(detail.entries.filter((e) => e.kind === 'helmx.input').length, 0)
          },
        },
        {
          actionId: 'continue',
          buildPayload: (convId, seq) => ({ conversationId: convId, expectedStateSeq: seq }),
          verifyUntouched: checkSeqSame,
        },
        {
          actionId: 'update',
          buildPayload: (convId, seq) => ({ conversationId: convId, title: 'race overwrite', expectedStateSeq: seq }),
          verifyUntouched: (convId, seqAfterBump) => {
            assert.equal(kernel.conversations.getConversation(convId).title, '')
            checkSeqSame(convId, seqAfterBump)
          },
        },
        {
          actionId: 'abort',
          buildPayload: (convId, seq) => ({ conversationId: convId, expectedStateSeq: seq }),
          verifyUntouched: checkSeqSame,
        },
        {
          actionId: 'reset',
          buildPayload: (convId, seq) => ({ conversationId: convId, handoff: 'race wipe', expectedStateSeq: seq }),
          verifyUntouched: checkSeqSame,
        },
        {
          actionId: 'compact',
          buildPayload: (convId, seq) => ({ conversationId: convId, instructions: 'race compact', expectedStateSeq: seq }),
          verifyUntouched: checkSeqSame,
        },
        {
          actionId: 'delete',
          buildPayload: (convId, seq) => ({ conversationId: convId, expectedStateSeq: seq }),
          verifyUntouched: checkSeqSame,
        },
      ]

      for (const op of raceOps) {
        const target = await kernel.conversations.createConversation({ ownedBy: 'human' })
        const seqBefore = target.stateChangeSeq
        const barrier = pauseNextConversationLookup(target.id)
        const promise = postErr(
          kernel,
          'conversations',
          op.actionId,
          op.buildPayload(target.id, seqBefore),
          409,
          'state_seq_conflict',
          helmxCaller.id,
        )
        await barrier.entered
        const raceAskId = `race-bump-${op.actionId}-${target.id}`
        kernel.asks
          .createAsk({
            id: raceAskId,
            conversationId: target.id,
            title: 'Concurrent seq bump',
            fields: [{ name: 'ok', label: 'OK', type: 'confirm' }],
          })
          .catch(() => {})
        await waitFor(() => kernel.conversations.getConversation(target.id).stateChangeSeq > seqBefore)
        const seqAfterBump = kernel.conversations.getConversation(target.id).stateChangeSeq
        assert.ok(seqAfterBump > seqBefore)
        barrier.release()

        await promise
        await op.verifyUntouched(target.id, seqAfterBump)
        await kernel.asks.cancelAsk(raceAskId, 'cancelled')
      }

      // 3. Deterministic CAS race test for core:conversations.withdraw via harness.submission barrier.
      const turnGate = deferred<void>()
      const withdrawTarget = await kernel.conversations.createConversation({
        title: 'Withdraw Race Target',
        ownedBy: 'human',
      })
      kernel.__faux.setResponses([
        (async () => {
          await turnGate.promise
          return fauxAssistantMessage('first turn ok')
        }) as never,
        fauxAssistantMessage('queued survives'),
      ])
      await kernel.conversations.submitInput(withdrawTarget.id, 'hold')
      await waitFor(() => kernel.conversations.getConversation(withdrawTarget.id).status === 'working')
      const queued = await kernel.conversations.submitInput(withdrawTarget.id, 'queued item', { whenBusy: 'followUp' })
      const seqBeforeWithdraw = kernel.conversations.getConversation(withdrawTarget.id).stateChangeSeq
      const subGate = deferred<void>()
      const subEntered = deferred<void>()
      let subArmed = true
      harness.submission = (id: never, ctx: unknown) => {
        if (!subArmed) return realSubmission(id, ctx)
        subArmed = false
        subEntered.resolve()
        return subGate.promise.then(() => realSubmission(id, ctx))
      }
      try {
        const withdrawAttempt = postErr(
          kernel,
          'conversations',
          'withdraw',
          {
            conversationId: withdrawTarget.id,
            submissionId: Number(queued.submissionId),
            expectedStateSeq: seqBeforeWithdraw,
          },
          409,
          'state_seq_conflict',
          helmxCaller.id,
        )
        await subEntered.promise
        await kernel.conversations.updateConversation(withdrawTarget.id, { title: 'Withdraw Bumped' })
        harness.submission = realSubmission
        subGate.resolve()
        await withdrawAttempt
      } finally {
        harness.submission = realSubmission
        subGate.resolve()
        turnGate.resolve()
        await kernel.conversations.waitForIdle(withdrawTarget.id).catch(() => {})
      }
      assert.equal(await kernel.conversations.getLastAssistantText(withdrawTarget.id), 'queued survives')
    } finally {
      harness.conversation = realConversation
      harness.submission = realSubmission
      pendingRelease?.()
    }
  })

  it('core:conversations mutations without expectedStateSeq succeed with an explicit undefined guard', async (t) => {
    const kernel = await useCoreRuntime(t)
    const absentGuard = { assertBeforeCommit: undefined }
    const target = await kernel.conversations.createConversation({ title: 'absent guard', ownedBy: 'human' })
    const actions: Array<[string, Record<string, unknown>]> = [
      ['update', { conversationId: target.id, title: 'renamed without guard' }],
      ['runtime_model', { conversationId: target.id, model: 'faux/faux-1' }],
      ['reset', { conversationId: target.id }],
      ['abort', { conversationId: target.id }],
    ]
    for (const [actionId, payload] of actions) {
      await postOk(kernel, 'conversations', actionId, payload)
    }
    assert.equal(kernel.conversations.getConversation(target.id).title, 'renamed without guard')

    await kernel.conversations.updateConversation(target.id, { title: 'direct absent guard' }, absentGuard)
    assert.equal(kernel.conversations.getConversation(target.id).title, 'direct absent guard')
    await kernel.conversations.setConversationRuntimeModel(target.id, null, absentGuard)
    await kernel.conversations.abortConversation(target.id, absentGuard)
    await kernel.conversations.deleteConversation(target.id, absentGuard)
    assert.equal(kernel.conversations.listConversations().some((c) => c.id === target.id), false)
  })

  it('single-source domain parity between HTTP routes, core:* actions, and kernel services', async (t) => {
    const kernel = await useCoreRuntime(t)

    // 1. Profile CRUD single source: disabled-model 409 preflight, model alignment, and default lock 403.
    await kernel.models.setDisabledModels('faux', ['faux-2'])
    await apiErr(kernel, 'POST', '/api/profiles', 409, 'model_disabled', { id: 'blocked-http', model: 'faux/faux-2' })
    await postErr(kernel, 'profiles', 'create', { id: 'blocked-action', model: 'faux/faux-2' }, 409, 'model_disabled')

    await postOk(kernel, 'profiles', 'create', { id: 'align-role', name: 'Align Role', model: 'faux/faux-1' })
    const boundConv = await kernel.conversations.createConversation({ title: 'Bound', profileId: 'align-role' })
    assert.equal(boundConv.model, 'faux/faux-1')
    await postErr(kernel, 'profiles', 'update', { id: 'align-role', model: 'faux/faux-2' }, 409, 'model_disabled')
    await kernel.models.setDisabledModels('faux', [])
    await postOk(kernel, 'profiles', 'update', { id: 'align-role', model: 'faux/faux-2' })
    assert.equal(kernel.conversations.getConversation(boundConv.id).model, 'faux/faux-2')

    await kernel.conversations.updateConversation(1, { profileId: 'align-role' })
    await apiErr(kernel, 'DELETE', '/api/profiles/assistant', 403, 'profile_default_locked')
    await postErr(kernel, 'profiles', 'delete', { id: 'assistant' }, 403, 'profile_default_locked')

    // 2. Model defaults single source: cross-field validation & snapshot parity.
    for (const badBody of [
      { modelThinking: 'faux/faux-1' },
      { modelThinkingLevel: 'high' },
      { modelThinking: 'faux/faux-1', modelThinkingLevel: 'high', modelThinkingLevels: { 'faux/faux-1': 'low' } },
    ]) {
      await apiErr(kernel, 'PUT', '/api/models/default', 400, 'validation_error', badBody)
      await postErr(kernel, 'models', 'default', badBody, 400, 'validation_error')
      await assert.rejects(
        () => updateModelDefaults(kernel.models, badBody),
        (err: unknown) => err instanceof HelmxError && err.status === 400 && err.code === 'validation_error',
      )
    }
    await postOk(kernel, 'models', 'default', {
      model: 'faux/faux-1',
      modelThinking: 'faux/faux-1',
      modelThinkingLevel: 'medium',
    })
    const directDefaults = await getModelDefaults(kernel.models)
    assert.deepEqual(await apiOk(kernel, 'GET', '/api/models/default'), directDefaults)
    assert.deepEqual(await postOk(kernel, 'models', 'default_get', {}), directDefaults)
    assert.equal(directDefaults.defaultModel, 'faux/faux-1')
    assert.equal(directDefaults.modelThinkingLevels['faux/faux-1'], 'medium')

    // 3. Plugin config redaction & doctor target resolution single source parity.
    const leakedCred = 'sk-embedded-in-note-secret-98765'
    kernel.stash.addRedaction(leakedCred)
    await kernel.plugins.register({
      id: 'test:parity-cfg',
      name: 'Parity Config Plugin',
      definePlugin: (ctx) => {
        ctx.configSchema({
          token: { type: 'string', secret: true },
          emptySecret: { type: 'string', secret: true, default: '' },
          unsetSecret: { type: 'string', secret: true },
          note: { type: 'string', default: '' },
        })
      },
    })
    await kernel.plugins.setConfig('test:parity-cfg', { token: 'super-secret-token', note: `ref ${leakedCred}` })
    const httpCfg = await apiOk(kernel, 'GET', '/api/plugins/test%3Aparity-cfg/config')
    const actionCfg = await postOk(kernel, 'plugins', 'config_get', { id: 'test:parity-cfg' })
    assert.deepEqual(httpCfg, actionCfg)
    assert.equal(httpCfg.values.token, '******')
    assert.equal(httpCfg.values.emptySecret, '')
    assert.equal(httpCfg.values.unsetSecret, undefined)
    assert.equal(httpCfg.sources.unsetSecret, 'unset')
    assert.equal(JSON.stringify(httpCfg).includes(leakedCred), false)

    for (const badDoctor of [{}, { path: './relative-plugin' }, { path: '/abs/plugin', id: 'test:parity-cfg' }]) {
      await apiErr(kernel, 'POST', '/api/plugins/doctor', 400, 'validation_error', badDoctor)
      await postErr(kernel, 'plugins', 'doctor', badDoctor, 400, 'validation_error')
    }

    // 4. Conversation search validation single source
    for (const emptyQuery of ['', '   ', '\u0000']) {
      await apiErr(kernel, 'GET', `/api/search?q=${encodeURIComponent(emptyQuery)}`, 400, 'validation_error')
      await assert.rejects(
        () => kernel.conversations.search(emptyQuery),
        (err: unknown) => err instanceof HelmxError && err.status === 400 && err.code === 'validation_error',
      )
    }
    await postErr(kernel, 'conversations', 'search', { q: '\u0000' }, 400, 'validation_error')

    // 5. core:conversations.get schema & HTTP parity (turns, view, limit+turns mutual exclusion)
    const getManifest = kernel.plugins.listActions().find((m) => m.pluginId === 'core:conversations' && m.id === 'get')
    assert.ok(getManifest !== undefined)
    assertSchemaCompilable(getManifest.inputSchema)
    for (const valid of [
      { conversationId: 1 },
      { conversationId: 1, limit: 10 },
      { conversationId: 1, turns: 2 },
      { conversationId: 1, limit: 10, view: 'compact' },
    ]) {
      validateOrThrow(getManifest.inputSchema, valid, 'core:conversations.get')
    }
    for (const invalid of [
      { conversationId: 1, limit: 10, turns: 2 },
      { conversationId: 1, view: 'raw' },
    ]) {
      assert.throws(
        () => validateOrThrow(getManifest.inputSchema, invalid, 'core:conversations.get'),
        (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
      )
    }
    await postOk(kernel, 'conversations', 'get', { conversationId: 1, turns: 2 })
    await postOk(kernel, 'conversations', 'get', { conversationId: 1, limit: 10, view: 'compact' })
    await apiOk(kernel, 'GET', '/api/conversations/1?limit=10&view=compact')
    await postErr(kernel, 'conversations', 'get', { conversationId: 1, view: 'bogus' }, 400, 'validation_error')
    await postErr(kernel, 'conversations', 'get', { conversationId: 1, limit: 10, turns: 2 }, 400, 'validation_error')

    // 6. core:conversations.artifacts_list parity & helmx recall access
    const art = await kernel.services.artifacts.writeUploaded(1, {
      name: 'timeline-note.txt',
      bytes: Buffer.from('hello artifact', 'utf8'),
      mimeType: 'text/plain',
    })
    const artListAction = (await postOk(kernel, 'conversations', 'artifacts_list', { conversationId: 1 })) as Array<{
      id: string
    }>
    assert.deepEqual(artListAction, await apiOk(kernel, 'GET', '/api/conversations/1/artifacts'))
    assert.ok(artListAction.some((item) => item.id === art.id))
    const helmxSession = await kernel.conversations.createConversation({ title: 'watchdog-recall', ownedBy: 'helmx' })
    const recallArts = (await kernel.plugins.invokeAction(
      'core:conversations',
      'artifacts_list',
      { conversationId: 1 },
      { conversationId: helmxSession.id },
      { surface: 'run_action' },
    )) as Array<{ id: string }>
    assert.ok(recallArts.some((item) => item.id === art.id))
  })

  it('core:conversations mutations keep target schema, order, CLI mapping, prompt hiding, and outputs', async (t) => {
    const kernel = await useCoreRuntime(t)
    const manifests = kernel.plugins.listActions().filter((m) => m.pluginId === 'core:conversations')
    assert.deepEqual(
      manifests.map((m) => m.id),
      [
        'search', 'list', 'get', 'entry', 'create', 'update', 'runtime_model', 'send',
        'continue', 'withdraw', 'promote', 'abort', 'reset', 'compact', 'fork',
        'delete', 'bulk_delete', 'artifacts_list', 'grep',
      ],
    )

    const safePositiveInt: JsonSchema = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }
    const safeNonNegativeInt: JsonSchema = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER }
    const okOutput: JsonSchema = {
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok'],
      additionalProperties: true,
    }
    const subOutput: JsonSchema = {
      type: 'object',
      properties: { submissionId: { type: 'string' } },
      required: ['submissionId'],
      additionalProperties: true,
    }
    const objectOutput: JsonSchema = { type: 'object' }
    const expectations: Record<
      string,
      {
        cli: string[]
        outputSchema: JsonSchema
        required: string[]
        controls?: Record<string, JsonSchema>
        body?: Record<string, unknown>
      }
    > = {
      update: { cli: ['conversations', 'update'], outputSchema: objectOutput, required: ['conversationId'] },
      runtime_model: {
        cli: ['conversations', 'runtime-model'],
        outputSchema: objectOutput,
        required: ['conversationId'],
        body: { model: 'faux/faux-1' },
      },
      send: {
        cli: ['send'],
        outputSchema: subOutput,
        required: ['conversationId', 'text'],
        controls: { wait: { type: 'boolean' } },
        body: { text: 'hello' },
      },
      continue: {
        cli: ['conversations', 'continue'],
        outputSchema: subOutput,
        required: ['conversationId'],
        controls: { wait: { type: 'boolean' } },
      },
      withdraw: {
        cli: ['conversations', 'withdraw'],
        outputSchema: objectOutput,
        required: ['conversationId', 'submissionId'],
        body: { submissionId: 1 },
      },
      promote: {
        cli: ['conversations', 'promote'],
        outputSchema: objectOutput,
        required: ['conversationId', 'submissionId'],
        body: { submissionId: 1 },
      },
      abort: { cli: ['abort'], outputSchema: okOutput, required: ['conversationId'] },
      reset: { cli: ['conversations', 'reset'], outputSchema: objectOutput, required: ['conversationId'] },
      compact: { cli: ['conversations', 'compact'], outputSchema: objectOutput, required: ['conversationId'] },
      delete: { cli: ['conversations', 'delete'], outputSchema: okOutput, required: ['conversationId'] },
    }
    for (const [actionId, expected] of Object.entries(expectations)) {
      const manifest = manifests.find((m) => m.id === actionId)
      assert.ok(manifest !== undefined, `core:conversations.${actionId} must be registered`)
      const label = `core:conversations.${actionId}`
      assert.equal(manifest.exposeToPrompt, false, `${label} must stay out of the prompt catalog`)
      assert.deepEqual(manifest.cli?.command, expected.cli, `${label} CLI mapping`)
      assert.deepEqual(manifest.outputSchema, expected.outputSchema, `${label} output schema`)
      assert.equal(manifest.inputSchema.type, 'object', `${label} request schema type`)
      assert.deepEqual(manifest.inputSchema.required, expected.required, `${label} required request fields`)
      assert.equal(manifest.inputSchema.additionalProperties, false, `${label} rejects unknown request fields`)
      const properties = manifest.inputSchema.properties as Record<string, JsonSchema>
      assert.deepEqual(properties.conversationId, safePositiveInt, `${label} conversationId`)
      assert.deepEqual(properties.expectedStateSeq, safeNonNegativeInt, `${label} expectedStateSeq`)
      const controls = Object.keys(expected.controls ?? {})
      assert.deepEqual(
        Object.keys(properties).slice(0, 2 + controls.length),
        ['conversationId', ...controls, 'expectedStateSeq'],
      )
      for (const [key, schema] of Object.entries(expected.controls ?? {})) {
        assert.deepEqual(properties[key], schema, `${label} ${key}`)
      }
      if (actionId === 'abort' || actionId === 'delete') {
        assert.deepEqual(properties, { conversationId: safePositiveInt, expectedStateSeq: safeNonNegativeInt })
      }
      assertSchemaCompilable(manifest.inputSchema)
      const body = expected.body ?? {}
      validateOrThrow(manifest.inputSchema, { ...body, conversationId: 1 }, label)
      validateOrThrow(manifest.inputSchema, { ...body, conversationId: 1, expectedStateSeq: 0 }, label)
      for (const invalid of [
        { ...body },
        { ...body, conversationId: 0 },
        { ...body, conversationId: 1, expectedStateSeq: -1 },
        { ...body, conversationId: 1, expectedStateSeq: 1.5 },
        { ...body, conversationId: 1, unexpected: true },
      ]) {
        assert.throws(
          () => validateOrThrow(manifest.inputSchema, invalid, label),
          (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
          `${label} must reject ${JSON.stringify(invalid)}`,
        )
      }
    }
  })

  it('core:plugins & core:skills preserve order, exclude install/update/remove, expose doctor', async (t) => {
    const kernel = await useCoreRuntime(t)
    const pluginActions = kernel.plugins.listActions().filter((m) => m.pluginId === 'core:plugins')
    assert.deepEqual(
      pluginActions.map((m) => m.id),
      [
        'list', 'config_catalog', 'manifest', 'doc', 'config_get', 'doctor',
        'config_set', 'enable', 'disable', 'reload', 'rescan',
      ],
    )
    for (const excluded of ['install', 'update', 'remove']) {
      assert.equal(pluginActions.some((m) => m.id === excluded), false)
    }
    const doctorProps = pluginActions.find((m) => m.id === 'doctor')!.inputSchema.properties as Record<string, unknown>
    assert.ok(doctorProps['target'])
    assert.equal(pluginActions.find((m) => m.id === 'manifest')!.inputSchema.required, undefined)

    const skillActions = kernel.plugins.listActions().filter((m) => m.pluginId === 'core:skills')
    assert.deepEqual(skillActions.map((m) => m.id), ['list', 'catalog', 'read', 'save', 'delete'])
    for (const action of skillActions) assert.equal(action.scope, undefined)
  })

  it('conversations.runtime_model & bulk_delete enforce parity, self-delete, ask_pending, and CAS', async (t) => {
    const kernel = await useCoreRuntime(t)
    const humanTarget = await kernel.conversations.createConversation({ title: 'human-target', ownedBy: 'human' })
    const helmxCaller = await kernel.conversations.createConversation({ title: 'helmx-caller', ownedBy: 'helmx' })
    const helmxTargetA = await kernel.conversations.createConversation({ title: 'helmx-target-a', ownedBy: 'helmx' })
    const helmxTargetB = await kernel.conversations.createConversation({ title: 'helmx-target-b', ownedBy: 'helmx' })
    const helmxParentWithHumanChild = await kernel.conversations.createConversation({
      title: 'helmx-parent',
      ownedBy: 'helmx',
    })
    await kernel.conversations.createConversation({
      title: 'human-child',
      parentConversationId: helmxParentWithHumanChild.id,
      ownedBy: 'human',
    })

    // 1. PUT /api/conversations/:id/runtime-model sets & clears transient override without advancing seq
    const seqBefore = kernel.conversations.getConversation(humanTarget.id).stateChangeSeq
    const setHttp = await apiOk(kernel, 'PUT', `/api/conversations/${humanTarget.id}/runtime-model`, {
      model: 'faux/faux-1',
      resetOnRunEnd: true,
    })
    assert.equal(setHttp.runtimeModelOverride, true)
    assert.equal(setHttp.stateChangeSeq, seqBefore)

    const clearHttp = await apiOk(kernel, 'PUT', `/api/conversations/${humanTarget.id}/runtime-model`, { clear: true })
    assert.equal(clearHttp.runtimeModelOverride, undefined)
    assert.equal(clearHttp.stateChangeSeq, seqBefore)

    // 2. Pending AskDoc rejects runtime_model set with 409 ask_pending
    const askPromise = kernel.asks.createAsk({
      id: 'ask-rt-model-1',
      conversationId: humanTarget.id,
      ownerPluginId: 'test:ask-owner',
      title: 'Pending approval',
      fields: [{ name: 'ok', label: 'OK', type: 'confirm' }],
      expectedStateSeq: seqBefore,
    })
    await waitFor(() => kernel.conversations.getConversation(humanTarget.id).status === 'blocked')
    await apiErr(kernel, 'PUT', `/api/conversations/${humanTarget.id}/runtime-model`, 409, 'ask_pending', {
      model: 'faux/faux-1',
    })
    await postErr(
      kernel,
      'conversations',
      'runtime_model',
      { conversationId: humanTarget.id, model: 'faux/faux-1' },
      409,
      'ask_pending',
    )
    await kernel.asks.cancelAsk('ask-rt-model-1', 'cancelled')
    await askPromise

    // 3. Full parity on runtime_model + optional expectedStateSeq CAS
    const helmxToHuman = await postOk(
      kernel,
      'conversations',
      'runtime_model',
      { conversationId: humanTarget.id, model: 'faux/faux-1' },
      helmxCaller.id,
    )
    assert.equal(helmxToHuman.runtimeModelOverride, true)

    const procToHumanRes = await handleApi(
      new Request(`http://hub/api/conversations/${humanTarget.id}/runtime-model`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clear: true }),
      }),
      kernel as never,
      undefined,
      { authKind: 'process', processScope: { nodeId: 'local', conversationId: helmxCaller.id } },
    )
    assert.equal(procToHumanRes.status, 200)

    const helmxToHelmx = await postOk(
      kernel,
      'conversations',
      'runtime_model',
      {
        conversationId: helmxTargetA.id,
        model: 'faux/faux-1',
        expectedStateSeq: kernel.conversations.getConversation(helmxTargetA.id).stateChangeSeq,
      },
      helmxCaller.id,
    )
    assert.equal(helmxToHelmx.runtimeModelOverride, true)
    await postErr(
      kernel,
      'conversations',
      'runtime_model',
      { conversationId: helmxTargetA.id, clear: true, expectedStateSeq: 9999 },
      409,
      'state_seq_conflict',
      helmxCaller.id,
    )

    // 4. core:conversations.bulk_delete: self-delete guard aborts BEFORE deleting any item
    for (const [callerId, ids] of [
      [1, [helmxTargetA.id, 1]],
      [helmxCaller.id, [helmxTargetA.id, helmxCaller.id]],
    ] as const) {
      await postErr(kernel, 'conversations', 'bulk_delete', { ids: [...ids] }, 409, 'self_mutation_forbidden', callerId)
      assert.ok(kernel.conversations.getConversation(helmxTargetA.id), 'self-delete must not delete earlier items')
    }

    // 5. helmx caller bulk-deleting human, helmx, parent-with-human-child, and missing id succeeds
    const helmxBulkOk = await postOk(
      kernel,
      'conversations',
      'bulk_delete',
      { ids: [helmxTargetA.id, humanTarget.id, helmxParentWithHumanChild.id, helmxTargetB.id, 999999] },
      helmxCaller.id,
    )
    assert.deepEqual(helmxBulkOk.deleted, [
      helmxTargetA.id,
      humanTarget.id,
      helmxParentWithHumanChild.id,
      helmxTargetB.id,
    ])
    assert.equal(helmxBulkOk.failures.length, 1)
    assert.equal(helmxBulkOk.failures[0].id, 999999)
    assert.equal(helmxBulkOk.failures[0].code, 'not_found')
  })

  it('skills.save & skills.delete work across sessions/tokens while preserving managed protections', async (t) => {
    const kernel = await useCoreRuntime(t)
    const childConv = await kernel.conversations.createConversation({
      title: 'child-subagent',
      parentConversationId: 1,
      ownedBy: 'human',
    })
    const helmxConv = await kernel.conversations.createConversation({ title: 'helmx-top', ownedBy: 'helmx' })
    const skillPayload = {
      id: 'ops-playbook',
      skillMd: '---\nname: Ops Playbook\ndescription: Custom ops runbook\n---\n\n# Ops\n',
      references: { 'references/check.md': '# Check\n' },
    }

    for (const callerConvId of [childConv.id, helmxConv.id]) {
      await postOk(kernel, 'skills', 'save', skillPayload, callerConvId)
      await postOk(kernel, 'skills', 'delete', { id: 'ops-playbook' }, callerConvId)
    }

    const viaRunAction = await invokeRunActionTool(kernel, { actionId: 'core:skills.save', input: skillPayload }, 1)
    assert.equal(viaRunAction.isError, undefined, viaRunAction.text)
    const savedSummary = JSON.parse(viaRunAction.text) as { id: string; name: string; references: string[] }
    assert.equal(savedSummary.id, 'ops-playbook')
    assert.equal(savedSummary.name, 'Ops Playbook')
    assert.deepEqual(savedSummary.references, ['references/check.md'])

    await apiErr(kernel, 'PUT', '/api/skills/spoofed', 403, 'managed_skill_readonly', {
      skillMd: '---\nname: spoofed\nmanagedByPlugin: core:host\n---\nhi\n',
    })
    await apiErr(kernel, 'PUT', '/api/skills/helmx-cli', 403, 'managed_skill_readonly', {
      skillMd: '---\nname: helmx-cli\n---\ntamper\n',
    })
    await apiErr(kernel, 'DELETE', '/api/skills/helmx-cli', 403, 'managed_skill_readonly')

    for (const scope of [
      { nodeId: 'local', conversationId: childConv.id },
      { nodeId: 'local', conversationId: helmxConv.id },
      { nodeId: 'remote-1', conversationId: 1 },
      { nodeId: 'local', conversationId: 1 },
    ]) {
      const okProcUpdate = await handleApi(
        new Request('http://hub/api/skills/ops-playbook', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            skillMd:
              `---\nname: Ops Playbook ${scope.nodeId}-${scope.conversationId}\n` +
              'description: Updated via process token\n---\n# v2\n',
          }),
        }),
        kernel as never,
        undefined,
        { authKind: 'process', processScope: scope },
      )
      assert.equal(okProcUpdate.status, 200)
    }

    assert.deepEqual(await postOk(kernel, 'skills', 'delete', { id: 'ops-playbook' }, 1), { ok: true })
    await apiErr(kernel, 'DELETE', '/api/skills/ops-playbook', 404, 'not_found')
  })

  it('core:conversations.grep redacts, respects reset/pagination, and resolves core:conversation refs', async (t) => {
    const kernel = await useCoreRuntime(t)
    const secretVal = 'ghp_GREP_SUPER_SECRET_999'
    kernel.stash.addRedaction(secretVal)

    const conv = await kernel.conversations.createConversation({ title: 'Grep Target Thread', profileId: 'assistant' })
    const other = await kernel.conversations.createConversation({ title: 'Consumer Thread', profileId: 'assistant' })
    const art = await kernel.services.artifacts.writeUploaded(conv.id, {
      name: 'build-error.log',
      bytes: Buffer.from('ECONNREFUSED on port 5432', 'utf8'),
      mimeType: 'text/plain',
    })

    kernel.__faux.setResponses([
      fauxAssistantMessage('Pre-reset reply with needle_alpha and ' + secretVal),
      fauxAssistantMessage([
        { type: 'thinking', thinking: 'internal reasoning mentioning needle_think' },
        { type: 'text', text: 'Post-reset reply #1 with needle_multi and needle_beta' },
      ] as never),
      fauxAssistantMessage('Post-reset reply #2 with needle_multi'),
      fauxAssistantMessage('Post-reset reply #3 with needle_multi'),
    ])

    await kernel.conversations.submitInput(conv.id, `Investigate pre_reset_marker ${secretVal}`, { origin: 'human' })
    await kernel.conversations.waitForIdle(conv.id)
    await kernel.conversations.resetConversation(conv.id)
    for (const msg of [
      'Turn 2 mentions needle_multi and needle_beta',
      'Turn 3 mentions needle_multi again',
      'Turn 4 mentions needle_multi once more',
    ]) {
      await kernel.conversations.submitInput(conv.id, msg, { origin: 'human' })
      await kernel.conversations.waitForIdle(conv.id)
    }

    const grepPath = (query: string) => `/api/conversations/${conv.id}/grep?${query}`
    const thinkBody = await apiOk(kernel, 'GET', grepPath('pattern=needle_think&scope=thinking'))
    assert.equal(thinkBody.hits.length, 1)
    assert.equal(thinkBody.hits[0].role, 'thinking')
    assert.ok(thinkBody.hits[0].snippets[0].includes('needle_think'))

    // Secret redaction BEFORE matching + afterResetOnly
    assert.equal((await apiOk(kernel, 'GET', grepPath(`pattern=${encodeURIComponent(secretVal)}`))).hits.length, 0)
    assert.equal((await apiOk(kernel, 'GET', grepPath('pattern=pre_reset_marker'))).hits.length, 1)
    assert.equal((await apiOk(kernel, 'GET', grepPath('pattern=pre_reset_marker&afterResetOnly=true'))).hits.length, 0)

    // Chronological cursor pagination + regex mode + invalid regex/scope rejection
    const page1 = await apiOk(kernel, 'GET', grepPath('pattern=needle_(alpha|beta)&regex=true&limit=1'))
    assert.equal(page1.hits.length, 1)
    assert.equal(page1.hasMore, true)
    assert.equal(typeof page1.nextCursor, 'string')
    const page2 = await apiOk(
      kernel,
      'GET',
      grepPath(`pattern=needle_(alpha|beta)&regex=true&limit=10&cursor=${encodeURIComponent(page1.nextCursor)}`),
    )
    assert.ok(page2.hits.length >= 1 && page2.hits[0].entryId > page1.hits[0].entryId)

    await apiErr(kernel, 'GET', grepPath(`pattern=${encodeURIComponent('(a+)+')}&regex=true`), 400, 'validation_error')
    await apiErr(kernel, 'GET', grepPath('pattern=needle&scope=invalid_role'), 400, 'validation_error')

    // Single-conversation FTS search without explicit maxPerConversation returns > 2 hits
    const singleConvSearch = await apiOk(kernel, 'GET', `/api/search?q=needle_multi&conversationId=${conv.id}`)
    assert.ok(singleConvSearch.hits.length >= 3, `expected >=3 hits, got ${singleConvSearch.hits.length}`)

    // core:conversation context reference resolves to lightweight pointer (never full transcript)
    kernel.__faux.setResponses([fauxAssistantMessage('Received pointer')])
    await kernel.conversations.submitInput(other.id, 'Inspect referenced thread', {
      origin: 'human',
      references: [
        {
          provider: 'core:conversation',
          id: String(conv.id),
          label: `#${conv.id} Grep Target Thread`,
          target: `conversation:${conv.id}`,
        },
      ],
    })
    await kernel.conversations.waitForIdle(other.id)
    const otherDetail = await kernel.conversations.getConversationDetail(other.id, { limit: 20 })
    const userEntry = otherDetail.entries.find((e) => e.kind === 'helmx.input' || e.kind === 'pi.user')
    const modelJson = JSON.stringify(userEntry?.model ?? '')
    assert.ok(modelJson.includes('provider=\\"core:conversation\\"') || modelJson.includes('core:conversation'))
    assert.ok(modelJson.includes('core:conversations.grep'))
    assert.ok(modelJson.includes('build-error.log'))
    assert.ok(modelJson.includes(art.id))
    assert.ok(!modelJson.includes('needle_think'), 'conversation pointer must not inline raw transcript bodies')
  })
})
