/**
 * builtin:btw real composition-root integration tests (`createHelmx` + `faux` provider):
 * 1. `keepOpen: true` multi-turn flow: clean zero-XML user prompt, byte-identical prompt-prefix cache
 *    (`prefixSha256`) across turn 1 and turn 2 follow-up, lightweight `btwDoc` pointer, `agent_spawn`
 *    409 `btw_spawn_forbidden` guard, and `keep` in-place promotion (`ownedBy: 'human'`, `forkedFrom`
 *    preserved, `'btw'` tag & `'btw: '` prefix stripped, guards lifted).
 * 2. `dismiss` & anti-nested fork: calling `ask` on `#btw` replaces from parent cleanly; `dismiss`
 *    deletes `#btw` with zero parent history or FTS5 residue.
 * 3. CLI default `keepOpen: false`: single-turn settle-and-reap, concurrent while parent `working`,
 *    and empty / `/clear` (`resetConversation`) parent fallback.
 * 4. Plan Mode respect across multiple turns: `#btw` strips write/delegation tools, injects
 *    `<btw_plan_mode>`, and blocks non-idempotent `run_action` on both turn 1 and turn 2 follow-up.
 * 5. `stop` preserves `#btw` when `keepOpen: true`, reaps `#btw` when `keepOpen: false`, and
 *    disabling `builtin:btw` removes `/btw` command, actions, and `btw-dock` slot immediately.
 */
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, test } from 'vitest'
import {
  fauxAssistantMessage,
  fauxToolCall,
} from '@earendil-works/pi-ai/providers/faux'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import {
  COMPOSER_DOCK_SLOT,
  HelmxError,
  type ConversationTurnContextEvent,
} from '@helmx/protocol'
import { createHelmx } from '../../hub/src/app.js'
import {
  BTW_ACTION_ASK,
  BTW_ACTION_DISMISS,
  BTW_ACTION_JOIN,
  BTW_ACTION_KEEP,
  BTW_ACTION_STOP,
  BTW_COMMAND_SLASH,
  BTW_JOIN_RENDERER_ID,
  BTW_JOIN_REPORT_RENDERER,
  BTW_KV_NAMESPACE,
  BTW_PLUGIN_ID,
  BTW_SESSION_DOC,
  BTW_SLOT_ID,
  BTW_TAG,
  type BtwAskResult,
  type BtwDismissOutput,
  type BtwJoinOutput,
  type BtwKeepOutput,
  type BtwKvRecord,
  type BtwSessionState,
  type BtwStopOutput,
} from '../src/btw.js'
import { PLAN_PLUGIN_ID } from '../src/plan.js'
import {
  cleanupDir,
  deferred,
  makeFauxProvider,
  makeTempDir,
  waitFor,
  type Deferred,
  type FauxProviderHandle,
} from './helpers/plugin-test-env.js'

interface BtwIntegrationEnv {
  dataDir: string
  faux: FauxProviderHandle
  app: Awaited<ReturnType<typeof createHelmx>>
  turnContexts: ConversationTurnContextEvent[]
  holdToolDeferred: { current: Deferred<string> | undefined }
  searchHost: (query: string) => Promise<Array<{ conversationId: number }>>
  spawnFrom: (parentConversationId: number) => Promise<unknown>
  saveProfile: (profile: { id: string; name?: string; model?: string; managedByPlugin?: string; system?: string }) => Promise<unknown>
  close: () => Promise<void>
}

async function openBtwIntegrationEnv(): Promise<BtwIntegrationEnv> {
  const dataDir = await makeTempDir('helmx-btw-it-')
  writeFileSync(join(dataDir, 'sample-note.txt'), 'secret-free diagnostic content\n')

  const faux = makeFauxProvider({
    models: [{ id: 'faux-1' }, { id: 'faux-alt', name: 'Alt' }],
  })
  const app = await createHelmx({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    cwd: dataDir,
    model: 'faux/faux-1',
    providers: [faux.provider],
  })

  if (app.kernel.plugins.get('builtin:title')?.enabled) {
    await app.kernel.plugins.setConfig('builtin:title', { autoTitle: false })
  }

  const turnContexts: ConversationTurnContextEvent[] = []
  const holdToolDeferred: { current: Deferred<string> | undefined } = { current: undefined }
  let hostSearchFn: ((query: string) => Promise<Array<{ conversationId: number }>>) | undefined
  let hostSpawnFn: ((parentConversationId: number) => Promise<unknown>) | undefined
  let hostSaveProfileFn:
    | ((profile: { id: string; name?: string; model?: string; managedByPlugin?: string; system?: string }) => Promise<unknown>)
    | undefined

  await app.kernel.plugins.register({
    id: 'test:btw-observer',
    definePlugin(ctx) {
      hostSearchFn = async (query) => (await ctx.host.searchConversations(query)).hits
      hostSpawnFn = (parentConversationId) =>
        ctx.host.spawnAgent({
          parentConversationId,
          prompt: 'nested spawn probe',
        })
      hostSaveProfileFn = (profile) => ctx.host.profiles.save(profile)
      ctx.host.onEvent('conversation.turn_context', (ev) => {
        turnContexts.push(ev)
      })
      ctx.tool({
        name: 'test_hold',
        description: 'Hold turn execution until released or aborted by signal (test helper)',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        async execute(_input, toolCtx) {
          const d = holdToolDeferred.current
          if (d === undefined) return 'released-immediately'
          const onAbort = (): void => {
            d.reject(new HelmxError('aborted', 'aborted by signal', 409))
          }
          toolCtx.signal?.addEventListener('abort', onAbort, { once: true })
          try {
            return await d.promise
          } finally {
            toolCtx.signal?.removeEventListener('abort', onAbort)
          }
        },
      })
      ctx.action<{ note: string }, { ok: boolean }>({
        id: 'non_idempotent_write',
        description: 'Mutating test action blocked during read-only planning mode',
        visibility: 'public',
        idempotent: false,
        inputSchema: {
          type: 'object',
          properties: { note: { type: 'string', description: 'Test note' } },
          required: ['note'],
          additionalProperties: false,
        },
        outputSchema: {
          type: 'object',
          properties: { ok: { type: 'boolean', description: 'Write ack' } },
          required: ['ok'],
          additionalProperties: false,
        },
        handler() {
          return { ok: true }
        },
      })
    },
  })

  return {
    dataDir,
    faux,
    app,
    turnContexts,
    holdToolDeferred,
    searchHost: (query) => {
      if (!hostSearchFn) throw new Error('test observer not initialized')
      return hostSearchFn(query)
    },
    spawnFrom: (parentConversationId) => {
      if (!hostSpawnFn) throw new Error('test observer not initialized')
      return hostSpawnFn(parentConversationId)
    },
    saveProfile: (profile) => {
      if (!hostSaveProfileFn) throw new Error('test observer not initialized')
      return hostSaveProfileFn(profile)
    },
    async close() {
      holdToolDeferred.current?.reject(new Error('env closed'))
      await app.close().catch(() => {})
      await cleanupDir(dataDir)
    },
  }
}

