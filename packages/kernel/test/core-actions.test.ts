/**
 * End-to-end integration tests for kernel-owned `core:*` actions (`packages/kernel/src/runtime/core-actions/`):
 * - Every domain (`core:conversations`, `core:profiles`, `core:models`, `core:nodes`, `core:plugins`, `core:asks`, `core:skills`)
 *   exercised through real `KernelRuntime.open` + `POST /api/actions/core%3A<domain>/<action>` + `run_action` tool;
 * - Plugin isolation: `GET /api/plugins` & `PluginHost.list()` exclude `core:*`, `before_turn` omits `core:*` from `<available_actions>`;
 * - Security invariants: full agent-human parity across `human` and `helmx` targets, self-mutation & self-approval guard
 *   (`409 self_mutation_forbidden`), honest `origin: 'agent'` forcing on `core:conversations.send`, optional `expectedStateSeq`
 *   CAS (`409 state_seq_conflict` / `409 ask_state_conflict`), secret masking on `core:plugins.config_get`, sanitized
 *   `core:models.providers`, and non-exposure of credentials/providers.set/nodes.issue/env.exec in LLM actions;
 * - Discovery: `run_action({ discover: true, pluginId: 'core:' })` & `describe: true`;
 * - `GET /api/search?maxPerConversation=...` validation (`1..20`) and real FTS per-conversation hit bounding.
 */
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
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
import { KernelRuntime } from '../src/runtime/index.js'
import { createPlatform } from '@helmx/platform'
import { cleanupDir, makeFauxModels, makeTempDir, waitFor } from './helpers.js'
import { apiCall } from './helpers/http-api.js'
import { createEnvFabric } from '@helmx/envfabric'

type FauxHandle = ReturnType<typeof makeFauxModels>['faux']

async function openRuntime(dir: string): Promise<KernelRuntime & { __faux: FauxHandle }> {
  const { models, faux } = makeFauxModels()
  const runtime = await KernelRuntime.open({
    execution: createEnvFabric,
    platform: createPlatform,
    dataDir: dir,
    cwd: dir,
    model: 'faux/faux-1',
    models,
    // Production wiring (hub): external plugin management port for doctor / reload / rescan.
    pluginManagementProvider: createPluginManagement,
  })
  return Object.assign(runtime, { __faux: faux })
}

async function postCoreAction(
  kernel: KernelRuntime,
  domain: string,
  actionId: string,
  input: unknown,
  conversationId?: number,
): Promise<{ status: number; code?: string; body: any }> {
  const owner = `core:${domain}`
  return apiCall(
    kernel,
    'POST',
    `/api/actions/${encodeURIComponent(owner)}/${encodeURIComponent(actionId)}`,
    {
      input,
      ...(conversationId !== undefined ? { conversationId } : {}),
    },
  )
}

async function invokeRunActionTool(
  kernel: KernelRuntime,
  args: Record<string, unknown>,
  conversationId: number,
): Promise<{ text: string; isError?: boolean }> {
  const tool = kernel.registry
    .snapshot()
    .tools()
    .find((entry) => entry.tool.name === 'run_action')?.tool as unknown as {
    execute(
      args: Record<string, unknown>,
      api: { conversationId: number },
      context: { abortSignal?: AbortSignal },
    ): Promise<{ output: Array<{ type: 'text'; text: string }>; isError?: boolean }>
  } | undefined
  assert.ok(tool, 'run_action tool must be registered on KernelRuntime.registry')
  const res = await tool.execute(args, { conversationId }, {})
  return { text: res.output[0]?.text ?? '', isError: res.isError }
}

let root: string

beforeAll(async () => {
  root = await makeTempDir('helmx-core-actions-')
})

afterAll(async () => {
  await cleanupDir(root)
})