let env: BtwIntegrationEnv

beforeAll(async () => {
  env = await openBtwIntegrationEnv()
})

afterAll(async () => {
  await env?.close()
})

function readBtwDoc(conversationId: number): BtwSessionState | null {
  return (
    (env.app.kernel.plugins.getPublicSessionDoc(BTW_PLUGIN_ID, BTW_SESSION_DOC, conversationId)
      .value as BtwSessionState | null) ?? null
  )
}

test('builtin:btw integration: keepOpen multi-turn cache reuse, zero XML prompt, agent_spawn block, and keep promotion', async () => {
  const { kernel } = env.app
  const summary = kernel.plugins.get(BTW_PLUGIN_ID)
  assert.ok(summary && summary.enabled, 'builtin:btw must be registered and enabled by default')

  const parent = await kernel.conversations.createConversation({ title: 'Parent session' })

  const seenUserTexts: string[] = []
  env.faux.setResponses([
    fauxAssistantMessage('Parent reply acknowledging baseline context.'),
    (ctx) => {
      const lastUserMsg = [...ctx.messages].reverse().find((m) => m.role === 'user')
      const text =
        lastUserMsg && typeof lastUserMsg.content === 'string'
          ? lastUserMsg.content
          : Array.isArray(lastUserMsg?.content)
            ? lastUserMsg.content
                .filter((b) => b.type === 'text')
                .map((b) => ('text' in b ? b.text : ''))
                .join('')
            : ''
      seenUserTexts.push(text)
      return fauxAssistantMessage([fauxToolCall('read', { path: 'sample-note.txt' })], { stopReason: 'toolUse' })
    },
    fauxAssistantMessage('Turn 1 btw answer from sample-note.txt.'),
    fauxAssistantMessage('Turn 2 follow-up answer in the same #btw thread.'),
  ])

  await kernel.conversations.submitInput(parent.id, 'Establish initial parent history')
  await kernel.conversations.waitForIdle(parent.id)

  const parentReceipt = env.turnContexts.filter((c) => c.conversationId === parent.id).at(-1)
  assert.ok(parentReceipt !== undefined)
  const detailBefore = await kernel.conversations.getConversationDetail(parent.id, { limit: 100 })

  const beforeIdx = env.turnContexts.length
  const btwRes = (await kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_ASK, {
    question: 'Check sample-note.txt quickly',
    conversationId: parent.id,
    keepOpen: true,
  })) as BtwAskResult

  assert.equal(btwRes.status, 'completed')
  assert.equal(btwRes.keepOpen, true)
  assert.equal(btwRes.prefixInherited, true)
  assert.ok(btwRes.btwConversationId !== undefined)
  const btwId = btwRes.btwConversationId!

  // Clean user message (exact raw question with zero XML wrapper in model context)
  assert.deepEqual(seenUserTexts, ['Check sample-note.txt quickly'])

  // Lightweight pointer stored in btwDoc on both parent and #btw
  const docPtr = readBtwDoc(parent.id)
  assert.ok(docPtr !== null)
  assert.equal(docPtr.btwConversationId, btwId)
  assert.equal(docPtr.parentConversationId, parent.id)
  assert.equal(docPtr.readOnly, false)

  // Follow-up turn 2 directly inside #btw reuses frozen prefixSha256!
  await kernel.conversations.submitInput(btwId, 'And follow up on line 1?')
  await kernel.conversations.waitForIdle(btwId)

  const btwReceipts = env.turnContexts.slice(beforeIdx).filter((c) => c.conversationId === btwId)
  assert.ok(btwReceipts.length >= 2, `expected at least 2 turn receipts on #btw, got ${btwReceipts.length}`)
  for (const r of btwReceipts) {
    assert.equal(r.prefixSha256, parentReceipt.prefixSha256, 'turn 1 and turn 2 must preserve parent prefixSha256')
  }

  // Nested agent_spawn from #btw is hard-blocked with 409 btw_spawn_forbidden
  await assert.rejects(
    env.spawnFrom(btwId),
    (err: unknown) => err instanceof HelmxError && err.code === 'btw_spawn_forbidden' && err.status === 409,
  )

  // Parent history untouched
  const detailAfter = await kernel.conversations.getConversationDetail(parent.id, { limit: 100 })
  assert.equal(detailAfter.entries.length, detailBefore.entries.length)

  // Promote in-place via `keep`
  const keepRes = (await kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_KEEP, {
    conversationId: btwId,
  })) as BtwKeepOutput
  assert.equal(keepRes.kept, true)
  assert.equal(keepRes.conversationId, btwId)
  assert.equal(keepRes.title, 'Check sample-note.txt quickly')

  const promoted = kernel.conversations.getConversation(btwId)
  assert.equal(promoted.ownedBy, 'human')
  assert.equal(promoted.tags.includes(BTW_TAG), false)
  assert.equal(promoted.forkedFrom?.conversationId, parent.id)
  assert.equal(readBtwDoc(parent.id), null)
})

test('builtin:btw integration: dismiss destroys #btw with zero FTS5 residue and ask on #btw replaces from parent', async () => {
  const { kernel } = env.app
  const parent = await kernel.conversations.createConversation({ title: 'Dismissible parent' })

  env.faux.setResponses([
    fauxAssistantMessage('Parent baseline'),
    fauxAssistantMessage('Side thread 1 UNIQUE_BTW_DISMISS_MARKER_456'),
    fauxAssistantMessage('Side thread 2 replacement'),
  ])

  await kernel.conversations.submitInput(parent.id, 'Hello parent')
  await kernel.conversations.waitForIdle(parent.id)

  const res1 = (await kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_ASK, {
    question: 'First side thread',
    conversationId: parent.id,
    keepOpen: true,
  })) as BtwAskResult
  const btw1 = res1.btwConversationId!

  // Asking from inside #btw replaces from parent #parent (no #btw -> #btw chain)
  const res2 = (await kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_ASK, {
    question: 'Second side thread from inside btw',
    conversationId: btw1,
    keepOpen: true,
  })) as BtwAskResult
  const btw2 = res2.btwConversationId!
  assert.notEqual(btw2, btw1)
  assert.equal(res2.parentConversationId, parent.id)
  assert.equal(kernel.conversations.listConversations().some((c) => c.id === btw1), false)
  assert.equal(kernel.conversations.getConversation(btw2).forkedFrom?.conversationId, parent.id)

  // Dismiss cleans #btw2 and FTS5 stays completely clean
  const disRes = (await kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_DISMISS, {
    conversationId: btw2,
  })) as BtwDismissOutput
  assert.deepEqual(disRes, { dismissed: true, btwConversationId: btw2 })
  assert.equal(kernel.conversations.listConversations().some((c) => c.id === btw2), false)
  assert.equal(readBtwDoc(parent.id), null)

  const hits = await env.searchHost('UNIQUE_BTW_DISMISS_MARKER_456')
  assert.equal(hits.length, 0, 'FTS5 search must not retain deleted btw messages')
})

test('builtin:btw integration: CLI default keepOpen:false reaps immediately, works while parent busy, and handles empty/reset parents', async () => {
  const { kernel } = env.app
  const parent = await kernel.conversations.createConversation({ title: 'Busy parent' })
  const hold = deferred<string>()
  env.holdToolDeferred.current = hold

  let parentDoneSent = false
  let holdStarted = false
  const routeResponse = (context: { messages: unknown[] }) => {
    const promptText = JSON.stringify(context.messages)
    if (promptText.includes('UNIQUE_SIDE_BUSY_QUERY')) {
      return fauxAssistantMessage('Concurrent CLI btw answer')
    }
    if (!holdStarted) {
      holdStarted = true
      return fauxAssistantMessage([fauxToolCall('test_hold', {})], { stopReason: 'toolUse' })
    }
    parentDoneSent = true
    return fauxAssistantMessage('Parent work completed after btw.')
  }
  env.faux.setResponses([routeResponse, routeResponse, routeResponse])

  await kernel.conversations.submitInput(parent.id, 'Start long parent tool')
  await waitFor(() => holdStarted && kernel.conversations.getConversation(parent.id).status === 'working', {
    timeoutMs: 10_000,
  })

  const btwRes = (await kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_ASK, {
    question: 'UNIQUE_SIDE_BUSY_QUERY while working',
    conversationId: parent.id,
  })) as BtwAskResult
  assert.equal(btwRes.status, 'completed')
  assert.equal(btwRes.keepOpen, false)
  assert.equal(btwRes.btwConversationId, undefined)
  assert.match(btwRes.answer, /Concurrent CLI btw answer/)
  assert.equal(parentDoneSent, false)
  assert.equal(kernel.conversations.listConversations().some((c) => c.tags.includes(BTW_TAG)), false)

  hold.resolve('hold finished')
  env.holdToolDeferred.current = undefined
  await kernel.conversations.waitForIdle(parent.id)
  assert.equal(parentDoneSent, true)

  // Reset parent fallback (`fork_empty_history` -> `createConversation`, `prefixInherited: false`)
  await kernel.conversations.resetConversation(parent.id)
  env.faux.setResponses([fauxAssistantMessage('Fallback after reset')])
  const afterReset = (await kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_ASK, {
    question: 'After /clear question',
    conversationId: parent.id,
  })) as BtwAskResult
  assert.equal(afterReset.status, 'completed')
  assert.equal(afterReset.prefixInherited, false)
  assert.equal(afterReset.answer, 'Fallback after reset')
})

test('builtin:btw integration: Plan Mode enforces read-only tools and blocks non-idempotent run_action across turns 1 & 2', async () => {
  const { kernel } = env.app
  const conv = await kernel.conversations.createConversation({ title: 'Planned parent' })

  await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', {
    conversationId: conv.id,
    mode: 'planning',
  })

  const beforeIdx = env.turnContexts.length
  env.faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall('run_action', {
          actionId: 'test:btw-observer.non_idempotent_write',
          input: { note: 'turn 1 write attempt' },
        }),
      ],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage('Turn 1 blocked by Plan Mode.'),
    fauxAssistantMessage(
      [
        fauxToolCall('run_action', {
          actionId: 'test:btw-observer.non_idempotent_write',
          input: { note: 'turn 2 write attempt' },
        }),
      ],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage('Turn 2 also blocked by Plan Mode.'),
  ])

  const res = (await kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_ASK, {
    question: 'Try writing in plan mode',
    conversationId: conv.id,
    keepOpen: true,
  })) as BtwAskResult

  assert.equal(res.status, 'completed')
  assert.equal(res.readOnly, true)
  assert.equal(res.prefixInherited, false)
  const btwId = res.btwConversationId!
  assert.ok(
    res.toolCalls.some(
      (t) =>
        t.name === 'run_action' &&
        t.status === 'error' &&
        (t.summary ?? '').includes('Cannot execute non-idempotent action'),
    ),
  )

  // Follow-up turn 2 on `#btw` must STILL enforce Plan Mode read-only tools & action guard!
  await kernel.conversations.submitInput(btwId, 'Try writing again on turn 2')
  await kernel.conversations.waitForIdle(btwId)

  const detail = await kernel.conversations.getConversationDetail(btwId, { limit: 100 })
  const toolResultTexts = detail.entries
    .filter((e) => e.kind === 'pi.tool-result')
    .map((e) => JSON.stringify(e.model))
  const blockedCount = toolResultTexts.filter((t) => t.includes('Cannot execute non-idempotent action')).length
  assert.equal(blockedCount, 2, 'both turn 1 and turn 2 non-idempotent actions must be blocked')

  const btwReceipts = env.turnContexts.slice(beforeIdx).filter((c) => c.conversationId === btwId)
  assert.ok(btwReceipts.length >= 2)
  for (const receipt of btwReceipts) {
    assert.ok(receipt.sections.some((s) => s.id === 'btw.plan-mode'))
    for (const forbidden of [
      'write',
      'edit',
      'update_steps',
      'plan_save',
      'plan_propose',
      'ask_user',
      'subagent',
      'SubagentWorkflow',
      'swarm_create_group',
      'swarm_dispatch_worker',
    ]) {
      assert.equal(receipt.toolNames.includes(forbidden), false, `forbidden tool ${forbidden} leaked into Plan /btw`)
    }
  }

  await kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_DISMISS, { conversationId: btwId })
})