describe('Core actions (core:*) parity, discovery, and security invariants', () => {
  it('registers all 7 core domains cleanly, excludes core:* from /api/plugins, and enforces discovery/CLI hiding invariants', async () => {
    const kernel = await openRuntime(join(root, 'catalog'))
    try {
      // GET /api/plugins & PluginHost.list() must NEVER include `core:*`.
      const pluginsRes = await apiCall(kernel, 'GET', '/api/plugins')
      assert.equal(pluginsRes.status, 200)
      assert.ok(Array.isArray(pluginsRes.body))
      assert.equal(
        (pluginsRes.body as Array<{ id: string }>).some((p) => p.id.startsWith('core:')),
        false,
        'GET /api/plugins must never expose core:* owners',
      )
      assert.equal(kernel.plugins.list().some((p) => p.id.startsWith('core:')), false)
      assert.equal(kernel.plugins.listManifests().some((m) => m.id.startsWith('core:')), false)

      const coreManifests = kernel.plugins
        .listActions()
        .filter((m) => m.pluginId.startsWith('core:'))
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

      const templateActionIds = coreManifests.filter((m) => m.pluginId === 'core:templates').map((m) => m.id)
      assert.deepEqual(templateActionIds, ['list', 'save', 'delete'])

      const profileActionIds = coreManifests.filter((m) => m.pluginId === 'core:profiles').map((m) => m.id)
      assert.deepEqual(profileActionIds, ['list', 'get', 'create', 'update', 'delete'])
      const modelActionIds = coreManifests.filter((m) => m.pluginId === 'core:models').map((m) => m.id)
      assert.deepEqual(modelActionIds, ['list', 'providers', 'refresh', 'default_get', 'default', 'filter'])

      // Every core:* action must set exposeToPrompt: false and declare an explicit static cli.command
      // matching CORE_CLI_COMMAND_PATHS (never lying with cli.hidden: true), and actionCliCommand must
      // render the real `helmx ...` command while CLI dynamic mounting skips core:* by namespace.
      const coreCliPathSet = new Set<string>(CORE_CLI_COMMAND_PATHS)
      for (const m of coreManifests) {
        assert.equal(m.exposeToPrompt, false, `${m.pluginId}.${m.id} must set exposeToPrompt: false`)
        assert.equal(m.cli?.hidden, undefined, `${m.pluginId}.${m.id} must not use legacy cli.hidden: true`)
        assert.ok(
          Array.isArray(m.cli?.command) && m.cli!.command!.length > 0,
          `${m.pluginId}.${m.id} must declare cli.command`,
        )
        const joined = m.cli!.command!.join(' ')
        assert.ok(coreCliPathSet.has(joined), `${m.pluginId}.${m.id} cli.command "${joined}" must exist in CORE_CLI_COMMAND_PATHS`)
        assert.equal(actionCliCommand(m), `helmx ${joined}`, `${m.pluginId}.${m.id} must render real static CLI command`)
      }

      // Forbidden sensitive capabilities must never be registered as core:* actions.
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
      assert.equal(
        coreManifests.some((m) => m.pluginId === 'core:credentials' || m.pluginId === 'core:env'),
        false,
      )

      // run_action({ discover: true, pluginId: 'core:' }) discovers all actionable core:* actions with full agent-human parity
      // and returns compact summaries without redundant cli/pluginId fields.
      const listed = await invokeRunActionTool(kernel, { discover: true, pluginId: 'core:' }, 1)
      assert.equal(listed.isError, undefined)
      const items = JSON.parse(listed.text) as Array<{ actionId: string; idempotent?: boolean; parameterSummary: string }>
      const listedIds = new Set(items.map((i) => i.actionId))
      assert.ok(listedIds.has('core:conversations.search'))
      assert.ok(listedIds.has('core:profiles.list'))
      assert.ok(listedIds.has('core:models.default_get'), 'core:models.default_get should be discoverable and idempotent')
      assert.ok(listedIds.has('core:plugins.config_get'))
      assert.ok(listedIds.has('core:nodes.endpoints'), 'core:nodes.endpoints should be discoverable and idempotent')
      assert.ok(listedIds.has('core:nodes.dirs'), 'core:nodes.dirs should be discoverable and idempotent')
      assert.ok(listedIds.has('core:nodes.remove'), 'session should see core:nodes.remove')
      const defaultGetMeta = items.find((i) => i.actionId === 'core:models.default_get')!
      assert.equal(defaultGetMeta.idempotent, true)
      assert.equal(Object.hasOwn(defaultGetMeta, 'cli'), false)
      const endpointsMeta = items.find((i) => i.actionId === 'core:nodes.endpoints')!
      assert.equal(endpointsMeta.idempotent, true)
      assert.ok(listedIds.has('core:asks.answer'), 'core:asks.answer should be discoverable for cross-conversation approval')
      assert.ok(listedIds.has('core:skills.list'), 'core:skills.list should be discoverable in session')
      assert.ok(listedIds.has('core:skills.catalog'), 'core:skills.catalog should be discoverable in session')
      assert.ok(listedIds.has('core:skills.read'), 'core:skills.read should be discoverable in session')
      assert.ok(listedIds.has('core:skills.save'), 'session should see core:skills.save')
      assert.ok(listedIds.has('core:skills.delete'), 'session should see core:skills.delete')
      // Companion kit sync / export is `builtin:skill-kits` plugin policy, never a core:* action.
      assert.equal(listedIds.has('core:skills.kits_status'), false)
      assert.equal(listedIds.has('core:skills.kits_record'), false)
      assert.equal(listedIds.has('core:skills.kits_export'), false)
      assert.ok(listedIds.has('core:conversations.runtime_model'), 'core:conversations.runtime_model should be discoverable')
      assert.ok(listedIds.has('core:conversations.bulk_delete'), 'core:conversations.bulk_delete should be discoverable')

      const searchMeta = items.find((i) => i.actionId === 'core:conversations.search')!
      assert.equal(searchMeta.idempotent, true)

      const queried = await invokeRunActionTool(kernel, { discover: true, pluginId: 'core:', query: 'endpoints' }, 1)
      assert.equal(queried.isError, undefined)
      const queriedItems = JSON.parse(queried.text) as Array<{ actionId: string }>
      assert.deepEqual(queriedItems.map((i) => i.actionId), ['core:nodes.endpoints'])

      // run_action describe returns full schema + cli metadata for core actions including core:skills.read.
      const descOk = await invokeRunActionTool(
        kernel,
        { describe: true, actionId: 'core:conversations.search' },
        1,
      )
      assert.equal(descOk.isError, undefined)
      const manifest = JSON.parse(descOk.text) as ActionManifest
      assert.equal(manifest.pluginId, 'core:conversations')
      assert.equal(manifest.id, 'search')
      assert.deepEqual(manifest.cli?.command, ['search'])
      assert.ok((manifest.inputSchema.properties as Record<string, unknown>)['maxPerConversation'])

      const descSkillsRead = await invokeRunActionTool(
        kernel,
        { describe: true, actionId: 'core:skills.read' },
        1,
      )
      assert.equal(descSkillsRead.isError, undefined)

      // Subagent (child) and helmx-owned sessions have full discovery parity across core:* actions.
      const child = await kernel.conversations.createConversation({
        title: 'child-subagent',
        parentConversationId: 1,
        ownedBy: 'helmx',
      })
      const childListed = await invokeRunActionTool(kernel, { discover: true, pluginId: 'core:' }, child.id)
      assert.equal(childListed.isError, undefined)
      const childIds = new Set(
        (JSON.parse(childListed.text) as Array<{ actionId: string }>).map((i) => i.actionId),
      )
      assert.ok(childIds.has('core:conversations.search'))
      assert.ok(childIds.has('core:nodes.remove'))
      assert.ok(childIds.has('core:plugins.enable'))
      assert.ok(childIds.has('core:asks.answer'))
      assert.ok(childIds.has('core:asks.cancel'))
      assert.ok(childIds.has('core:skills.list'))
      assert.ok(childIds.has('core:skills.read'))
      assert.ok(childIds.has('core:skills.save'))
      assert.ok(childIds.has('core:skills.delete'))
      assert.equal(childIds.has('core:skills.kits_status'), false)
      assert.equal(childIds.has('core:skills.kits_record'), false)
      assert.equal(childIds.has('core:skills.kits_export'), false)

      // Zero prompt bloat: outgoing LLM <available_actions> section includes exposeToPrompt:true plugin actions
      // while completely excluding every core:* action (exposeToPrompt: false).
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
      assert.ok(
        promptActions,
        'expected outgoing system prompt to contain prompt.actions section for exposeToPrompt:true plugin action',
      )
      assert.ok(
        promptActions.text.includes('test:prompt-spy.ping'),
        'expected <available_actions> to list public test:prompt-spy.ping action',
      )
      assert.equal(
        promptActions.text.includes('core:'),
        false,
        'core:* actions must never be injected into <available_actions>',
      )
    } finally {
      await kernel.close()
    }
  })

  it('core:conversations end-to-end lifecycle + FTS maxPerConversation (1..20) via HTTP and run_action', async () => {
    const kernel = await openRuntime(join(root, 'conversations'))
    try {
      // Create a second conversation via core:conversations.create
      const createdRes = await postCoreAction(kernel, 'conversations', 'create', {
        title: 'Searchable Alpha',
        tags: ['alpha'],
      })
      assert.equal(createdRes.status, 200)
      const convA = createdRes.body as ConversationSummary
      assert.equal(convA.title, 'Searchable Alpha')

      // Update conversation via core:conversations.update
      const updatedRes = await postCoreAction(kernel, 'conversations', 'update', {
        conversationId: convA.id,
        title: 'Searchable Alpha Updated',
        pinned: true,
      })
      assert.equal(updatedRes.status, 200)
      assert.equal(updatedRes.body.title, 'Searchable Alpha Updated')
      assert.equal(updatedRes.body.pinned, true)

      // Send 3 turns containing the same search token so we can test maxPerConversation=1 vs maxPerConversation=3
      kernel.__faux.setResponses([
        fauxAssistantMessage('quantumreply one'),
        fauxAssistantMessage('quantumreply two'),
        fauxAssistantMessage('quantumreply three'),
      ])
      for (const idx of [1, 2, 3]) {
        const sent = await postCoreAction(kernel, 'conversations', 'send', {
          conversationId: convA.id,
          text: `quantumtoken message ${idx}`,
          wait: true,
        })
        assert.equal(sent.status, 200)
        assert.match(sent.body.text, /quantumreply/)
      }

      // Search via GET /api/search?maxPerConversation=1 vs 3 and reject out-of-range 0 / 21
      const httpOne = await apiCall(kernel, 'GET', '/api/search?q=quantumtoken&maxPerConversation=1')
      assert.equal(httpOne.status, 200)
      assert.equal(
        (httpOne.body as { hits: Array<{ conversationId: number }>; hasMore: boolean }).hits.filter(
          (h) => h.conversationId === convA.id,
        ).length,
        1,
      )
      const httpThree = await apiCall(kernel, 'GET', '/api/search?q=quantumtoken&maxPerConversation=3')
      assert.equal(httpThree.status, 200)
      assert.equal(
        (httpThree.body as { hits: Array<{ conversationId: number }>; hasMore: boolean }).hits.filter(
          (h) => h.conversationId === convA.id,
        ).length,
        3,
      )
      for (const badVal of ['0', '21', '-1', 'abc']) {
        const badRes = await apiCall(kernel, 'GET', `/api/search?q=quantumtoken&maxPerConversation=${badVal}`)
        assert.equal(badRes.status, 400)
        assert.equal(badRes.code, 'validation_error')
      }
      // `ConversationService.search` (the one execution behind GET /api/search and core:conversations.search)
      // bounds the query itself: at most 32 terms and 1000 characters.
      for (const badQuery of [
        Array.from({ length: 33 }, (_, i) => `t${i}`).join(' '),
        'a'.repeat(1001),
      ]) {
        const tooLong = await apiCall(kernel, 'GET', `/api/search?q=${encodeURIComponent(badQuery)}`)
        assert.equal(tooLong.status, 400)
        assert.equal(tooLong.code, 'validation_error')
        const tooLongAction = await postCoreAction(kernel, 'conversations', 'search', { q: badQuery })
        assert.equal(tooLongAction.status, 400)
        assert.equal(tooLongAction.code, 'validation_error')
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
        hits: Array<{ conversationId: number; entryId?: number; profileId?: string; ownedBy?: string; updatedAt?: number }>
        hasMore: boolean
      }
      const toolHits = toolSearchBody.hits
      assert.equal(toolHits.filter((h) => h.conversationId === convA.id).length, 2)
      assert.equal(toolSearchBody.hasMore, false)
      for (const hit of toolHits) {
        assert.equal(typeof hit.entryId, 'number')
        assert.ok(Number.isSafeInteger(hit.entryId) && hit.entryId! > 0)
        assert.equal(typeof hit.profileId, 'string')
        assert.equal(hit.ownedBy, 'human')
        assert.equal(typeof hit.updatedAt, 'number')
      }

      // Offset pagination + hasMore on core:conversations.search
      const searchPage1 = await postCoreAction(kernel, 'conversations', 'search', {
        q: 'quantumtoken',
        conversationId: convA.id,
        maxPerConversation: 3,
        limit: 1,
        offset: 0,
      })
      assert.equal(searchPage1.status, 200)
      assert.equal(searchPage1.body.hits.length, 1)
      assert.equal(searchPage1.body.hasMore, true)

      const searchPage2 = await postCoreAction(kernel, 'conversations', 'search', {
        q: 'quantumtoken',
        conversationId: convA.id,
        maxPerConversation: 3,
        limit: 2,
        offset: 1,
      })
      assert.equal(searchPage2.status, 200)
      assert.equal(searchPage2.body.hits.length, 2)
      assert.equal(searchPage2.body.hasMore, false)
      assert.notEqual(searchPage2.body.hits[0].entryId, searchPage1.body.hits[0].entryId)

      // Invalid maxPerConversation: 21 rejected by schema
      const badActionSearch = await postCoreAction(kernel, 'conversations', 'search', {
        q: 'quantumtoken',
        maxPerConversation: 21,
      })
      assert.equal(badActionSearch.status, 400)
      assert.equal(badActionSearch.code, 'validation_error')

      // core:conversations.get (with pagination limit & cursor) + core:conversations.entry
      const page1 = await postCoreAction(kernel, 'conversations', 'get', {
        conversationId: convA.id,
        limit: 2,
      })
      assert.equal(page1.status, 200)
      assert.equal(page1.body.entries.length, 2)
      assert.equal(typeof page1.body.nextCursor, 'string')

      const page2 = await postCoreAction(kernel, 'conversations', 'get', {
        conversationId: convA.id,
        limit: 2,
        cursor: page1.body.nextCursor,
      })
      assert.equal(page2.status, 200)
      assert.ok(page2.body.entries.length >= 1)

      const firstEntryId = Number(page1.body.entries[0].id)
      const entryRes = await postCoreAction(kernel, 'conversations', 'entry', {
        conversationId: convA.id,
        entryId: firstEntryId,
      })
      assert.equal(entryRes.status, 200)
      assert.equal(entryRes.body.id, String(firstEntryId))

      // End-to-end: hit.entryId returned by core:conversations.search for BOTH helmx.input (user)
      // and pi.assistant (assistant) can be passed verbatim to core:conversations.entry to read full content.
      const userSearchRes = await postCoreAction(kernel, 'conversations', 'search', {
        q: 'quantumtoken message 2',
      })
      assert.equal(userSearchRes.status, 200)
      const userHits = (userSearchRes.body as { hits: Array<{ conversationId: number; entryId?: number }> }).hits
      const userHit = userHits.find((h) => h.conversationId === convA.id)
      assert.ok(userHit !== undefined)
      assert.equal(typeof userHit.entryId, 'number')
      assert.ok(Number.isSafeInteger(userHit.entryId) && userHit.entryId! > 0)
      const userEntryRes = await postCoreAction(kernel, 'conversations', 'entry', {
        conversationId: userHit.conversationId,
        entryId: userHit.entryId,
      })
      assert.equal(userEntryRes.status, 200)
      assert.equal(userEntryRes.body.id, String(userHit.entryId))
      assert.equal(userEntryRes.body.kind, 'helmx.input')
      assert.equal((userEntryRes.body.data as { text?: string } | undefined)?.text, 'quantumtoken message 2')

      const assistantSearchRes = await postCoreAction(kernel, 'conversations', 'search', {
        q: 'quantumreply two',
      })
      assert.equal(assistantSearchRes.status, 200)
      const assistantHits = (assistantSearchRes.body as { hits: Array<{ conversationId: number; entryId?: number }> }).hits
      const assistantHit = assistantHits.find((h) => h.conversationId === convA.id)
      assert.ok(assistantHit !== undefined)
      assert.equal(typeof assistantHit.entryId, 'number')
      assert.ok(Number.isSafeInteger(assistantHit.entryId) && assistantHit.entryId! > 0)
      const assistantEntryRes = await postCoreAction(kernel, 'conversations', 'entry', {
        conversationId: assistantHit.conversationId,
        entryId: assistantHit.entryId,
      })
      assert.equal(assistantEntryRes.status, 200)
      assert.equal(assistantEntryRes.body.id, String(assistantHit.entryId))
      assert.equal(assistantEntryRes.body.kind, 'pi.assistant')
      assert.match(JSON.stringify(assistantEntryRes.body.model), /quantumreply two/)

      // core:conversations.list mirrors GET /api/conversations defaults & rejects mutually exclusive flags
      const childHelmx = await kernel.conversations.createConversation({
        title: 'Child Helmx',
        parentConversationId: convA.id,
        ownedBy: 'helmx',
      })
      const defaultList = await postCoreAction(kernel, 'conversations', 'list', {})
      assert.equal(defaultList.status, 200)
      const defaultIds = (defaultList.body as ConversationSummary[]).map((c) => c.id)
      assert.ok(defaultIds.includes(convA.id))
      assert.equal(defaultIds.includes(childHelmx.id), false)

      const allList = await postCoreAction(kernel, 'conversations', 'list', { all: true })
      assert.equal(allList.status, 200)
      assert.ok((allList.body as ConversationSummary[]).some((c) => c.id === childHelmx.id))

      const childrenList = await postCoreAction(kernel, 'conversations', 'list', {
        parentConversationId: convA.id,
      })
      assert.equal(childrenList.status, 200)
      assert.deepEqual(
        (childrenList.body as ConversationSummary[]).map((c) => c.id),
        [childHelmx.id],
      )

      const conflictList = await postCoreAction(kernel, 'conversations', 'list', {
        all: true,
        parentConversationId: convA.id,
      })
      assert.equal(conflictList.status, 400)
      assert.equal(conflictList.code, 'validation_error')

      const includeChildrenList = await postCoreAction(kernel, 'conversations', 'list', {
        topLevelOnly: false,
      })
      assert.equal(includeChildrenList.status, 200)
      assert.ok((includeChildrenList.body as ConversationSummary[]).some((c) => c.id === childHelmx.id))

      // The status filter is the protocol conversation-status enum for the action input too
      const byStatus = await postCoreAction(kernel, 'conversations', 'list', { all: true, status: 'idle' })
      assert.equal(byStatus.status, 200)
      const badStatus = await postCoreAction(kernel, 'conversations', 'list', { all: true, status: 'paused' })
      assert.equal(badStatus.status, 400)
      assert.equal(badStatus.code, 'validation_error')

      // New list query filters: q (multi-term AND across title/cwd/profileId/tags), nodeId, cwd prefix, sort, limit, offset.
      const listByQ = await postCoreAction(kernel, 'conversations', 'list', { all: true, q: 'Child Helmx' })
      assert.equal(listByQ.status, 200)
      assert.deepEqual(
        (listByQ.body as ConversationSummary[]).map((c) => c.id),
        [childHelmx.id],
      )
      const listByNode = await postCoreAction(kernel, 'conversations', 'list', { all: true, nodeId: 'local' })
      assert.equal(listByNode.status, 200)
      assert.ok((listByNode.body as ConversationSummary[]).some((c) => c.id === convA.id))
      const listByCwd = await postCoreAction(kernel, 'conversations', 'list', { all: true, cwd: convA.cwd })
      assert.equal(listByCwd.status, 200)
      assert.ok((listByCwd.body as ConversationSummary[]).some((c) => c.id === convA.id))
      const listPaged1 = await postCoreAction(kernel, 'conversations', 'list', {
        all: true,
        sort: 'updatedAt',
        limit: 1,
        offset: 0,
      })
      const listPaged2 = await postCoreAction(kernel, 'conversations', 'list', {
        all: true,
        sort: 'updatedAt',
        limit: 1,
        offset: 1,
      })
      assert.equal(listPaged1.status, 200)
      assert.equal(listPaged2.status, 200)
      assert.equal((listPaged1.body as ConversationSummary[]).length, 1)
      assert.equal((listPaged2.body as ConversationSummary[]).length, 1)
      assert.notEqual(
        (listPaged1.body as ConversationSummary[])[0]!.id,
        (listPaged2.body as ConversationSummary[])[0]!.id,
      )

      // core:conversations.fork
      const forkRes = await postCoreAction(kernel, 'conversations', 'fork', {
        conversationId: convA.id,
        title: 'Forked Alpha',
      })
      assert.equal(forkRes.status, 200)
      const forkedId = forkRes.body.id as number
      assert.equal(forkRes.body.title, 'Forked Alpha')
      assert.equal(forkRes.body.parentConversationId, undefined)

      // core:conversations.reset / abort / compact / withdraw / delete
      const resetRes = await postCoreAction(kernel, 'conversations', 'reset', {
        conversationId: forkedId,
        handoff: 'fresh start',
      })
      assert.equal(resetRes.status, 200)
      assert.equal(resetRes.body.id, forkedId)

      const abortRes = await postCoreAction(kernel, 'conversations', 'abort', {
        conversationId: forkedId,
      })
      assert.equal(abortRes.status, 200)
      assert.deepEqual(abortRes.body, { ok: true })

      const compactRes = await postCoreAction(kernel, 'conversations', 'compact', {
        conversationId: convA.id,
        instructions: 'keep key facts',
      })
      assert.equal(compactRes.status, 200)
      assert.equal(typeof compactRes.body.taskId, 'number')

      const withdrawMissing = await postCoreAction(kernel, 'conversations', 'withdraw', {
        conversationId: forkedId,
        submissionId: 999999,
      })
      assert.equal(withdrawMissing.status, 404)
      assert.equal(withdrawMissing.code, 'not_found')

      const deleteRes = await postCoreAction(kernel, 'conversations', 'delete', {
        conversationId: forkedId,
      })
      assert.equal(deleteRes.status, 200)
      assert.deepEqual(deleteRes.body, { ok: true })
    } finally {
      await kernel.close()
    }
  })

  it('core:conversations.search -> core:conversations.entry resolves queued inbox and rewind resend via integer entryId', async () => {
    const kernel = await openRuntime(join(root, 'conv-search-entry-e2e'))
    try {
      const conv = await kernel.conversations.createConversation({ title: 'Search Entry E2E' })
      kernel.__faux.setResponses([
        fauxAssistantMessage('initial reply needle_alpha'),
        fauxAssistantMessage('queued reply needle_beta'),
        fauxAssistantMessage('rewritten reply needle_gamma'),
      ])

      await kernel.conversations.submitInput(conv.id, 'initial user needle_one')
      // Submit followUp while first turn is running (queued inbox path)
      await kernel.conversations.submitInput(conv.id, 'queued user needle_two', { whenBusy: 'followUp' })
      await kernel.conversations.waitForIdle(conv.id)

      // Verify queued user & assistant entries are searchable with integer entryId -> readable via core:conversations.entry
      const queuedUserSearch = await postCoreAction(kernel, 'conversations', 'search', { q: 'needle_two' })
      assert.equal(queuedUserSearch.status, 200)
      const queuedUserHit = (
        queuedUserSearch.body as { hits: Array<{ conversationId: number; entryId?: number }> }
      ).hits.find((h) => h.conversationId === conv.id)
      assert.ok(queuedUserHit !== undefined && typeof queuedUserHit.entryId === 'number' && queuedUserHit.entryId > 0)
      const queuedUserEntry = await postCoreAction(kernel, 'conversations', 'entry', {
        conversationId: conv.id,
        entryId: queuedUserHit.entryId,
      })
      assert.equal(queuedUserEntry.status, 200)
      assert.equal(queuedUserEntry.body.kind, 'helmx.input')
      assert.equal((queuedUserEntry.body.data as { text?: string }).text, 'queued user needle_two')

      const queuedAssistantSearch = await postCoreAction(kernel, 'conversations', 'search', { q: 'needle_beta' })
      assert.equal(queuedAssistantSearch.status, 200)
      const queuedAssistantHit = (
        queuedAssistantSearch.body as { hits: Array<{ conversationId: number; entryId?: number }> }
      ).hits.find((h) => h.conversationId === conv.id)
      assert.ok(queuedAssistantHit !== undefined && typeof queuedAssistantHit.entryId === 'number' && queuedAssistantHit.entryId > 0)
      const queuedAssistantEntry = await postCoreAction(kernel, 'conversations', 'entry', {
        conversationId: conv.id,
        entryId: queuedAssistantHit.entryId,
      })
      assert.equal(queuedAssistantEntry.status, 200)
      assert.equal(queuedAssistantEntry.body.kind, 'pi.assistant')
      assert.match(JSON.stringify(queuedAssistantEntry.body.model), /needle_beta/)

      // Rewind from queuedUserHit.entryId: old queued turn vanishes from search, rewritten turn is searchable & readable
      await kernel.conversations.submitInput(conv.id, 'rewritten user needle_three', {
        replaceFromEntryId: queuedUserHit.entryId,
      })
      await kernel.conversations.waitForIdle(conv.id)

      assert.equal(
        ((await postCoreAction(kernel, 'conversations', 'search', { q: 'needle_two' })).body as { hits: unknown[] })
          .hits.length,
        0,
        'rewound user entry must be removed from FTS',
      )
      assert.equal(
        ((await postCoreAction(kernel, 'conversations', 'search', { q: 'needle_beta' })).body as { hits: unknown[] })
          .hits.length,
        0,
        'rewound assistant entry must be removed from FTS',
      )

      const rewrittenSearch = await postCoreAction(kernel, 'conversations', 'search', { q: 'needle_three' })
      assert.equal(rewrittenSearch.status, 200)
      const rewrittenHit = (
        rewrittenSearch.body as { hits: Array<{ conversationId: number; entryId?: number }> }
      ).hits.find((h) => h.conversationId === conv.id)
      assert.ok(rewrittenHit !== undefined && typeof rewrittenHit.entryId === 'number' && rewrittenHit.entryId > queuedUserHit.entryId!)
      const rewrittenEntry = await postCoreAction(kernel, 'conversations', 'entry', {
        conversationId: conv.id,
        entryId: rewrittenHit.entryId,
      })
      assert.equal(rewrittenEntry.status, 200)
      assert.equal(rewrittenEntry.body.kind, 'helmx.input')
      assert.equal((rewrittenEntry.body.data as { text?: string }).text, 'rewritten user needle_three')
    } finally {
      await kernel.close()
    }
  })

  it('allows helmx sessions to mutate human targets while enforcing self-mutation guard (409) and honest origin="agent" on core:conversations', async () => {
    const kernel = await openRuntime(join(root, 'conv-security'))
    try {
      const humanTarget = await kernel.conversations.createConversation({
        title: 'Human Owned Target',
        ownedBy: 'human',
      })
      const helmxCaller = await kernel.conversations.createConversation({
        title: 'Helmx Background Caller',
        ownedBy: 'helmx',
      })
      const helmxTarget = await kernel.conversations.createConversation({
        title: 'Helmx Owned Target',
        ownedBy: 'helmx',
      })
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
      const readHuman = await postCoreAction(
        kernel,
        'conversations',
        'get',
        { conversationId: humanTarget.id },
        helmxCaller.id,
      )
      assert.equal(readHuman.status, 200)

      const updateHuman = await postCoreAction(
        kernel,
        'conversations',
        'update',
        { conversationId: humanTarget.id, title: 'Human Updated By Helmx' },
        helmxCaller.id,
      )
      assert.equal(updateHuman.status, 200)
      assert.equal(updateHuman.body.title, 'Human Updated By Helmx')

      kernel.__faux.setResponses([fauxAssistantMessage('human target reply')])
      const sendHuman = await postCoreAction(
        kernel,
        'conversations',
        'send',
        { conversationId: humanTarget.id, text: 'hello from helmx agent', origin: 'human', wait: true },
        helmxCaller.id,
      )
      assert.equal(sendHuman.status, 200)
      const humanDetail = await kernel.conversations.getConversationDetail(humanTarget.id, { limit: 20 })
      const lastInput = humanDetail.entries.find((e) => e.kind === 'helmx.input')
      assert.equal((lastInput?.data as { origin?: string } | undefined)?.origin, 'agent')

      const abortHuman = await postCoreAction(
        kernel,
        'conversations',
        'abort',
        { conversationId: humanTarget.id },
        helmxCaller.id,
      )
      assert.equal(abortHuman.status, 200)

      const resetHuman = await postCoreAction(
        kernel,
        'conversations',
        'reset',
        { conversationId: humanTarget.id, handoff: 'reset by helmx' },
        helmxCaller.id,
      )
      assert.equal(resetHuman.status, 200)

      const compactHuman = await postCoreAction(
        kernel,
        'conversations',
        'compact',
        { conversationId: humanTarget.id },
        helmxCaller.id,
      )
      assert.equal(compactHuman.status, 200)

      const deleteHuman = await postCoreAction(
        kernel,
        'conversations',
        'delete',
        { conversationId: humanTarget.id },
        helmxCaller.id,
      )
      assert.equal(deleteHuman.status, 200)

      // Cascading delete of a helmx parent with a human-owned descendant also succeeds.
      const cascadeOk = await postCoreAction(
        kernel,
        'conversations',
        'delete',
        { conversationId: helmxParentWithHumanChild.id },
        helmxCaller.id,
      )
      assert.equal(cascadeOk.status, 200)

      // helmx caller mutating another helmx target succeeds as well.
      const mutateHelmx = await postCoreAction(
        kernel,
        'conversations',
        'update',
        { conversationId: helmxTarget.id, title: 'Helmx Updated' },
        helmxCaller.id,
      )
      assert.equal(mutateHelmx.status, 200)
      assert.equal(mutateHelmx.body.title, 'Helmx Updated')

      // 2. Self-Mutation Guard: continue/abort/reset/delete targeting caller's own conversationId MUST return 409 self_mutation_forbidden.
      for (const callerId of [1, helmxCaller.id]) {
        for (const actionId of ['continue', 'abort', 'reset', 'delete'] as const) {
          const selfRes = await postCoreAction(
            kernel,
            'conversations',
            actionId,
            { conversationId: callerId },
            callerId,
          )
          assert.equal(selfRes.status, 409, `self ${actionId} on #${callerId} must return 409`)
          assert.equal(selfRes.code, 'self_mutation_forbidden')
        }
      }

      // 3. Honest origin: core:conversations.send inside conversation context ALWAYS forces origin: 'agent'
      // even when caller passes origin: 'human' or 'trigger'.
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

      const spoofHuman = await postCoreAction(
        kernel,
        'conversations',
        'send',
        { conversationId: helmxTarget.id, text: 'from session', origin: 'human', wait: true },
        1,
      )
      assert.equal(spoofHuman.status, 200)
      const spoofTrigger = await invokeRunActionTool(
        kernel,
        {
          actionId: 'core:conversations.send',
          input: { conversationId: helmxTarget.id, text: 'from run_action', origin: 'trigger', wait: true },
        },
        helmxCaller.id,
      )
      assert.equal(spoofTrigger.isError, undefined)
      // Direct HTTP without conversationId preserves explicit caller origin ('trigger').
      const directHttp = await postCoreAction(kernel, 'conversations', 'send', {
        conversationId: helmxTarget.id,
        text: 'from direct http',
        origin: 'trigger',
        wait: true,
      })
      assert.equal(directHttp.status, 200)
      assert.deepEqual(observedOrigins, ['agent', 'agent', 'trigger'])
    } finally {
      await kernel.close()
    }
  })

  it('core:profiles, core:models, core:nodes, core:plugins, core:asks, and core:skills end-to-end + secret/scope enforcement', async () => {
    const dir = join(root, 'all-domains')
    const kernel = await openRuntime(dir)
    try {
      // ---- core:profiles ----
      const createdProfile = await postCoreAction(kernel, 'profiles', 'create', {
        id: 'reviewer',
        name: 'Reviewer',
        cwd: dir,
        restrictToCwd: true,
        system: 'You review code carefully.',
      })
      assert.equal(createdProfile.status, 200)
      assert.equal(createdProfile.body.id, 'reviewer')
      assert.equal(createdProfile.body.restrictToCwd, true)
      assert.equal(createdProfile.body.system, 'You review code carefully.')

      // Reject managedByPlugin spoofing on create.
      const spoofManaged = await postCoreAction(kernel, 'profiles', 'create', {
        id: 'spoofed',
        managedByPlugin: 'builtin:mentions',
      })
      assert.equal(spoofManaged.status, 403)
      assert.equal(spoofManaged.code, 'profile_managed_by_plugin')

      // Partial update preserves untouched fields (cwd, restrictToCwd, system).
      const updatedProfile = await postCoreAction(kernel, 'profiles', 'update', {
        id: 'reviewer',
        name: 'Senior Reviewer',
      })
      assert.equal(updatedProfile.status, 200)
      assert.equal(updatedProfile.body.name, 'Senior Reviewer')
      assert.equal(updatedProfile.body.cwd, dir)
      assert.equal(updatedProfile.body.restrictToCwd, true)
      assert.equal(updatedProfile.body.system, 'You review code carefully.')

      // Plugin-managed profile preserves managedByPlugin on update, rejects modifying it, and blocks delete.
      await kernel.profiles.save({
        id: 'managed-role',
        name: 'Managed',
        managedByPlugin: 'builtin:demo',
      })
      const keepManaged = await postCoreAction(kernel, 'profiles', 'update', {
        id: 'managed-role',
        name: 'Managed Renamed',
      })
      assert.equal(keepManaged.status, 200)
      assert.equal(keepManaged.body.managedByPlugin, 'builtin:demo')

      const tamperManaged = await postCoreAction(kernel, 'profiles', 'update', {
        id: 'managed-role',
        managedByPlugin: 'other:plugin',
      })
      assert.equal(tamperManaged.status, 403)
      assert.equal(tamperManaged.code, 'profile_managed_by_plugin')

      const deleteManaged = await postCoreAction(kernel, 'profiles', 'delete', { id: 'managed-role' })
      assert.equal(deleteManaged.status, 403)
      assert.equal(deleteManaged.code, 'profile_managed_by_plugin')

      const profileList = await postCoreAction(kernel, 'profiles', 'list', {})
      assert.equal(profileList.status, 200)
      assert.ok((profileList.body as Array<{ id: string }>).some((p) => p.id === 'reviewer'))

      const profileGet = await postCoreAction(kernel, 'profiles', 'get', { id: 'reviewer' })
      assert.equal(profileGet.status, 200)
      assert.equal(profileGet.body.name, 'Senior Reviewer')

      const deleteProfile = await postCoreAction(kernel, 'profiles', 'delete', { id: 'reviewer' })
      assert.equal(deleteProfile.status, 200)
      assert.deepEqual(deleteProfile.body, { ok: true })

      // ---- core:models ----
      const secretApiKey = 'sk-super-secret-provider-key-9999'
      await kernel.credentials.set('openai', secretApiKey)
      kernel.stash.addRedaction(secretApiKey)

      const modelsList = await postCoreAction(kernel, 'models', 'list', {})
      assert.equal(modelsList.status, 200)
      assert.ok(Array.isArray(modelsList.body.models))

      const filteredModels = await postCoreAction(kernel, 'models', 'list', { q: 'faux' })
      assert.equal(filteredModels.status, 200)
      assert.ok((filteredModels.body.models as Array<{ provider: string }>).length >= 1)
      assert.ok(
        (filteredModels.body.models as Array<{ provider: string; modelId: string }>).every((m) =>
          `${m.provider}/${m.modelId}`.toLowerCase().includes('faux'),
        ),
      )
      const noModels = await postCoreAction(kernel, 'models', 'list', { q: 'nonexistent-model-xyz' })
      assert.equal(noModels.status, 200)
      assert.deepEqual(noModels.body.models, [])
      assert.deepEqual(noModels.body.thinkingLevels, {})

      const providersRes = await postCoreAction(kernel, 'models', 'providers', {})
      assert.equal(providersRes.status, 200)
      assert.ok(Array.isArray(providersRes.body))
      assert.equal(JSON.stringify(providersRes.body).includes(secretApiKey), false)

      const setDefault = await postCoreAction(kernel, 'models', 'default', {
        model: 'faux/faux-1',
        thinkingLevel: 'low',
      })
      assert.equal(setDefault.status, 200)
      assert.equal(setDefault.body.ok, true)
      assert.equal(setDefault.body.defaultModel, 'faux/faux-1')
      assert.equal(setDefault.body.defaultThinkingLevel, 'low')

      const setFilter = await postCoreAction(kernel, 'models', 'filter', {
        provider: 'faux',
        disabledModels: ['faux-2'],
      })
      assert.equal(setFilter.status, 200)
      assert.equal(setFilter.body.ok, true)

      const clearFilter = await postCoreAction(kernel, 'models', 'filter', {
        provider: 'faux',
        disabledModels: [],
      })
      assert.equal(clearFilter.status, 200)

      // External test Models rejects refresh with 400 runtime_provider_unsupported (real ModelRegistry dispatch).
      const refreshRes = await postCoreAction(kernel, 'models', 'refresh', { force: true })
      assert.equal(refreshRes.status, 400)
      assert.equal(refreshRes.code, 'runtime_provider_unsupported')

      // ---- core:nodes + host-governance scope ----
      const subagentConv = await kernel.conversations.createConversation({
        title: 'subagent',
        parentConversationId: 1,
        ownedBy: 'human',
      })
      const helmxConv = await kernel.conversations.createConversation({
        title: 'bg-helmx',
        ownedBy: 'helmx',
      })

      const nodesList = await postCoreAction(kernel, 'nodes', 'list', {})
      assert.equal(nodesList.status, 200)
      assert.ok((nodesList.body as Array<{ id: string }>).some((n) => n.id === 'local'))

      const forwardsList = await postCoreAction(kernel, 'nodes', 'forwards', {})
      assert.equal(forwardsList.status, 200)
      assert.deepEqual(forwardsList.body, [])

      const forwardInspectMissing = await postCoreAction(kernel, 'nodes', 'forward_inspect', {
        id: 'fwd-11111111-2222-3333-4444-555555555555',
      })
      assert.equal(forwardInspectMissing.status, 404)

      // upgrade_check defaults to current conversation's nodeId ('local') when omitted -> 400 cannot_upgrade_local.
      const upgradeCheckLocal = await postCoreAction(kernel, 'nodes', 'upgrade_check', {}, 1)
      assert.equal(upgradeCheckLocal.status, 400)
      assert.equal(upgradeCheckLocal.code, 'cannot_upgrade_local')

      // Subagent & helmx sessions have parity on core:nodes.* (no conversation_scope_violation; missing target returns 404/domain error).
      for (const callerConvId of [subagentConv.id, helmxConv.id]) {
        for (const [actionId, payload] of [
          ['remove', { id: 'node-1' }],
          ['upgrade', { id: 'node-1' }],
          ['forward_stop', { id: 'fwd-11111111-2222-3333-4444-555555555555' }],
        ] as const) {
          const res = await postCoreAction(kernel, 'nodes', actionId, payload, callerConvId)
          assert.notEqual(res.status, 403, `core:nodes.${actionId} must not be scope-blocked for conv #${callerConvId}`)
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

      const cfgGet = await postCoreAction(kernel, 'plugins', 'config_get', { id: 'test:secret-cfg' }, 1)
      assert.equal(cfgGet.status, 200)
      assert.equal(cfgGet.body.values.apiToken, '******', 'secret config field must be masked')
      assert.equal(cfgGet.body.values.mode, 'fast')
      assert.equal(JSON.stringify(cfgGet.body).includes(secretCfgValue), false)

      const pluginDoc = await postCoreAction(
        kernel,
        'plugins',
        'doc',
        { pluginId: 'test:secret-cfg', name: 'status' },
        1,
      )
      assert.equal(pluginDoc.status, 200)
      assert.deepEqual(pluginDoc.body.value, { ready: true })

      const pluginManifest = await postCoreAction(kernel, 'plugins', 'manifest', { id: 'test:secret-cfg' }, 1)
      assert.equal(pluginManifest.status, 200)
      assert.equal(pluginManifest.body.id, 'test:secret-cfg')

      const allManifests = await postCoreAction(kernel, 'plugins', 'manifest', {}, 1)
      assert.equal(allManifests.status, 200)
      assert.ok(Array.isArray(allManifests.body))
      assert.equal((allManifests.body as Array<{ id: string }>).some((m) => m.id.startsWith('core:')), false)

      const pluginList = await postCoreAction(kernel, 'plugins', 'list', {}, 1)
      assert.equal(pluginList.status, 200)
      assert.ok((pluginList.body as Array<{ id: string }>).some((p) => p.id === 'test:secret-cfg'))
      assert.equal((pluginList.body as Array<{ id: string }>).some((p) => p.id.startsWith('core:')), false)

      // core:plugins.doctor validates relative path with assertDoctorTargetDir -> 400 validation_error.
      const doctorBadPath = await postCoreAction(kernel, 'plugins', 'doctor', { target: './relative-dir' }, 1)
      assert.equal(doctorBadPath.status, 400)
      assert.equal(doctorBadPath.code, 'validation_error')

      // Plugin mutations succeed from subagent, helmx, and top-level human #1 sessions alike.
      for (const callerConvId of [subagentConv.id, helmxConv.id, 1]) {
        const cfgSetOk = await postCoreAction(
          kernel,
          'plugins',
          'config_set',
          { id: 'test:secret-cfg', values: { mode: `turbo-${callerConvId}` } },
          callerConvId,
        )
        assert.equal(cfgSetOk.status, 200, `core:plugins.config_set must succeed for conv #${callerConvId}`)
        assert.equal(kernel.plugins.getConfig('test:secret-cfg').mode, `turbo-${callerConvId}`)
      }

      const disableOk = await postCoreAction(kernel, 'plugins', 'disable', { id: 'test:secret-cfg' }, helmxConv.id)
      assert.equal(disableOk.status, 200)
      assert.equal(kernel.plugins.get('test:secret-cfg')?.enabled, false)

      const enableOk = await postCoreAction(kernel, 'plugins', 'enable', { id: 'test:secret-cfg' }, subagentConv.id)
      assert.equal(enableOk.status, 200)
      assert.equal(kernel.plugins.get('test:secret-cfg')?.enabled, true)

      const rescanOk = await postCoreAction(kernel, 'plugins', 'rescan', {}, helmxConv.id)
      assert.equal(rescanOk.status, 200)
      assert.ok(Array.isArray(rescanOk.body.registered))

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

      const asksList = await postCoreAction(kernel, 'asks', 'list', { conversationId: 1, status: 'pending' }, 1)
      assert.equal(asksList.status, 200)
      assert.equal(asksList.body.length, 2)

      const httpPending1 = await apiCall(kernel, 'GET', '/api/asks?conversationId=1&status=pending')
      assert.equal(httpPending1.status, 200)
      assert.deepEqual(
        (httpPending1.body as Array<{ id: string }>).map((a) => a.id),
        ['ask-answer-test', 'ask-cancel-test'],
      )
      const httpOtherConv = await apiCall(kernel, 'GET', `/api/asks?conversationId=${subagentConv.id}&status=pending`)
      assert.equal(httpOtherConv.status, 200)
      assert.deepEqual(httpOtherConv.body, [])

      // Self-approval guard: conversation #1 MUST NOT answer its own pending ask (409 self_mutation_forbidden).
      const selfAnswerAction = await postCoreAction(
        kernel,
        'asks',
        'answer',
        { id: 'ask-answer-test', answers: { ok: 'yes' } },
        1,
      )
      assert.equal(selfAnswerAction.status, 409)
      assert.equal(selfAnswerAction.code, 'self_mutation_forbidden')

      const selfAnswerFromTool = await invokeRunActionTool(
        kernel,
        { actionId: 'core:asks.answer', input: { id: 'ask-answer-test', answers: { ok: 'yes' } } },
        1,
      )
      assert.equal(selfAnswerFromTool.isError, true)
      assert.match(selfAnswerFromTool.text, /cannot invoke core:asks\.answer on itself/i)

      // Cross-conversation approval from another session (helmxConv) honors expectedStateSeq CAS and succeeds!
      const staleCrossAnswer = await postCoreAction(
        kernel,
        'asks',
        'answer',
        { id: 'ask-answer-test', answers: { ok: 'true' }, expectedStateSeq: 999_999 },
        helmxConv.id,
      )
      assert.equal(staleCrossAnswer.status, 409)
      assert.equal(staleCrossAnswer.code, 'ask_state_conflict')

      const crossAnswerOk = await postCoreAction(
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
      assert.equal(crossAnswerOk.status, 200)
      const ask1Result = await askPromise1
      assert.equal(ask1Result.status, 'answered')
      assert.equal(ask1Result.answers.ok, 'true')

      // core:asks.cancel succeeds from helmx / subagent / human sessions alike.
      const cancelOk = await postCoreAction(kernel, 'asks', 'cancel', { id: 'ask-cancel-test' }, helmxConv.id)
      assert.equal(cancelOk.status, 200)
      const ask2Result = await askPromise2
      assert.equal(ask2Result.status, 'cancelled')

      const httpAnswered = await apiCall(kernel, 'GET', '/api/asks?conversationId=1&status=answered')
      assert.equal(httpAnswered.status, 200)
      assert.deepEqual(
        (httpAnswered.body as Array<{ id: string }>).map((a) => a.id),
        ['ask-answer-test'],
      )
      const httpCancelled = await apiCall(kernel, 'GET', '/api/asks?status=cancelled')
      assert.equal(httpCancelled.status, 200)
      assert.deepEqual(
        (httpCancelled.body as Array<{ id: string }>).map((a) => a.id),
        ['ask-cancel-test'],
      )

      // Answer copy semantics keep each transport's historical behavior for an own `__proto__` answer key:
      // the action's spread copy forwards every own key and the service rejects the unknown field, while the
      // HTTP route's object-assignment clone drops it (self-approval guard and CAS stay in the shared command).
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
        (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && /unknown answer field/.test(err.message),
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

      // Allowed from conversation context (both human #1 and helmx/subagent sessions).
      for (const callerConvId of [1, helmxConv.id]) {
        const listInSession = await postCoreAction(kernel, 'skills', 'list', {}, callerConvId)
        assert.equal(listInSession.status, 200)
        assert.ok((listInSession.body as Array<{ id: string }>).some((s) => s.id === 'demo-skill'))

        const catalogInSession = await postCoreAction(kernel, 'skills', 'catalog', { nodeId: 'local' }, callerConvId)
        assert.equal(catalogInSession.status, 200)
        assert.ok((catalogInSession.body.skills as Array<{ id: string }>).some((s) => s.id === 'demo-skill'))

        const readInSession = await postCoreAction(kernel, 'skills', 'read', { id: 'demo-skill' }, callerConvId)
        assert.equal(readInSession.status, 200)
        assert.match(readInSession.body.text, /Hello skill/)
      }

      // Allowed from direct HTTP (no conversationId); path traversal and missing nodeId checks rejected.
      const skillsList = await postCoreAction(kernel, 'skills', 'list', {})
      assert.equal(skillsList.status, 200)
      assert.ok((skillsList.body as Array<{ id: string }>).some((s) => s.id === 'demo-skill'))

      const skillsFiltered = await postCoreAction(kernel, 'skills', 'list', { q: 'demo skill' })
      assert.equal(skillsFiltered.status, 200)
      assert.deepEqual((skillsFiltered.body as Array<{ id: string }>).map((s) => s.id), ['demo-skill'])

      const skillsCatalog = await postCoreAction(kernel, 'skills', 'catalog', { nodeId: 'local' })
      assert.equal(skillsCatalog.status, 200)
      assert.equal(skillsCatalog.body.nodeId, 'local')
      assert.ok((skillsCatalog.body.skills as Array<{ id: string }>).some((s) => s.id === 'demo-skill'))

      const skillsCatalogFiltered = await postCoreAction(kernel, 'skills', 'catalog', {
        nodeId: 'local',
        q: 'demo-skill',
      })
      assert.equal(skillsCatalogFiltered.status, 200)
      assert.deepEqual((skillsCatalogFiltered.body.skills as Array<{ id: string }>).map((s) => s.id), ['demo-skill'])

      const badCatalog = await postCoreAction(kernel, 'skills', 'catalog', { nodeId: '  ' })
      assert.equal(badCatalog.status, 400)
      assert.equal(badCatalog.code, 'validation_error')

      const skillRead = await postCoreAction(kernel, 'skills', 'read', { id: 'demo-skill' })
      assert.equal(skillRead.status, 200)
      assert.match(skillRead.body.text, /Hello skill/)

      const skillReadScoped = await postCoreAction(kernel, 'skills', 'read', { id: 'demo-skill', nodeId: 'local' })
      assert.equal(skillReadScoped.status, 200)
      assert.match(skillReadScoped.body.text, /Hello skill/)

      const cwdWithoutNode = await postCoreAction(kernel, 'skills', 'read', { id: 'demo-skill', cwd: '/x' })
      assert.equal(cwdWithoutNode.status, 400)
      assert.equal(cwdWithoutNode.code, 'validation_error')

      const skillTraversal = await postCoreAction(kernel, 'skills', 'read', {
        id: 'demo-skill',
        path: '../escape.txt',
      })
      assert.equal(skillTraversal.status, 400)
      assert.equal(skillTraversal.code, 'path_traversal')
    } finally {
      await kernel.close()
    }
  })

  it('enforces optional expectedStateSeq CAS on core:conversations.send/abort and closes mid-await state_seq TOCTOU races', async () => {
    const kernel = await openRuntime(join(root, 'conv-guarded-cas'))
    try {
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
      const casTarget = await kernel.conversations.createConversation({
        title: 'CAS Watermark Target',
        ownedBy: 'human',
      })

      // 1. Deterministic TOCTOU race on core:conversations.send:
      // Pause inside onInput hook, advance target stateChangeSeq via updateConversation, release ->
      // assertBeforeCommit must atomically reject with 409 state_seq_conflict without delivering the message.
      let enteredHook!: () => void
      const hookEntered = new Promise<void>((resolve) => {
        enteredHook = resolve
      })
      let releaseHook!: () => void
      const hookGate = new Promise<void>((resolve) => {
        releaseHook = resolve
      })
      await kernel.plugins.register({
        id: 'test:send-race-barrier',
        definePlugin: (ctx) => {
          ctx.hook.onInput(async (payload) => {
            if (payload.conversationId === sendRaceTarget.id) {
              enteredHook()
              await hookGate
            }
          })
        },
      })

      const sendSeqBefore = kernel.conversations.getConversation(sendRaceTarget.id).stateChangeSeq
      const sendRacePromise = postCoreAction(
        kernel,
        'conversations',
        'send',
        { conversationId: sendRaceTarget.id, text: 'race payload', expectedStateSeq: sendSeqBefore },
        helmxCaller.id,
      )
      await hookEntered
      await kernel.conversations.updateConversation(sendRaceTarget.id, { title: 'Advanced Mid-Send' })
      releaseHook()

      const sendRaceRes = await sendRacePromise
      assert.equal(sendRaceRes.status, 409)
      assert.equal(sendRaceRes.code, 'state_seq_conflict')
      const sendDetail = await kernel.conversations.getConversationDetail(sendRaceTarget.id)
      assert.equal(
        sendDetail.entries.some((e) => JSON.stringify(e).includes('race payload')),
        false,
        'rejected CAS send must not persist message',
      )

      // 2. Deterministic TOCTOU race on core:conversations.abort:
      // Pause at harness.conversation await point, advance stateChangeSeq, release ->
      // assertBeforeCommit must atomically reject with 409 state_seq_conflict.
      type ConversationFn = (id: never, ctx: unknown) => Promise<unknown>
      const harness = (kernel as unknown as { harness: { conversation: ConversationFn } }).harness
      const realConversation = harness.conversation.bind(harness) as ConversationFn
      let abortLookupEntered!: () => void
      const abortLookupPromise = new Promise<void>((resolve) => {
        abortLookupEntered = resolve
      })
      let releaseAbortLookup!: () => void
      const abortLookupGate = new Promise<void>((resolve) => {
        releaseAbortLookup = resolve
      })
      let interceptOnce = true
      harness.conversation = async (id, ctx) => {
        const conv = await realConversation(id, ctx)
        if (interceptOnce && (id as unknown as number) === abortRaceTarget.id) {
          interceptOnce = false
          abortLookupEntered()
          await abortLookupGate
        }
        return conv
      }

      const abortSeqBefore = kernel.conversations.getConversation(abortRaceTarget.id).stateChangeSeq
      const abortRacePromise = postCoreAction(
        kernel,
        'conversations',
        'abort',
        { conversationId: abortRaceTarget.id, expectedStateSeq: abortSeqBefore },
        helmxCaller.id,
      )
      await abortLookupPromise
      await kernel.conversations.updateConversation(abortRaceTarget.id, { title: 'Advanced Mid-Abort' })
      releaseAbortLookup()
      harness.conversation = realConversation

      const abortRaceRes = await abortRacePromise
      assert.equal(abortRaceRes.status, 409)
      assert.equal(abortRaceRes.code, 'state_seq_conflict')

      // 3. Stale expectedStateSeq rejects with 409 state_seq_conflict; exact expectedStateSeq succeeds on human target.
      const currentSeq = kernel.conversations.getConversation(casTarget.id).stateChangeSeq
      const staleSend = await postCoreAction(
        kernel,
        'conversations',
        'send',
        { conversationId: casTarget.id, text: 'stale', expectedStateSeq: currentSeq + 99 },
        helmxCaller.id,
      )
      assert.equal(staleSend.status, 409)
      assert.equal(staleSend.code, 'state_seq_conflict')

      const staleAbort = await postCoreAction(
        kernel,
        'conversations',
        'abort',
        { conversationId: casTarget.id, expectedStateSeq: currentSeq + 99 },
        helmxCaller.id,
      )
      assert.equal(staleAbort.status, 409)
      assert.equal(staleAbort.code, 'state_seq_conflict')

      // Error priority on a double fault (malformed body + stale CAS) keeps each transport's historical order:
      // the action runs the CAS pre-check first (409), the HTTP route validates the body first (400).
      const doubleFault = {
        conversationId: casTarget.id,
        text: 'x',
        modelScope: 'nextTurn',
        expectedStateSeq: currentSeq + 99,
      }
      const actionDoubleFault = await postCoreAction(kernel, 'conversations', 'send', doubleFault, helmxCaller.id)
      assert.equal(actionDoubleFault.status, 409)
      assert.equal(actionDoubleFault.code, 'state_seq_conflict')
      const httpDoubleFault = await apiCall(kernel, 'POST', `/api/conversations/${casTarget.id}/input`, {
        text: 'x',
        modelScope: 'nextTurn',
        expectedStateSeq: currentSeq + 99,
      })
      assert.equal(httpDoubleFault.status, 400)
      assert.equal(httpDoubleFault.code, 'validation_error')

      kernel.__faux.setResponses([fauxAssistantMessage('cas accepted')])
      const okSend = await postCoreAction(
        kernel,
        'conversations',
        'send',
        { conversationId: casTarget.id, text: 'fresh cas', expectedStateSeq: currentSeq, wait: true },
        helmxCaller.id,
      )
      assert.equal(okSend.status, 200)
      assert.match(okSend.body.text, /cas accepted/)

      const nextSeq = kernel.conversations.getConversation(casTarget.id).stateChangeSeq
      assert.ok(nextSeq > currentSeq)
      const okAbort = await postCoreAction(
        kernel,
        'conversations',
        'abort',
        { conversationId: casTarget.id, expectedStateSeq: nextSeq },
        helmxCaller.id,
      )
      assert.equal(okAbort.status, 200)
      assert.deepEqual(okAbort.body, { ok: true })

      // Direct HTTP explicit expectedStateSeq also enforces CAS honestly.
      const httpStaleAbort = await postCoreAction(kernel, 'conversations', 'abort', {
        conversationId: casTarget.id,
        expectedStateSeq: currentSeq,
      })
      assert.equal(httpStaleAbort.status, 409)
      assert.equal(httpStaleAbort.code, 'state_seq_conflict')
    } finally {
      await kernel.close()
    }
  })

  it('honors create defaults, fork source ownership inheritance, explicit ownedBy overrides, and forkedFrom lineage across all callers', async () => {
    const kernel = await openRuntime(join(root, 'conv-create-fork-ownership'))
    try {
      const helmxCaller = await kernel.conversations.createConversation({
        title: 'Helmx Caller',
        ownedBy: 'helmx',
      })
      const humanSource = await kernel.conversations.createConversation({
        title: 'Human Source',
        ownedBy: 'human',
      })
      const helmxSource = await kernel.conversations.createConversation({
        title: 'Helmx Source',
        ownedBy: 'helmx',
      })

      kernel.__faux.setResponses([
        fauxAssistantMessage('human history'),
        fauxAssistantMessage('helmx history'),
      ])
      await kernel.conversations.submitInput(humanSource.id, 'seed human')
      await kernel.conversations.waitForIdle(humanSource.id)
      await kernel.conversations.submitInput(helmxSource.id, 'seed helmx')
      await kernel.conversations.waitForIdle(helmxSource.id)

      // 1. Any caller creating a top-level conversation defaults to ownedBy:'human' and honors explicit 'human' or 'helmx'.
      const autoCreatedDefault = await postCoreAction(
        kernel,
        'conversations',
        'create',
        { title: 'Auto Created Default' },
        helmxCaller.id,
      )
      assert.equal(autoCreatedDefault.status, 200)
      assert.equal(autoCreatedDefault.body.ownedBy, 'human')
      assert.equal(kernel.ownership.getOwnership(autoCreatedDefault.body.id), 'human')

      const autoCreatedHuman = await postCoreAction(
        kernel,
        'conversations',
        'create',
        { title: 'Explicit Human', ownedBy: 'human' },
        helmxCaller.id,
      )
      assert.equal(autoCreatedHuman.status, 200)
      assert.equal(autoCreatedHuman.body.ownedBy, 'human')

      const autoCreatedHelmx = await postCoreAction(
        kernel,
        'conversations',
        'create',
        { title: 'Explicit Helmx', ownedBy: 'helmx' },
        helmxCaller.id,
      )
      assert.equal(autoCreatedHelmx.status, 200)
      assert.equal(autoCreatedHelmx.body.ownedBy, 'helmx')

      // Creating a child under a helmx parent inherits 'helmx' when ownedBy is omitted; explicit 'human' overrides.
      const underHelmxParent = await postCoreAction(kernel, 'conversations', 'create', {
        title: 'Child Under Helmx',
        parentConversationId: helmxSource.id,
      })
      assert.equal(underHelmxParent.status, 200)
      assert.equal(underHelmxParent.body.ownedBy, 'helmx')
      assert.equal(kernel.ownership.getOwnership(underHelmxParent.body.id), 'helmx')

      const explicitHumanUnderHelmx = await postCoreAction(kernel, 'conversations', 'create', {
        title: 'Explicit Human Under Helmx',
        parentConversationId: helmxSource.id,
        ownedBy: 'human',
      })
      assert.equal(explicitHumanUnderHelmx.status, 200)
      assert.equal(explicitHumanUnderHelmx.body.ownedBy, 'human')

      // 2. Forking inherits source ownership (human -> human peer-level with forkedFrom, helmx -> helmx with forkedFrom)
      // and honors explicit ownedBy override from both helmx callers and direct HTTP.
      const autoForkFromHuman = await postCoreAction(
        kernel,
        'conversations',
        'fork',
        { conversationId: humanSource.id, title: 'Fork From Human' },
        helmxCaller.id,
      )
      assert.equal(autoForkFromHuman.status, 200)
      assert.equal(autoForkFromHuman.body.ownedBy, 'human')
      assert.equal(autoForkFromHuman.body.parentConversationId, undefined)
      assert.equal(autoForkFromHuman.body.forkedFrom?.conversationId, humanSource.id)
      assert.equal(kernel.ownership.getOwnership(autoForkFromHuman.body.id), 'human')

      const autoForkFromHelmx = await postCoreAction(
        kernel,
        'conversations',
        'fork',
        { conversationId: helmxSource.id, title: 'Fork From Helmx' },
        helmxCaller.id,
      )
      assert.equal(autoForkFromHelmx.status, 200)
      assert.equal(autoForkFromHelmx.body.ownedBy, 'helmx')
      assert.equal(autoForkFromHelmx.body.parentConversationId, undefined)
      assert.equal(autoForkFromHelmx.body.forkedFrom?.conversationId, helmxSource.id)

      const autoForkPromotedHuman = await postCoreAction(
        kernel,
        'conversations',
        'fork',
        { conversationId: helmxSource.id, title: 'Promoted Fork', ownedBy: 'human' },
        helmxCaller.id,
      )
      assert.equal(autoForkPromotedHuman.status, 200)
      assert.equal(autoForkPromotedHuman.body.ownedBy, 'human')
      assert.equal(autoForkPromotedHuman.body.forkedFrom?.conversationId, helmxSource.id)

      const explicitHelmxFork = await postCoreAction(kernel, 'conversations', 'fork', {
        conversationId: humanSource.id,
        title: 'Explicit Helmx Fork',
        ownedBy: 'helmx',
      })
      assert.equal(explicitHelmxFork.status, 200)
      assert.equal(explicitHelmxFork.body.ownedBy, 'helmx')
      assert.equal(explicitHelmxFork.body.forkedFrom?.conversationId, humanSource.id)
    } finally {
      await kernel.close()
    }
  })

  it('closes mid-await expectedStateSeq CAS races across all core:conversations mutations', async () => {
    const dir = join(root, 'conv-guarded-races')
    const kernel = await openRuntime(dir)
    const harness = (kernel as unknown as {
      harness: {
        conversation: (id: never, ctx: unknown) => Promise<unknown>
        submission: (id: never, ctx: unknown) => Promise<unknown>
      }
    }).harness
    const realConversation = harness.conversation.bind(harness)
    const realSubmission = harness.submission.bind(harness)
    let pendingRelease: (() => void) | undefined
    const pauseNextConversationLookup = (targetId: number): { entered: Promise<void>; release: () => void } => {
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      let markEntered!: () => void
      const entered = new Promise<void>((resolve) => {
        markEntered = resolve
      })
      pendingRelease = release
      let armed = true
      harness.conversation = (id: never, ctx: unknown) => {
        if (!armed || Number(id) !== targetId) return realConversation(id, ctx)
        armed = false
        markEntered()
        return new Promise((resolve, reject) => {
          void gate.then(() => {
            void realConversation(id, ctx).then(resolve, reject)
          }, reject)
        })
      }
      return {
        entered,
        release: () => {
          harness.conversation = realConversation
          release()
        },
      }
    }

    try {
      const helmxCaller = await kernel.conversations.createConversation({
        title: 'Helmx Automation Caller',
        ownedBy: 'helmx',
      })
      const targetConv = await kernel.conversations.createConversation({
        title: 'CAS Check Target',
        ownedBy: 'human',
      })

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
        const staleRes = await postCoreAction(kernel, 'conversations', actionId, payload, helmxCaller.id)
        assert.equal(staleRes.status, 409, `stale expectedStateSeq on core:conversations.${actionId} must return 409`)
        assert.equal(staleRes.code, 'state_seq_conflict')
      }

      // 2. Deterministic mid-await stateChangeSeq bump race tests across send/continue/abort/update/reset/compact/delete.
      const raceOps: Array<{
        name: string
        actionId: string
        buildPayload: (convId: number, seq: number) => Record<string, unknown>
        verifyUntouched: (convId: number, seqAfterBump: number) => Promise<void> | void
      }> = [
        {
          name: 'send',
          actionId: 'send',
          buildPayload: (convId, seq) => ({ conversationId: convId, text: 'race inject', expectedStateSeq: seq }),
          verifyUntouched: async (convId) => {
            const detail = await kernel.conversations.getConversationDetail(convId, { limit: 20 })
            assert.equal(detail.entries.filter((e) => e.kind === 'helmx.input').length, 0)
          },
        },
        {
          name: 'continue',
          actionId: 'continue',
          buildPayload: (convId, seq) => ({ conversationId: convId, expectedStateSeq: seq }),
          verifyUntouched: (convId, seqAfterBump) => {
            assert.equal(kernel.conversations.getConversation(convId).stateChangeSeq, seqAfterBump)
          },
        },
        {
          name: 'update',
          actionId: 'update',
          buildPayload: (convId, seq) => ({ conversationId: convId, title: 'race overwrite', expectedStateSeq: seq }),
          verifyUntouched: (convId, seqAfterBump) => {
            assert.equal(kernel.conversations.getConversation(convId).title, '')
            assert.equal(kernel.conversations.getConversation(convId).stateChangeSeq, seqAfterBump)
          },
        },
        {
          name: 'abort',
          actionId: 'abort',
          buildPayload: (convId, seq) => ({ conversationId: convId, expectedStateSeq: seq }),
          verifyUntouched: (convId, seqAfterBump) => {
            assert.equal(kernel.conversations.getConversation(convId).stateChangeSeq, seqAfterBump)
          },
        },
        {
          name: 'reset',
          actionId: 'reset',
          buildPayload: (convId, seq) => ({ conversationId: convId, handoff: 'race wipe', expectedStateSeq: seq }),
          verifyUntouched: (convId, seqAfterBump) => {
            assert.equal(kernel.conversations.getConversation(convId).stateChangeSeq, seqAfterBump)
          },
        },
        {
          name: 'compact',
          actionId: 'compact',
          buildPayload: (convId, seq) => ({ conversationId: convId, instructions: 'race compact', expectedStateSeq: seq }),
          verifyUntouched: (convId, seqAfterBump) => {
            assert.equal(kernel.conversations.getConversation(convId).stateChangeSeq, seqAfterBump)
          },
        },
        {
          name: 'delete',
          actionId: 'delete',
          buildPayload: (convId, seq) => ({ conversationId: convId, expectedStateSeq: seq }),
          verifyUntouched: (convId, seqAfterBump) => {
            assert.equal(kernel.conversations.getConversation(convId).stateChangeSeq, seqAfterBump)
          },
        },
      ]

      for (const op of raceOps) {
        const target = await kernel.conversations.createConversation({ ownedBy: 'human' })
        const seqBefore = target.stateChangeSeq
        const barrier = pauseNextConversationLookup(target.id)
        const promise = postCoreAction(
          kernel,
          'conversations',
          op.actionId,
          op.buildPayload(target.id, seqBefore),
          helmxCaller.id,
        )
        await barrier.entered
        // Advance stateChangeSeq via pending AskDoc creation (no conversation-change lock contention).
        const raceAskId = `race-bump-${op.name}-${target.id}`
        const raceAsk = kernel.asks.createAsk({
          id: raceAskId,
          conversationId: target.id,
          title: 'Concurrent seq bump',
          fields: [{ name: 'ok', label: 'OK', type: 'confirm' }],
        })
        raceAsk.catch(() => {})
        await waitFor(() => kernel.conversations.getConversation(target.id).stateChangeSeq > seqBefore)
        const seqAfterBump = kernel.conversations.getConversation(target.id).stateChangeSeq
        assert.ok(seqAfterBump > seqBefore, 'concurrent AskDoc creation must advance stateChangeSeq')
        barrier.release()

        const res = await promise
        assert.equal(res.status, 409, `mid-await stateChangeSeq bump during core:conversations.${op.name} must return 409`)
        assert.equal(res.code, 'state_seq_conflict', `core:conversations.${op.name} must fail with state_seq_conflict`)
        await op.verifyUntouched(target.id, seqAfterBump)
        await kernel.asks.cancelAsk(raceAskId, 'cancelled')
      }

      // 3. Deterministic CAS race test for core:conversations.withdraw via harness.submission barrier.
      let releaseTurn!: () => void
      const turnGate = new Promise<void>((resolve) => {
        releaseTurn = resolve
      })
      const withdrawTarget = await kernel.conversations.createConversation({
        title: 'Withdraw Race Target',
        ownedBy: 'human',
      })
      kernel.__faux.setResponses([
        (async () => {
          await turnGate
          return fauxAssistantMessage('first turn ok')
        }) as never,
        fauxAssistantMessage('queued survives'),
      ])
      await kernel.conversations.submitInput(withdrawTarget.id, 'hold')
      await waitFor(() => kernel.conversations.getConversation(withdrawTarget.id).status === 'working')
      const queued = await kernel.conversations.submitInput(withdrawTarget.id, 'queued item', {
        whenBusy: 'followUp',
      })
      const seqBeforeWithdraw = kernel.conversations.getConversation(withdrawTarget.id).stateChangeSeq
      let releaseSub!: () => void
      const subGate = new Promise<void>((resolve) => {
        releaseSub = resolve
      })
      let markSubEntered!: () => void
      const subEntered = new Promise<void>((resolve) => {
        markSubEntered = resolve
      })
      let subArmed = true
      harness.submission = (id: never, ctx: unknown) => {
        if (!subArmed) return realSubmission(id, ctx)
        subArmed = false
        markSubEntered()
        return new Promise((resolve, reject) => {
          void subGate.then(() => {
            void realSubmission(id, ctx).then(resolve, reject)
          }, reject)
        })
      }
      try {
        const withdrawAttempt = postCoreAction(
          kernel,
          'conversations',
          'withdraw',
          {
            conversationId: withdrawTarget.id,
            submissionId: Number(queued.submissionId),
            expectedStateSeq: seqBeforeWithdraw,
          },
          helmxCaller.id,
        )
        await subEntered
        await kernel.conversations.updateConversation(withdrawTarget.id, { title: 'Withdraw Bumped' })
        harness.submission = realSubmission
        releaseSub()

        const withdrawRes = await withdrawAttempt
        assert.equal(withdrawRes.status, 409)
        assert.equal(withdrawRes.code, 'state_seq_conflict')
      } finally {
        harness.submission = realSubmission
        releaseSub()
        releaseTurn()
        await kernel.conversations.waitForIdle(withdrawTarget.id).catch(() => {})
      }
      assert.equal(await kernel.conversations.getLastAssistantText(withdrawTarget.id), 'queued survives')
    } finally {
      harness.conversation = realConversation
      harness.submission = realSubmission
      pendingRelease?.()
      await kernel.close()
    }
  })

  it('core:conversations mutations without expectedStateSeq forward an absent commit guard and succeed like unguarded calls', async () => {
    // `core-actions/conversation.ts` (and `runtime-host-backend`) may forward an explicit `undefined` guard, so
    // ConversationService must keep treating it exactly like an omitted argument.
    const dir = join(root, 'conv-absent-commit-guard')
    const kernel = await openRuntime(dir)
    const absentGuard = { assertBeforeCommit: undefined }
    try {
      const target = await kernel.conversations.createConversation({ title: 'absent guard', ownedBy: 'human' })
      const actions: Array<[string, Record<string, unknown>]> = [
        ['update', { conversationId: target.id, title: 'renamed without guard' }],
        ['runtime_model', { conversationId: target.id, model: 'faux/faux-1' }],
        ['reset', { conversationId: target.id }],
        ['abort', { conversationId: target.id }],
      ]
      for (const [actionId, payload] of actions) {
        const res = await postCoreAction(kernel, 'conversations', actionId, payload)
        assert.equal(res.status, 200, `core:conversations.${actionId} without expectedStateSeq must succeed: ${JSON.stringify(res.body)}`)
      }
      assert.equal(kernel.conversations.getConversation(target.id).title, 'renamed without guard')

      // Direct service calls with an explicit undefined guard behave like the omitted-argument form.
      await kernel.conversations.updateConversation(target.id, { title: 'direct absent guard' }, absentGuard)
      assert.equal(kernel.conversations.getConversation(target.id).title, 'direct absent guard')
      await kernel.conversations.setConversationRuntimeModel(target.id, null, absentGuard)
      await kernel.conversations.abortConversation(target.id, absentGuard)
      await kernel.conversations.deleteConversation(target.id, absentGuard)
      assert.equal(kernel.conversations.listConversations().some((c) => c.id === target.id), false)
    } finally {
      await kernel.close()
    }
  })

  it('single-source domain parity between HTTP routes, core:* actions, and kernel services', async () => {
    const dir = join(root, 'domain-single-source-parity')
    const kernel = await openRuntime(dir)
    try {
      // 1. Profile CRUD single source: disabled-model 409 preflight, model clearing + alignment, and default lock 403.
      await kernel.models.setDisabledModels('faux', ['faux-2'])
      const httpDisabledCreate = await apiCall(kernel, 'POST', '/api/profiles', {
        id: 'blocked-http',
        model: 'faux/faux-2',
      })
      const actionDisabledCreate = await postCoreAction(kernel, 'profiles', 'create', {
        id: 'blocked-action',
        model: 'faux/faux-2',
      })
      assert.equal(httpDisabledCreate.status, 409)
      assert.equal(httpDisabledCreate.code, 'model_disabled')
      assert.equal(actionDisabledCreate.status, 409)
      assert.equal(actionDisabledCreate.code, 'model_disabled')

      // Create an unbound profile, bind a conversation, then update profile model -> bound conversation aligns.
      const createdProf = await postCoreAction(kernel, 'profiles', 'create', {
        id: 'align-role',
        name: 'Align Role',
        model: 'faux/faux-1',
      })
      assert.equal(createdProf.status, 200)
      const boundConv = await kernel.conversations.createConversation({
        title: 'Bound To Align Role',
        profileId: 'align-role',
      })
      assert.equal(boundConv.model, 'faux/faux-1')
      // Attempt patching to disabled model -> 409 model_disabled.
      const actionDisabledUpdate = await postCoreAction(kernel, 'profiles', 'update', {
        id: 'align-role',
        model: 'faux/faux-2',
      })
      assert.equal(actionDisabledUpdate.status, 409)
      assert.equal(actionDisabledUpdate.code, 'model_disabled')
      await kernel.models.setDisabledModels('faux', [])
      const switchedProf = await postCoreAction(kernel, 'profiles', 'update', {
        id: 'align-role',
        model: 'faux/faux-2',
      })
      assert.equal(switchedProf.status, 200)
      assert.equal(kernel.conversations.getConversation(boundConv.id).model, 'faux/faux-2')

      // Default `assistant` profile deletion returns structured 403 profile_default_locked when unbound.
      await kernel.conversations.updateConversation(1, { profileId: 'align-role' })
      const httpDelDefault = await apiCall(kernel, 'DELETE', '/api/profiles/assistant')
      const actionDelDefault = await postCoreAction(kernel, 'profiles', 'delete', { id: 'assistant' })
      assert.equal(httpDelDefault.status, 403)
      assert.equal(httpDelDefault.code, 'profile_default_locked')
      assert.equal(actionDelDefault.status, 403)
      assert.equal(actionDelDefault.code, 'profile_default_locked')

      // 2. Model defaults single source: cross-field validation & snapshot parity across HTTP, action, and ModelRegistry.
      for (const badBody of [
        { modelThinking: 'faux/faux-1' },
        { modelThinkingLevel: 'high' },
        {
          modelThinking: 'faux/faux-1',
          modelThinkingLevel: 'high',
          modelThinkingLevels: { 'faux/faux-1': 'low' },
        },
      ]) {
        const httpBad = await apiCall(kernel, 'PUT', '/api/models/default', badBody)
        const actionBad = await postCoreAction(kernel, 'models', 'default', badBody)
        assert.equal(httpBad.status, 400)
        assert.equal(httpBad.code, 'validation_error')
        assert.equal(actionBad.status, 400)
        assert.equal(actionBad.code, 'validation_error')
        // HTTP and the action already share `updateModelDefaults`; the helper is the single validation point.
        await assert.rejects(
          () => updateModelDefaults(kernel.models, badBody),
          (err: unknown) => err instanceof HelmxError && err.status === 400 && err.code === 'validation_error',
        )
      }
      const actionSetDefaults = await postCoreAction(kernel, 'models', 'default', {
        model: 'faux/faux-1',
        modelThinking: 'faux/faux-1',
        modelThinkingLevel: 'medium',
      })
      assert.equal(actionSetDefaults.status, 200)
      const httpGetDefaults = await apiCall(kernel, 'GET', '/api/models/default')
      const actionGetDefaults = await postCoreAction(kernel, 'models', 'default_get', {})
      const directDefaults = await getModelDefaults(kernel.models)
      assert.equal(httpGetDefaults.status, 200)
      assert.equal(actionGetDefaults.status, 200)
      assert.deepEqual(httpGetDefaults.body, directDefaults)
      assert.deepEqual(actionGetDefaults.body, directDefaults)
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
      await kernel.plugins.setConfig('test:parity-cfg', {
        token: 'super-secret-token',
        note: `ref ${leakedCred}`,
      })
      const httpCfg = await apiCall(kernel, 'GET', '/api/plugins/test%3Aparity-cfg/config')
      const actionCfg = await postCoreAction(kernel, 'plugins', 'config_get', { id: 'test:parity-cfg' })
      assert.equal(httpCfg.status, 200)
      assert.equal(actionCfg.status, 200)
      assert.deepEqual(httpCfg.body, actionCfg.body)
      assert.equal(httpCfg.body.values.token, '******')
      assert.equal(httpCfg.body.values.emptySecret, '')
      assert.equal(httpCfg.body.values.unsetSecret, undefined)
      assert.equal(httpCfg.body.sources.unsetSecret, 'unset')
      assert.equal(JSON.stringify(httpCfg.body).includes(leakedCred), false)

      for (const badDoctor of [
        {},
        { path: './relative-plugin' },
        { path: '/abs/plugin', id: 'test:parity-cfg' },
      ]) {
        const httpDoc = await apiCall(kernel, 'POST', '/api/plugins/doctor', badDoctor)
        const actionDoc = await postCoreAction(kernel, 'plugins', 'doctor', badDoctor)
        assert.equal(httpDoc.status, 400)
        assert.equal(httpDoc.code, 'validation_error')
        assert.equal(actionDoc.status, 400)
        assert.equal(actionDoc.code, 'validation_error')
      }

      // 4. Conversation search validation single source across HTTP, core:conversations.search, and ConversationService.
      for (const emptyQuery of ['', '   ', '\u0000']) {
        const httpEmpty = await apiCall(kernel, 'GET', `/api/search?q=${encodeURIComponent(emptyQuery)}`)
        assert.equal(httpEmpty.status, 400)
        assert.equal(httpEmpty.code, 'validation_error')
        await assert.rejects(
          () => kernel.conversations.search(emptyQuery),
          (err: unknown) => err instanceof HelmxError && err.status === 400 && err.code === 'validation_error',
        )
      }
      const actionNulSearch = await postCoreAction(kernel, 'conversations', 'search', { q: '\u0000' })
      assert.equal(actionNulSearch.status, 400)
      assert.equal(actionNulSearch.code, 'validation_error')

      // 5. core:conversations.get supports turns (1..50), view ('full' | 'compact'), and enforces limit + turns mutual exclusion in its JSON Schema and HTTP boundary.
      const getManifest = kernel.plugins
        .listActions()
        .find((m) => m.pluginId === 'core:conversations' && m.id === 'get')
      assert.ok(getManifest !== undefined)
      assertSchemaCompilable(getManifest.inputSchema)
      validateOrThrow(getManifest.inputSchema, { conversationId: 1 }, 'core:conversations.get')
      validateOrThrow(getManifest.inputSchema, { conversationId: 1, limit: 10 }, 'core:conversations.get')
      validateOrThrow(getManifest.inputSchema, { conversationId: 1, turns: 2 }, 'core:conversations.get')
      validateOrThrow(getManifest.inputSchema, { conversationId: 1, limit: 10, view: 'compact' }, 'core:conversations.get')
      assert.throws(
        () => validateOrThrow(getManifest.inputSchema, { conversationId: 1, limit: 10, turns: 2 }, 'core:conversations.get'),
        (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
      )
      assert.throws(
        () => validateOrThrow(getManifest.inputSchema, { conversationId: 1, view: 'raw' }, 'core:conversations.get'),
        (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
      )

      const getByTurns = await postCoreAction(kernel, 'conversations', 'get', {
        conversationId: 1,
        turns: 2,
      })
      assert.equal(getByTurns.status, 200)
      const getCompact = await postCoreAction(kernel, 'conversations', 'get', {
        conversationId: 1,
        limit: 10,
        view: 'compact',
      })
      assert.equal(getCompact.status, 200)
      const httpCompact = await apiCall(kernel, 'GET', '/api/conversations/1?limit=10&view=compact')
      assert.equal(httpCompact.status, 200)
      const getBadView = await postCoreAction(kernel, 'conversations', 'get', {
        conversationId: 1,
        view: 'bogus',
      })
      assert.equal(getBadView.status, 400)
      assert.equal(getBadView.code, 'validation_error')
      const getConflict = await postCoreAction(kernel, 'conversations', 'get', {
        conversationId: 1,
        limit: 10,
        turns: 2,
      })
      assert.equal(getConflict.status, 400)
      assert.equal(getConflict.code, 'validation_error')

      // 6. core:conversations.artifacts_list enumerates artifact metadata cleanly (also accessible from helmx-owned recall).
      const art = await kernel.services.artifacts.writeUploaded(1, {
        name: 'timeline-note.txt',
        bytes: Buffer.from('hello artifact', 'utf8'),
        mimeType: 'text/plain',
      })
      const artListAction = await postCoreAction(kernel, 'conversations', 'artifacts_list', { conversationId: 1 })
      const artListHttp = await apiCall(kernel, 'GET', '/api/conversations/1/artifacts')
      assert.equal(artListAction.status, 200)
      assert.equal(artListHttp.status, 200)
      assert.deepEqual(artListAction.body, artListHttp.body)
      assert.ok((artListAction.body as Array<{ id: string }>).some((item) => item.id === art.id))
      const helmxSession = await kernel.conversations.createConversation({ title: 'watchdog-recall', ownedBy: 'helmx' })
      const recallArts = await kernel.plugins.invokeAction(
        'core:conversations',
        'artifacts_list',
        { conversationId: 1 },
        { conversationId: helmxSession.id },
        { surface: 'run_action' },
      )
      assert.ok((recallArts as Array<{ id: string }>).some((item) => item.id === art.id))
    } finally {
      await kernel.close()
    }
  })

  it('core:conversations mutations keep their shared target request schema, registration order, CLI mapping, prompt hiding and output schemas', async () => {
    const kernel = await openRuntime(join(root, 'mutation-manifests'))
    try {
      const manifests = kernel.plugins.listActions().filter((m) => m.pluginId === 'core:conversations')
      assert.deepEqual(
        manifests.map((m) => m.id),
        [
          'search',
          'list',
          'get',
          'entry',
          'create',
          'update',
          'runtime_model',
          'send',
          'continue',
          'withdraw',
          'promote',
          'abort',
          'reset',
          'compact',
          'fork',
          'delete',
          'bulk_delete',
          'artifacts_list',
          'grep',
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
      const objectOutput: JsonSchema = { type: 'object' }
      const expectations: Record<
        string,
        {
          cli: string[]
          outputSchema: JsonSchema
          /** Required request fields: the target id first, then the domain body's own required fields. */
          required: string[]
          /** Control properties declared between the target id and the CAS watermark. */
          controls?: Record<string, JsonSchema>
          /** Minimal valid body for the domain request (target fields added by the test). */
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
          outputSchema: {
            type: 'object',
            properties: { submissionId: { type: 'string' } },
            required: ['submissionId'],
            additionalProperties: true,
          },
          required: ['conversationId', 'text'],
          controls: { wait: { type: 'boolean' } },
          body: { text: 'hello' },
        },
        continue: {
          cli: ['conversations', 'continue'],
          outputSchema: {
            type: 'object',
            properties: { submissionId: { type: 'string' } },
            required: ['submissionId'],
            additionalProperties: true,
          },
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
          `${label} declares the target id, its controls and the CAS watermark first`,
        )
        for (const [key, schema] of Object.entries(expected.controls ?? {})) {
          assert.deepEqual(properties[key], schema, `${label} ${key}`)
        }
        if (actionId === 'abort' || actionId === 'delete') {
          assert.deepEqual(
            properties,
            { conversationId: safePositiveInt, expectedStateSeq: safeNonNegativeInt },
            `${label} carries no body`,
          )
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
    } finally {
      await kernel.close()
    }
  })

  it('core:plugins & core:skills preserve exact registration order, exclude install/update/remove, and expose doctor target', async () => {
    const kernel = await openRuntime(join(root, 'plugins-skills-manifests'))
    try {
      const pluginActions = kernel.plugins.listActions().filter((m) => m.pluginId === 'core:plugins')
      assert.deepEqual(
        pluginActions.map((m) => m.id),
        ['list', 'config_catalog', 'manifest', 'doc', 'config_get', 'doctor', 'config_set', 'enable', 'disable', 'reload', 'rescan'],
      )
      for (const excluded of ['install', 'update', 'remove']) {
        assert.equal(pluginActions.some((m) => m.id === excluded), false, `core:plugins.${excluded} must not exist`)
      }
      const doctorManifest = pluginActions.find((m) => m.id === 'doctor')!
      assert.ok((doctorManifest.inputSchema.properties as Record<string, unknown>)['target'])
      const manifestOp = pluginActions.find((m) => m.id === 'manifest')!
      assert.equal(manifestOp.inputSchema.required, undefined)

      const skillActions = kernel.plugins.listActions().filter((m) => m.pluginId === 'core:skills')
      assert.deepEqual(skillActions.map((m) => m.id), [
        'list',
        'catalog',
        'read',
        'save',
        'delete',
      ])
      for (const action of skillActions) {
        assert.equal(action.scope, undefined)
      }
    } finally {
      await kernel.close()
    }
  })

  it('conversations.runtime_model & conversations.bulk_delete enforce parity, self-delete, ask_pending, and CAS invariants', async () => {
    const kernel = await openRuntime(join(root, 'runtime-model-and-bulk-delete'))
    try {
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

      // 1. PUT /api/conversations/:id/runtime-model sets & clears transient override without advancing stateChangeSeq
      const seqBefore = kernel.conversations.getConversation(humanTarget.id).stateChangeSeq
      const setHttp = await apiCall(kernel, 'PUT', `/api/conversations/${humanTarget.id}/runtime-model`, {
        model: 'faux/faux-1',
        resetOnRunEnd: true,
      })
      assert.equal(setHttp.status, 200)
      assert.equal(setHttp.body.runtimeModelOverride, true)
      assert.equal(setHttp.body.stateChangeSeq, seqBefore)

      const clearHttp = await apiCall(kernel, 'PUT', `/api/conversations/${humanTarget.id}/runtime-model`, {
        clear: true,
      })
      assert.equal(clearHttp.status, 200)
      assert.equal(clearHttp.body.runtimeModelOverride, undefined)
      assert.equal(clearHttp.body.stateChangeSeq, seqBefore)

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
      const whileAskHttp = await apiCall(kernel, 'PUT', `/api/conversations/${humanTarget.id}/runtime-model`, {
        model: 'faux/faux-1',
      })
      assert.equal(whileAskHttp.status, 409)
      assert.equal(whileAskHttp.code, 'ask_pending')
      const whileAskAction = await postCoreAction(kernel, 'conversations', 'runtime_model', {
        conversationId: humanTarget.id,
        model: 'faux/faux-1',
      })
      assert.equal(whileAskAction.status, 409)
      assert.equal(whileAskAction.code, 'ask_pending')
      await kernel.asks.cancelAsk('ask-rt-model-1', 'cancelled')
      await askPromise

      // 3. Full parity on runtime_model (helmx caller & process token succeed on humanTarget) + optional expectedStateSeq CAS
      const helmxToHuman = await postCoreAction(
        kernel,
        'conversations',
        'runtime_model',
        { conversationId: humanTarget.id, model: 'faux/faux-1' },
        helmxCaller.id,
      )
      assert.equal(helmxToHuman.status, 200)
      assert.equal(helmxToHuman.body.runtimeModelOverride, true)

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

      const helmxToHelmx = await postCoreAction(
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
      assert.equal(helmxToHelmx.status, 200)
      assert.equal(helmxToHelmx.body.runtimeModelOverride, true)

      const staleSeq = await postCoreAction(
        kernel,
        'conversations',
        'runtime_model',
        {
          conversationId: helmxTargetA.id,
          clear: true,
          expectedStateSeq: 9999,
        },
        helmxCaller.id,
      )
      assert.equal(staleSeq.status, 409)
      assert.equal(staleSeq.code, 'state_seq_conflict')

      // 4. core:conversations.bulk_delete: self-delete guard aborts BEFORE deleting any item
      const selfBulk = await postCoreAction(
        kernel,
        'conversations',
        'bulk_delete',
        { ids: [helmxTargetA.id, 1] },
        1,
      )
      assert.equal(selfBulk.status, 409)
      assert.equal(selfBulk.code, 'self_mutation_forbidden')
      assert.ok(kernel.conversations.getConversation(helmxTargetA.id), 'self-delete abort must not delete earlier batch items')

      const helmxSelfBulk = await postCoreAction(
        kernel,
        'conversations',
        'bulk_delete',
        { ids: [helmxTargetA.id, helmxCaller.id] },
        helmxCaller.id,
      )
      assert.equal(helmxSelfBulk.status, 409)
      assert.equal(helmxSelfBulk.code, 'self_mutation_forbidden')
      assert.ok(kernel.conversations.getConversation(helmxTargetA.id))

      // 5. helmx caller bulk-deleting human targets, helmx targets, parent-with-human-child, and missing id succeeds
      const helmxBulkOk = await postCoreAction(
        kernel,
        'conversations',
        'bulk_delete',
        { ids: [helmxTargetA.id, humanTarget.id, helmxParentWithHumanChild.id, helmxTargetB.id, 999999] },
        helmxCaller.id,
      )
      assert.equal(helmxBulkOk.status, 200)
      assert.deepEqual(helmxBulkOk.body.deleted, [
        helmxTargetA.id,
        humanTarget.id,
        helmxParentWithHumanChild.id,
        helmxTargetB.id,
      ])
      assert.equal(helmxBulkOk.body.failures.length, 1)
      assert.equal(helmxBulkOk.body.failures[0].id, 999999)
      assert.equal(helmxBulkOk.body.failures[0].code, 'not_found')
    } finally {
      await kernel.close()
    }
  })

  it('skills.save & skills.delete work across all sessions and process tokens while preserving managed/external protections', async () => {
    const kernel = await openRuntime(join(root, 'skills-crud-governance'))
    try {
      const childConv = await kernel.conversations.createConversation({
        title: 'child-subagent',
        parentConversationId: 1,
        ownedBy: 'human',
      })
      const helmxConv = await kernel.conversations.createConversation({
        title: 'helmx-top',
        ownedBy: 'helmx',
      })

      const skillPayload = {
        id: 'ops-playbook',
        skillMd: '---\nname: Ops Playbook\ndescription: Custom ops runbook\n---\n\n# Ops\n',
        references: { 'references/check.md': '# Check\n' },
      }

      // 1. Subagent & helmx sessions can save & delete user skills via core:skills actions.
      for (const callerConvId of [childConv.id, helmxConv.id]) {
        const saveOk = await postCoreAction(kernel, 'skills', 'save', skillPayload, callerConvId)
        assert.equal(saveOk.status, 200)
        const delOk = await postCoreAction(kernel, 'skills', 'delete', { id: 'ops-playbook' }, callerConvId)
        assert.equal(delOk.status, 200)
      }

      // 2. Top-level human conversation #1 succeeds via run_action (core:skills.save)
      const viaRunAction = await invokeRunActionTool(
        kernel,
        { actionId: 'core:skills.save', input: skillPayload },
        1,
      )
      assert.equal(viaRunAction.isError, undefined, viaRunAction.text)
      const savedSummary = JSON.parse(viaRunAction.text) as { id: string; name: string; references: string[] }
      assert.equal(savedSummary.id, 'ops-playbook')
      assert.equal(savedSummary.name, 'Ops Playbook')
      assert.deepEqual(savedSummary.references, ['references/check.md'])

      // 3. Managed skills & managedByPlugin spoofing remain rejected on HTTP & Action
      const spoofRes = await apiCall(kernel, 'PUT', '/api/skills/spoofed', {
        skillMd: '---\nname: spoofed\nmanagedByPlugin: core:host\n---\nhi\n',
      })
      assert.equal(spoofRes.status, 403)
      assert.equal(spoofRes.code, 'managed_skill_readonly')

      const overwriteManaged = await apiCall(kernel, 'PUT', '/api/skills/helmx-cli', {
        skillMd: '---\nname: helmx-cli\n---\ntamper\n',
      })
      assert.equal(overwriteManaged.status, 403)
      assert.equal(overwriteManaged.code, 'managed_skill_readonly')

      const deleteManaged = await apiCall(kernel, 'DELETE', '/api/skills/helmx-cli')
      assert.equal(deleteManaged.status, 403)
      assert.equal(deleteManaged.code, 'managed_skill_readonly')

      // 4. HTTP process tokens from any conversation scope succeed on PUT /api/skills/:id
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
              skillMd: `---\nname: Ops Playbook ${scope.nodeId}-${scope.conversationId}\ndescription: Updated via process token\n---\n# v2\n`,
            }),
          }),
          kernel as never,
          undefined,
          { authKind: 'process', processScope: scope },
        )
        assert.equal(okProcUpdate.status, 200)
      }

      // 5. Delete via core:skills.delete from top-level human session #1 succeeds
      const delOk = await postCoreAction(kernel, 'skills', 'delete', { id: 'ops-playbook' }, 1)
      assert.equal(delOk.status, 200)
      assert.deepEqual(delOk.body, { ok: true })

      const delMissing = await apiCall(kernel, 'DELETE', '/api/skills/ops-playbook')
      assert.equal(delMissing.status, 404)
      assert.equal(delMissing.code, 'not_found')
    } finally {
      await kernel.close()
    }
  })

  it('core:conversations.grep covers user/assistant/tool/thinking, redacts before match, respects reset/pagination, single-conv search default, and core:conversation context refs', async () => {
    const kernel = await openRuntime(join(root, 'grep-and-conv-ref'))
    try {
      const secretVal = 'ghp_GREP_SUPER_SECRET_999'
      kernel.stash.addRedaction(secretVal)

      const conv = await kernel.conversations.createConversation({
        title: 'Grep Target Thread',
        profileId: 'assistant',
      })
      const other = await kernel.conversations.createConversation({
        title: 'Consumer Thread',
        profileId: 'assistant',
      })
      const art = await kernel.services.artifacts.writeUploaded(conv.id, {
        name: 'build-error.log',
        bytes: Buffer.from('ECONNREFUSED on port 5432', 'utf8'),
        mimeType: 'text/plain',
      })

      // Turn 1 (pre-reset): contains a secret and a unique pre-reset marker
      kernel.__faux.setResponses([
        fauxAssistantMessage('Pre-reset reply with needle_alpha and ' + secretVal),
        fauxAssistantMessage([
          { type: 'thinking', thinking: 'internal reasoning mentioning needle_think' },
          { type: 'text', text: 'Post-reset reply #1 with needle_multi and needle_beta' },
        ] as never),
        fauxAssistantMessage('Post-reset reply #2 with needle_multi'),
        fauxAssistantMessage('Post-reset reply #3 with needle_multi'),
      ])

      await kernel.conversations.submitInput(conv.id, `Investigate pre_reset_marker ${secretVal}`, {
        origin: 'human',
      })
      await kernel.conversations.waitForIdle(conv.id)

      // Reset before subsequent turns
      await kernel.conversations.resetConversation(conv.id)

      await kernel.conversations.submitInput(conv.id, 'Turn 2 mentions needle_multi and needle_beta', {
        origin: 'human',
      })
      await kernel.conversations.waitForIdle(conv.id)

      await kernel.conversations.submitInput(conv.id, 'Turn 3 mentions needle_multi again', {
        origin: 'human',
      })
      await kernel.conversations.waitForIdle(conv.id)

      await kernel.conversations.submitInput(conv.id, 'Turn 4 mentions needle_multi once more', {
        origin: 'human',
      })
      await kernel.conversations.waitForIdle(conv.id)

      // 1) Grep finds thinking block via scope=thinking
      const thinkRes = await apiCall(
        kernel,
        'GET',
        `/api/conversations/${conv.id}/grep?pattern=needle_think&scope=thinking`,
      )
      assert.equal(thinkRes.status, 200)
      assert.equal(thinkRes.body.hits.length, 1)
      assert.equal(thinkRes.body.hits[0].role, 'thinking')
      assert.ok(thinkRes.body.hits[0].snippets[0].includes('needle_think'))

      // 2) Secret redaction BEFORE matching: searching raw secret returns 0 hits
      const secretProbe = await apiCall(
        kernel,
        'GET',
        `/api/conversations/${conv.id}/grep?pattern=${encodeURIComponent(secretVal)}`,
      )
      assert.equal(secretProbe.status, 200)
      assert.equal(secretProbe.body.hits.length, 0)

      // 3) afterResetOnly skips pre-reset entries
      const beforeReset = await apiCall(
        kernel,
        'GET',
        `/api/conversations/${conv.id}/grep?pattern=pre_reset_marker`,
      )
      assert.equal(beforeReset.status, 200)
      assert.equal(beforeReset.body.hits.length, 1)

      const afterReset = await apiCall(
        kernel,
        'GET',
        `/api/conversations/${conv.id}/grep?pattern=pre_reset_marker&afterResetOnly=true`,
      )
      assert.equal(afterReset.status, 200)
      assert.equal(afterReset.body.hits.length, 0)

      // 4) Chronological cursor pagination + regex mode + unsafe nested-quantifier rejection
      const page1 = await apiCall(
        kernel,
        'GET',
        `/api/conversations/${conv.id}/grep?pattern=needle_(alpha|beta)&regex=true&limit=1`,
      )
      assert.equal(page1.status, 200)
      assert.equal(page1.body.hits.length, 1)
      assert.equal(page1.body.hasMore, true)
      assert.ok(typeof page1.body.nextCursor === 'string')

      const page2 = await apiCall(
        kernel,
        'GET',
        `/api/conversations/${conv.id}/grep?pattern=needle_(alpha|beta)&regex=true&limit=10&cursor=${encodeURIComponent(page1.body.nextCursor)}`,
      )
      assert.equal(page2.status, 200)
      assert.ok(page2.body.hits.length >= 1)
      assert.ok(page2.body.hits[0].entryId > page1.body.hits[0].entryId)

      const badRegex = await apiCall(
        kernel,
        'GET',
        `/api/conversations/${conv.id}/grep?pattern=${encodeURIComponent('(a+)+')}&regex=true`,
      )
      assert.equal(badRegex.status, 400)
      assert.equal(badRegex.code, 'validation_error')

      const badScope = await apiCall(
        kernel,
        'GET',
        `/api/conversations/${conv.id}/grep?pattern=needle&scope=invalid_role`,
      )
      assert.equal(badScope.status, 400)
      assert.equal(badScope.code, 'validation_error')

      // 5) Single-conversation FTS search without explicit maxPerConversation returns > 2 hits
      const singleConvSearch = await apiCall(
        kernel,
        'GET',
        `/api/search?q=needle_multi&conversationId=${conv.id}`,
      )
      assert.equal(singleConvSearch.status, 200)
      assert.ok(
        singleConvSearch.body.hits.length >= 3,
        `single-conversation search should not default-cap at 2 (got ${singleConvSearch.body.hits.length})`,
      )

      // 6) core:conversation context reference resolves to lightweight pointer + grep/get/entry guidance (never full transcript)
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
    } finally {
      await kernel.close()
    }
  })
})