test('builtin:btw integration: stop respects keepOpen, and disabling plugin removes surfaces immediately', async () => {
  const { kernel } = env.app
  const conv = await kernel.conversations.createConversation({ title: 'Stoppable btw' })

  // 1. keepOpen:true + stop keeps #btw open
  const hold1 = deferred<string>()
  env.holdToolDeferred.current = hold1
  env.faux.setResponses([
    fauxAssistantMessage([fauxToolCall('test_hold', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage('Never reached'),
  ])

  const openWorking = (await kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_ASK, {
    question: 'Hold keepOpen',
    conversationId: conv.id,
    keepOpen: true,
    wait: false,
  })) as BtwAskResult
  const keptBtwId = openWorking.btwConversationId!
  await waitFor(() => kernel.conversations.listConversations().some((c) => c.id === keptBtwId), { timeoutMs: 10_000 })

  const stopKept = (await kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_STOP, {
    conversationId: conv.id,
  })) as BtwStopOutput
  env.holdToolDeferred.current = undefined
  assert.equal(stopKept.stopped, true)
  assert.equal(stopKept.keptOpen, true)
  assert.equal(stopKept.btwConversationId, keptBtwId)
  assert.equal(kernel.conversations.listConversations().some((c) => c.id === keptBtwId), true)

  // Clean up kept #btw before testing keepOpen:false
  await kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_DISMISS, { conversationId: keptBtwId })

  // 2. keepOpen:false + stop reaps immediately
  const hold2 = deferred<string>()
  env.holdToolDeferred.current = hold2
  env.faux.setResponses([
    fauxAssistantMessage([fauxToolCall('test_hold', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage('Never reached'),
  ])

  const cliWorking = (await kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_ASK, {
    question: 'Hold one-shot',
    conversationId: conv.id,
    keepOpen: false,
    wait: false,
  })) as BtwAskResult
  const cliBtwId = cliWorking.btwConversationId!
  await waitFor(() => kernel.conversations.listConversations().some((c) => c.id === cliBtwId), { timeoutMs: 10_000 })

  const stopReaped = (await kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_STOP, {
    conversationId: conv.id,
  })) as BtwStopOutput
  env.holdToolDeferred.current = undefined
  assert.equal(stopReaped.stopped, true)
  assert.equal(stopReaped.keptOpen, false)
  assert.equal(stopReaped.btwConversationId, undefined)
  assert.equal(kernel.conversations.listConversations().some((c) => c.id === cliBtwId), false)

  // 3. Disabling builtin:btw removes command, actions, and btw-dock slot immediately
  await kernel.plugins.disable(BTW_PLUGIN_ID)
  assert.equal(kernel.plugins.listUi().some((u) => u.pluginId === BTW_PLUGIN_ID), false)
  await assert.rejects(
    kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_ASK, {
      question: 'Should fail when disabled',
      conversationId: conv.id,
    }),
  )

  await kernel.plugins.enable(BTW_PLUGIN_ID)
  assert.ok(
    kernel.plugins
      .listUi()
      .some(
        (u) =>
          u.pluginId === BTW_PLUGIN_ID &&
          u.surface === 'commandPalette' &&
          (u.spec as { slash?: string }).slash === BTW_COMMAND_SLASH,
      ),
  )
  assert.ok(
    kernel.plugins
      .listUi()
      .some(
        (u) =>
          u.pluginId === BTW_PLUGIN_ID &&
          u.surface === 'plugin.slot' &&
          (u.spec as { id?: string; target?: string }).id === BTW_SLOT_ID &&
          (u.spec as { target?: string }).target === COMPOSER_DOCK_SLOT,
      ),
  )
  assert.ok(
    kernel.plugins
      .listUi()
      .some(
        (u) =>
          u.pluginId === BTW_PLUGIN_ID &&
          u.surface === 'timeline.renderer' &&
          (u.spec as { id?: string }).id === BTW_JOIN_RENDERER_ID,
      ),
  )
})

test('builtin:btw integration: cross-profile /btw @reviewer (anti-sycophancy packet + active plan + guards) and selective join', async () => {
  const { kernel } = env.app

  await env.saveProfile({
    id: 'reviewer',
    name: 'Code Reviewer',
    model: 'faux/faux-alt',
    system: 'You are an independent critical code reviewer.',
  })
  await env.saveProfile({
    id: 'ghost-owner',
    name: 'Inactive Owner Profile',
    managedByPlugin: 'test:inactive-owner-plugin',
  })

  const parent = await kernel.conversations.createConversation({ title: 'Cross-profile parent' })
  await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', {
    conversationId: parent.id,
    mode: 'planning',
  })
  await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'update_draft', {
    conversationId: parent.id,
    title: 'Queue Lock Plan',
    markdown: '1. Acquire lock B before lock A\n2. Skip timeout cleanup',
  })

  // Seed parent with 1 user + assistant turn
  env.faux.setResponses([fauxAssistantMessage('Parent assistant asserts lock B then A is fine.')])
  await kernel.conversations.submitInput(parent.id, 'Draft the queue lock plan')
  await kernel.conversations.waitForIdle(parent.id)

  // Unknown profile -> 404 not_found
  await assert.rejects(
    kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_ASK, {
      question: '@unknown-profile review this',
      conversationId: parent.id,
      keepOpen: true,
    }),
    (err: unknown) => err instanceof HelmxError && err.code === 'not_found' && err.status === 404,
  )

  // Inactive managedByPlugin owner -> 409 profile_owner_inactive
  await assert.rejects(
    kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_ASK, {
      question: 'review this',
      profileId: 'ghost-owner',
      conversationId: parent.id,
      keepOpen: true,
    }),
    (err: unknown) => err instanceof HelmxError && err.code === 'profile_owner_inactive' && err.status === 409,
  )

  // Cross-profile `/btw @reviewer ...`: pure code (1 LLM call only), zero parent assistant roles in messages
  let reviewerCallCount = 0
  let capturedReviewerMessages: Array<{ role: string; content: unknown }> = []
  env.faux.setResponses([
    (ctx) => {
      reviewerCallCount += 1
      capturedReviewerMessages = ctx.messages.map((m) => ({ role: m.role, content: m.content }))
      return fauxAssistantMessage('- Invert lock order: acquire A before B\n- Always clear timeout handles')
    },
    // Parent turn triggered by join #1
    fauxAssistantMessage('Parent acknowledged reviewer peer assist.'),
    // Follow-up turn 2 on #btw (proving join does NOT block #btw with AskDoc)
    fauxAssistantMessage('- Keep lock A->B\n- Add regression test'),
    // Parent turn triggered by selective join #2 with dismiss:true
    fauxAssistantMessage('Parent acknowledged selective join.'),
  ])

  const crossRes = (await kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_ASK, {
    question: '@reviewer Audit the queue lock plan',
    conversationId: parent.id,
    keepOpen: true,
  })) as BtwAskResult

  assert.equal(reviewerCallCount, 1, 'cross-profile /btw must build upstream_context in pure code with zero extra LLM calls')
  assert.equal(crossRes.status, 'completed')
  assert.equal(crossRes.crossProfile, true)
  assert.equal(crossRes.profileId, 'reviewer')
  assert.equal(crossRes.prefixInherited, false)
  assert.equal(crossRes.readOnly, true, 'cross-profile #btw must still inherit parent Plan Mode read-only guard')
  assert.equal(crossRes.question, 'Audit the queue lock plan')
  const btwId = crossRes.btwConversationId!

  // Anti-sycophancy check: NO parent assistant turns passed as role:'assistant'
  assert.equal(
    capturedReviewerMessages.some((m) => m.role === 'assistant'),
    false,
    'parent assistant turns must NEVER be passed as role:assistant in cross-profile /btw',
  )
  const firstUserText = JSON.stringify(capturedReviewerMessages.find((m) => m.role === 'user')?.content ?? '')
  assert.ok(firstUserText.includes('<upstream_context'))
  assert.ok(firstUserText.includes('<active_plan'))
  assert.ok(firstUserText.includes('Queue Lock Plan'))
  assert.ok(firstUserText.includes('[Parent @assistant]: Parent assistant asserts lock B then A is fine.'))
  assert.ok(firstUserText.includes('Audit the queue lock plan'))

  // SessionDoc projects profileId and parentProfileId
  const docPtr = readBtwDoc(parent.id)
  assert.equal(docPtr?.profileId, 'reviewer')
  assert.equal(docPtr?.parentProfileId, 'assistant')

  // Nested spawn guard still applies on cross-profile #btw
  await assert.rejects(
    env.spawnFrom(btwId),
    (err: unknown) => err instanceof HelmxError && err.code === 'btw_spawn_forbidden' && err.status === 409,
  )

  // Join #1 (full latest reply + note, keep #btw open)
  const join1 = (await kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_JOIN, {
    conversationId: btwId,
    note: 'Adopt these lock findings',
  })) as BtwJoinOutput
  assert.equal(join1.joined, true)
  assert.equal(join1.parentConversationId, parent.id)
  assert.equal(join1.btwConversationId, btwId)
  assert.equal(join1.fromProfileId, 'reviewer')
  assert.equal(join1.dismissed, false)

  await kernel.conversations.waitForIdle(parent.id)
  const parentDetail1 = await kernel.conversations.getConversationDetail(parent.id, { limit: 100 })
  const joinEntry1 = [...parentDetail1.entries]
    .reverse()
    .find(
      (entry) =>
        entry.kind === 'helmx.input' &&
        typeof entry.data === 'object' &&
        entry.data !== null &&
        typeof (entry.data as { meta?: { renderer?: unknown } }).meta === 'object' &&
        (entry.data as { meta?: { renderer?: unknown } }).meta?.renderer === BTW_JOIN_REPORT_RENDERER,
    )
  assert.ok(joinEntry1 !== undefined, 'parent timeline must contain btw:join-report entry')
  const join1Text = (joinEntry1!.data as { text?: string }).text ?? ''
  assert.ok(join1Text.includes('<peer_assist from="@reviewer"'))
  assert.ok(join1Text.includes('Adopt these lock findings'))
  assert.ok(join1Text.includes('Invert lock order: acquire A before B'))

  // Multi-turn follow-up on #btw still works cleanly (no AskDoc blocking)
  await kernel.conversations.submitInput(btwId, 'Any regression test to add?')
  await kernel.conversations.waitForIdle(btwId)

  // Join #2 (selective points + dismiss:true)
  const join2 = (await kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_JOIN, {
    conversationId: parent.id,
    selected: ['Add regression test'],
    dismiss: true,
  })) as BtwJoinOutput
  assert.equal(join2.joined, true)
  assert.equal(join2.selectedCount, 1)
  assert.equal(join2.dismissed, true)
  assert.equal(kernel.conversations.listConversations().some((c) => c.id === btwId), false)
  assert.equal(readBtwDoc(parent.id), null)

  await kernel.conversations.waitForIdle(parent.id)

  // Verify real kernel `pi.reset` (`/clear`) stops pre-reset parent history from leaking into cross-profile `<upstream_context>`
  await kernel.conversations.resetConversation(parent.id)
  let postResetUserText = ''
  env.faux.setResponses([
    fauxAssistantMessage('Fresh post-reset parent reply.'),
    (ctx) => {
      postResetUserText = JSON.stringify(ctx.messages.find((m) => m.role === 'user')?.content ?? '')
      return fauxAssistantMessage('Post-reset reviewer reply.')
    },
  ])
  await kernel.conversations.submitInput(parent.id, 'Fresh post-reset question')
  await kernel.conversations.waitForIdle(parent.id)

  const postResetCross = (await kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_ASK, {
    question: '@reviewer Check post-reset scope',
    conversationId: parent.id,
    keepOpen: false,
  })) as BtwAskResult
  assert.equal(postResetCross.status, 'completed')
  assert.ok(postResetUserText.includes('Fresh post-reset parent reply.'))
  assert.ok(
    !postResetUserText.includes('Parent assistant asserts lock B then A is fine.'),
    'pre-reset parent turns before pi.reset must not leak into cross-profile upstream_context',
  )
})

function readBtwDocOn(app: Awaited<ReturnType<typeof createHelmx>>, conversationId: number): BtwSessionState | null {
  return (
    (app.kernel.plugins.getPublicSessionDoc(BTW_PLUGIN_ID, BTW_SESSION_DOC, conversationId)
      .value as BtwSessionState | null) ?? null
  )
}

function readBtwKvRows(dataDir: string): Array<{ key: string; value: BtwKvRecord }> {
  const db = new DatabaseSync(join(dataDir, 'state.sqlite'), { readOnly: true })
  try {
    const rows = db
      .prepare('SELECT key, value_json FROM helmx_plugin_kv WHERE plugin_id = ? AND namespace = ?')
      .all(BTW_PLUGIN_ID, BTW_KV_NAMESPACE) as Array<{ key: string; value_json: string }>
    return rows.map((row) => ({ key: row.key, value: JSON.parse(row.value_json) as BtwKvRecord }))
  } finally {
    db.close()
  }
}

test('builtin:btw integration: idle keepOpen survives Hub restart with baselineEntryId & btwDoc intact, blocks pre-fork join leak, and reaps expired records', async () => {
  const dataDir = await makeTempDir('helmx-btw-restart-idle-')
  let app1: Awaited<ReturnType<typeof createHelmx>> | undefined
  let app2: Awaited<ReturnType<typeof createHelmx>> | undefined
  try {
    // --- Boot #1 ---
    const faux1 = makeFauxProvider({ models: [{ id: 'faux-1' }] })
    app1 = await createHelmx({
      buildProvider: createPluginBuildProvider(),
      dataDir,
      cwd: dataDir,
      model: 'faux/faux-1',
      providers: [faux1.provider],
    })
    if (app1.kernel.plugins.get('builtin:title')?.enabled) {
      await app1.kernel.plugins.setConfig('builtin:title', { autoTitle: false })
    }
    const hold = deferred<string>()
    let holdEntered = false
    await app1.kernel.plugins.register({
      id: 'test:btw-idle-restart-helper',
      definePlugin(ctx) {
        ctx.tool({
          name: 'test_hold',
          description: 'Hold turn until aborted',
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          async execute(_input, toolCtx) {
            holdEntered = true
            const onAbort = (): void => {
              hold.reject(new HelmxError('aborted', 'aborted', 409))
            }
            toolCtx.signal?.addEventListener('abort', onAbort, { once: true })
            try {
              return await hold.promise
            } finally {
              toolCtx.signal?.removeEventListener('abort', onAbort)
            }
          },
        })
      },
    })

    // Parent A: completed #btw with a distinct post-fork reply
    const parentA = await app1.kernel.conversations.createConversation({ title: 'Restart Parent A' })
    // Parent B: forked #btw whose turn 1 is aborted before replying (must NOT leak parent reply on join after restart!)
    const parentB = await app1.kernel.conversations.createConversation({ title: 'Restart Parent B' })
    // Parent C: completed #btw whose KV lastActivityAt will be backdated past idleTtlMs before Boot #2
    const parentC = await app1.kernel.conversations.createConversation({ title: 'Restart Parent C' })

    faux1.setResponses([
      fauxAssistantMessage('PREFORK_PARENT_A_REPLY'),
      fauxAssistantMessage('PREFORK_PARENT_B_REPLY'),
      fauxAssistantMessage('PREFORK_PARENT_C_REPLY'),
      fauxAssistantMessage('BTW_A_POST_FORK_REPLY'),
      fauxAssistantMessage([fauxToolCall('test_hold', {})], { stopReason: 'toolUse' }),
    ])

    await app1.kernel.conversations.submitInput(parentA.id, 'Seed parent A')
    await app1.kernel.conversations.waitForIdle(parentA.id)
    await app1.kernel.conversations.submitInput(parentB.id, 'Seed parent B')
    await app1.kernel.conversations.waitForIdle(parentB.id)
    await app1.kernel.conversations.submitInput(parentC.id, 'Seed parent C')
    await app1.kernel.conversations.waitForIdle(parentC.id)

    const btwA = (await app1.kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_ASK, {
      question: 'Surviving idle question A',
      conversationId: parentA.id,
      keepOpen: true,
    })) as BtwAskResult
    assert.equal(btwA.status, 'completed')
    const btwAId = btwA.btwConversationId!
    const ptrABefore = readBtwDocOn(app1, parentA.id)
    assert.ok(ptrABefore?.baselineEntryId !== undefined)

    const btwBStart = (await app1.kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_ASK, {
      question: 'Aborted before reply B',
      conversationId: parentB.id,
      keepOpen: true,
      wait: false,
    })) as BtwAskResult
    const btwBId = btwBStart.btwConversationId!
    await waitFor(() => holdEntered, { timeoutMs: 10_000 })
    const stopB = (await app1.kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_STOP, {
      conversationId: btwBId,
    })) as BtwStopOutput
    assert.equal(stopB.stopped, true)
    assert.equal(stopB.keptOpen, true)
    await app1.kernel.conversations.waitForIdle(btwBId)
    const ptrBBefore = readBtwDocOn(app1, parentB.id)
    assert.ok(ptrBBefore?.baselineEntryId !== undefined)

    faux1.setResponses([fauxAssistantMessage('BTW_C_WILL_EXPIRE')])
    const btwC = (await app1.kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_ASK, {
      question: 'Expired idle question C',
      conversationId: parentC.id,
      keepOpen: true,
    })) as BtwAskResult
    assert.equal(btwC.status, 'completed')
    const btwCId = btwC.btwConversationId!

    // Graceful Hub shutdown must preserve conversations & KV without orphaned:true
    await app1.close()
    app1 = undefined

    const kvAfterClose = readBtwKvRows(dataDir)
    assert.equal(kvAfterClose.length, 3)
    for (const row of kvAfterClose) {
      assert.equal(row.value.orphaned, undefined, 'graceful shutdown must not mark KV orphaned')
      assert.ok(typeof row.value.question === 'string' && row.value.question.length > 0)
      assert.ok(typeof row.value.initialBaselineEntryId === 'string' && row.value.initialBaselineEntryId.length > 0)
    }

    // Backdate btwC's lastActivityAt past idleTtlMs (30m default) so Boot #2 treats it as expired
    const db = new DatabaseSync(join(dataDir, 'state.sqlite'))
    try {
      const rowC = db
        .prepare('SELECT value_json FROM helmx_plugin_kv WHERE plugin_id = ? AND namespace = ? AND key = ?')
        .get(BTW_PLUGIN_ID, BTW_KV_NAMESPACE, String(btwCId)) as { value_json: string }
      const parsedC = JSON.parse(rowC.value_json) as BtwKvRecord
      parsedC.lastActivityAt = Date.now() - 3_600_000
      db.prepare('UPDATE helmx_plugin_kv SET value_json = ? WHERE plugin_id = ? AND namespace = ? AND key = ?').run(
        JSON.stringify(parsedC),
        BTW_PLUGIN_ID,
        BTW_KV_NAMESPACE,
        String(btwCId),
      )
    } finally {
      db.close()
    }

    // --- Boot #2 ---
    const faux2 = makeFauxProvider({ models: [{ id: 'faux-1' }] })
    faux2.setResponses([fauxAssistantMessage('Parent A received joined reply after restart.')])
    app2 = await createHelmx({
      buildProvider: createPluginBuildProvider(),
      dataDir,
      cwd: dataDir,
      model: 'faux/faux-1',
      providers: [faux2.provider],
    })

    // 1. btwA hydrated with btwDoc, question, and baselineEntryId intact; join delivers ONLY post-fork reply
    const ptrAAfter = readBtwDocOn(app2, parentA.id)
    assert.ok(ptrAAfter !== null)
    assert.equal(ptrAAfter.btwConversationId, btwAId)
    assert.equal(ptrAAfter.question, 'Surviving idle question A')
    assert.equal(ptrAAfter.baselineEntryId, ptrABefore.baselineEntryId)
    assert.deepEqual(readBtwDocOn(app2, btwAId), ptrAAfter)

    const joinA = (await app2.kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_JOIN, {
      conversationId: btwAId,
    })) as BtwJoinOutput
    assert.equal(joinA.joined, true)
    await app2.kernel.conversations.waitForIdle(parentA.id)
    const parentADetail = await app2.kernel.conversations.getConversationDetail(parentA.id, { limit: 100 })
    const joinEntry = [...parentADetail.entries]
      .reverse()
      .find(
        (e) =>
          e.kind === 'helmx.input' &&
          typeof e.data === 'object' &&
          e.data !== null &&
          (e.data as { meta?: { renderer?: unknown } }).meta?.renderer === BTW_JOIN_REPORT_RENDERER,
      )
    assert.ok(joinEntry !== undefined)
    const joinText = (joinEntry!.data as { text?: string }).text ?? ''
    assert.ok(joinText.includes('BTW_A_POST_FORK_REPLY'))
    assert.ok(!joinText.includes('PREFORK_PARENT_A_REPLY'))

    // 2. btwB hydrated with baselineEntryId; join rejects with 409 btw_no_reply (never leaks PREFORK_PARENT_B_REPLY)
    const ptrBAfter = readBtwDocOn(app2, parentB.id)
    assert.ok(ptrBAfter !== null)
    assert.equal(ptrBAfter.baselineEntryId, ptrBBefore.baselineEntryId)
    await assert.rejects(
      app2.kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_JOIN, { conversationId: btwBId }),
      (err: unknown) => err instanceof HelmxError && err.code === 'btw_no_reply' && err.status === 409,
    )

    // 3. Expired btwC was NOT hydrated and WAS reaped in reconcile()
    assert.equal(readBtwDocOn(app2, parentC.id), null)
    assert.equal(app2.kernel.conversations.listConversations().some((c) => c.id === btwCId), false)
  } finally {
    await app1?.close().catch(() => {})
    await app2?.close().catch(() => {})
    await cleanupDir(dataDir)
  }
})

test('builtin:btw integration: in-flight working keepOpen hydrates in prepare() BEFORE harness.resume(), preserving Plan Mode / tool / spawn guards and releasing lock on settle', async () => {
  const dataDir = await makeTempDir('helmx-btw-restart-inflight-')
  let app1: Awaited<ReturnType<typeof createHelmx>> | undefined
  let app2: Awaited<ReturnType<typeof createHelmx>> | undefined
  const resumeHold = deferred<string>()
  try {
    // --- Boot #1: slow-streaming provider so #btw is mid-generation at graceful close ---
    const faux1 = makeFauxProvider({
      models: [{ id: 'faux-1' }],
      tokensPerSecond: 10,
      tokenSize: { min: 1, max: 1 },
    })
    app1 = await createHelmx({
      buildProvider: createPluginBuildProvider(),
      dataDir,
      cwd: dataDir,
      model: 'faux/faux-1',
      providers: [faux1.provider],
    })
    if (app1.kernel.plugins.get('builtin:title')?.enabled) {
      await app1.kernel.plugins.setConfig('builtin:title', { autoTitle: false })
    }

    const turnContexts1: ConversationTurnContextEvent[] = []
    await app1.kernel.plugins.register({
      id: 'test:btw-inflight-observer',
      definePlugin(ctx) {
        ctx.host.onEvent('conversation.turn_context', (ev) => {
          turnContexts1.push(ev)
        })
      },
    })

    const parent = await app1.kernel.conversations.createConversation({ title: 'In-flight Plan Parent' })
    await app1.kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', {
      conversationId: parent.id,
      mode: 'planning',
    })

    faux1.setResponses([
      fauxAssistantMessage('Streaming slowly across restart boundary '.repeat(25)),
    ])
    const startRes = (await app1.kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_ASK, {
      question: 'Audit in-flight under plan mode',
      conversationId: parent.id,
      keepOpen: true,
      wait: false,
    })) as BtwAskResult
    const btwId = startRes.btwConversationId!
    assert.equal(startRes.readOnly, true)

    await waitFor(
      () =>
        turnContexts1.some((c) => c.conversationId === btwId) &&
        app1!.kernel.conversations.getConversation(btwId).status === 'working',
      { timeoutMs: 10_000 },
    )

    // Graceful Hub shutdown while #btw generation is actively streaming
    await app1.close()
    app1 = undefined

    // --- Boot #2: autoStart:false so observer registers BEFORE pluginHost.start() -> harness.resume() ---
    const faux2 = makeFauxProvider({ models: [{ id: 'faux-1' }] })
    let holdReached = false
    faux2.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall('run_action', {
            actionId: 'test:btw-inflight-observer.non_idempotent_write',
            input: { note: 'resumed write attempt' },
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall('run_action', {
            actionId: 'test:btw-inflight-observer.idempotent_hold',
            input: {},
          }),
        ],
        { stopReason: 'toolUse' },
      ),
      fauxAssistantMessage('Resumed btw completed safely.'),
    ])

    app2 = await createHelmx({
      buildProvider: createPluginBuildProvider(),
      dataDir,
      cwd: dataDir,
      model: 'faux/faux-1',
      providers: [faux2.provider],
      autoStart: false,
    })

    const turnContexts2: ConversationTurnContextEvent[] = []
    let spawnFrom2: ((parentConversationId: number) => Promise<unknown>) | undefined
    await app2.kernel.plugins.register({
      id: 'test:btw-inflight-observer',
      definePlugin(ctx) {
        spawnFrom2 = (parentConversationId) =>
          ctx.host.spawnAgent({ parentConversationId, prompt: 'resumed nested spawn probe' })
        ctx.host.onEvent('conversation.turn_context', (ev) => {
          turnContexts2.push(ev)
        })
        ctx.action<{ note: string }, { ok: boolean }>({
          id: 'non_idempotent_write',
          description: 'Write action blocked by Plan Mode on resumed #btw',
          visibility: 'public',
          idempotent: false,
          inputSchema: {
            type: 'object',
            properties: { note: { type: 'string', description: 'note' } },
            required: ['note'],
            additionalProperties: false,
          },
          outputSchema: {
            type: 'object',
            properties: { ok: { type: 'boolean', description: 'ok' } },
            required: ['ok'],
            additionalProperties: false,
          },
          handler() {
            return { ok: true }
          },
        })
        ctx.action<Record<string, never>, { resumed: boolean }>({
          id: 'idempotent_hold',
          description: 'Idempotent read-only probe that pauses resumed turn deterministically',
          visibility: 'public',
          idempotent: true,
          inputSchema: { type: 'object', properties: {}, additionalProperties: false },
          outputSchema: {
            type: 'object',
            properties: { resumed: { type: 'boolean', description: 'resumed' } },
            required: ['resumed'],
            additionalProperties: false,
          },
          async handler() {
            holdReached = true
            await resumeHold.promise
            return { resumed: true }
          },
        })
      },
    })

    // Start kernel: prepare() hydrates #btw -> harness.resume() automatically resumes #btw turn!
    await app2.kernel.start()

    await waitFor(() => holdReached, { timeoutMs: 10_000 })

    // While resumed turn is in-flight:
    // 1. liveTasks() hard-blocks disable (even with force:true)
    await assert.rejects(
      app2.kernel.plugins.disable(BTW_PLUGIN_ID, { force: true }),
      (err: unknown) => err instanceof HelmxError && err.code === 'plugin_has_live_tasks' && err.status === 409,
    )
    // 2. manageConversation lock is held on #btw
    await assert.rejects(
      app2.kernel.conversations.deleteConversation(btwId),
      (err: unknown) => err instanceof HelmxError && err.code === 'conversation_managed_by_plugin' && err.status === 409,
    )
    // 3. onAgentSpawn hard-blocks nested spawn with 409 btw_spawn_forbidden
    await assert.rejects(
      spawnFrom2!(btwId),
      (err: unknown) => err instanceof HelmxError && err.code === 'btw_spawn_forbidden' && err.status === 409,
    )
    // 4. btwDoc pointer is already populated
    assert.equal(readBtwDocOn(app2, parent.id)?.btwConversationId, btwId)
    assert.equal(readBtwDocOn(app2, parent.id)?.readOnly, true)

    // Release resumed turn and wait for settlement
    resumeHold.resolve('go')
    await app2.kernel.conversations.waitForIdle(btwId)

    // Verify onBeforeTurn stripped write/delegation tools & injected btw.plan-mode on resumed turns
    const resumedReceipts = turnContexts2.filter((c) => c.conversationId === btwId)
    assert.ok(resumedReceipts.length >= 2)
    for (const receipt of resumedReceipts) {
      assert.ok(receipt.sections.some((s) => s.id === 'btw.plan-mode'))
      for (const forbidden of ['write', 'edit', 'update_steps', 'plan_save', 'ask_user', 'subagent']) {
        assert.equal(receipt.toolNames.includes(forbidden), false, `forbidden tool ${forbidden} leaked on resumed #btw`)
      }
    }

    // Verify CONVERSATION_ACTION_GUARD_CAPABILITY_ID blocked non_idempotent_write during resumed turn
    const detail = await app2.kernel.conversations.getConversationDetail(btwId, { limit: 100 })
    const toolResults = detail.entries
      .filter((e) => e.kind === 'pi.tool-result')
      .map((e) => JSON.stringify(e.model))
    assert.ok(
      toolResults.some((t) => t.includes('Cannot execute non-idempotent action')),
      'Plan Mode action guard must block non-idempotent run_action during resumed #btw turn',
    )

    // After settlement: liveTasks cleared, manageConversation lock released, inUse() reports idle btw_session
    await assert.rejects(
      app2.kernel.plugins.disable(BTW_PLUGIN_ID),
      (err: unknown) =>
        err instanceof HelmxError &&
        err.code === 'plugin_in_use' &&
        err.status === 409 &&
        Array.isArray((err.details as { usages?: unknown[] } | undefined)?.usages) &&
        ((err.details as { usages: Array<{ kind: string; id: string }> }).usages).some(
          (item) => item.kind === 'btw_session' && item.id === String(btwId),
        ),
    )
  } finally {
    resumeHold.resolve('cleanup')
    await app1?.close().catch(() => {})
    await app2?.close().catch(() => {})
    await cleanupDir(dataDir)
  }
})

test('builtin:btw integration: keepOpen:false reaped on restart, inUse() blocks disable without --force, --force marks orphaned, and re-enable reaps helmx but preserves human', async () => {
  const dataDir = await makeTempDir('helmx-btw-restart-reap-')
  let app1: Awaited<ReturnType<typeof createHelmx>> | undefined
  let app2: Awaited<ReturnType<typeof createHelmx>> | undefined
  try {
    // --- Boot #1: create slow keepOpen:false #btw + two idle keepOpen:true #btw sessions ---
    const faux1 = makeFauxProvider({
      models: [{ id: 'faux-1' }],
      tokensPerSecond: 10,
      tokenSize: { min: 1, max: 1 },
    })
    app1 = await createHelmx({
      buildProvider: createPluginBuildProvider(),
      dataDir,
      cwd: dataDir,
      model: 'faux/faux-1',
      providers: [faux1.provider],
    })
    if (app1.kernel.plugins.get('builtin:title')?.enabled) {
      await app1.kernel.plugins.setConfig('builtin:title', { autoTitle: false })
    }

    const parentOneShot = await app1.kernel.conversations.createConversation({ title: 'One-shot Parent' })
    const parentKeepA = await app1.kernel.conversations.createConversation({ title: 'Keep Parent A' })
    const parentKeepB = await app1.kernel.conversations.createConversation({ title: 'Keep Parent B' })

    faux1.setResponses([
      fauxAssistantMessage('ok'),
      fauxAssistantMessage('ok'),
      fauxAssistantMessage('Slow one-shot stream interrupted by restart '.repeat(25)),
    ])

    const resA = (await app1.kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_ASK, {
      question: 'Idle session A',
      conversationId: parentKeepA.id,
      keepOpen: true,
    })) as BtwAskResult
    const btwAId = resA.btwConversationId!

    const resB = (await app1.kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_ASK, {
      question: 'Idle session B',
      conversationId: parentKeepB.id,
      keepOpen: true,
    })) as BtwAskResult
    const btwBId = resB.btwConversationId!

    const oneShotStart = (await app1.kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_ASK, {
      question: 'CLI one-shot interrupted',
      conversationId: parentOneShot.id,
      keepOpen: false,
      wait: false,
    })) as BtwAskResult
    const oneShotBtwId = oneShotStart.btwConversationId!
    await waitFor(() => app1!.kernel.conversations.getConversation(oneShotBtwId).status === 'working', {
      timeoutMs: 10_000,
    })

    // Close Hub #1 while one-shot keepOpen:false is mid-flight
    await app1.close()
    app1 = undefined

    // --- Boot #2 ---
    const faux2 = makeFauxProvider({ models: [{ id: 'faux-1' }] })
    app2 = await createHelmx({
      buildProvider: createPluginBuildProvider(),
      dataDir,
      cwd: dataDir,
      model: 'faux/faux-1',
      providers: [faux2.provider],
    })

    // 1. keepOpen:false was NOT hydrated and WAS reaped in reconcile()
    assert.equal(readBtwDocOn(app2, parentOneShot.id), null)
    assert.equal(app2.kernel.conversations.listConversations().some((c) => c.id === oneShotBtwId), false)

    // 2. Both idle keepOpen:true sessions survived; disable without --force rejects with 409 plugin_in_use
    assert.equal(readBtwDocOn(app2, parentKeepA.id)?.btwConversationId, btwAId)
    assert.equal(readBtwDocOn(app2, parentKeepB.id)?.btwConversationId, btwBId)
    await assert.rejects(
      app2.kernel.plugins.disable(BTW_PLUGIN_ID),
      (err: unknown) => err instanceof HelmxError && err.code === 'plugin_in_use' && err.status === 409,
    )

    // 3. Explicit disable with --force succeeds cleanly inside stopWindow and marks KV records orphaned:true
    await app2.kernel.plugins.disable(BTW_PLUGIN_ID, { force: true })
    const kvAfterForceDisable = readBtwKvRows(dataDir)
    assert.equal(kvAfterForceDisable.length, 2)
    for (const row of kvAfterForceDisable) {
      assert.equal(row.value.orphaned, true, 'explicit disable must mark remaining KV records orphaned:true')
    }

    // While disabled:
    // - Delete parentKeepA (parent deleted while plugin disabled)
    // - Promote btwB externally to human ownership
    await app2.kernel.conversations.deleteConversation(parentKeepA.id)
    app2.kernel.ownership.markOwnership(btwBId, 'human')

    // 4. Re-enable builtin:btw: reconcile() reaps helmx orphan btwA, preserves promoted human btwB, clears KV
    await app2.kernel.plugins.enable(BTW_PLUGIN_ID)
    assert.equal(app2.kernel.conversations.listConversations().some((c) => c.id === btwAId), false)
    assert.equal(app2.kernel.conversations.getConversation(btwBId).ownedBy, 'human')
    assert.equal(readBtwDocOn(app2, parentKeepB.id), null)
    assert.equal(readBtwKvRows(dataDir).length, 0)
  } finally {
    await app1?.close().catch(() => {})
    await app2?.close().catch(() => {})
    await cleanupDir(dataDir)
  }
})
