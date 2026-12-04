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
import { after, before, test } from 'node:test'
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
  BTW_ACTION_KEEP,
  BTW_ACTION_STOP,
  BTW_COMMAND_SLASH,
  BTW_PLUGIN_ID,
  BTW_SESSION_DOC,
  BTW_SLOT_ID,
  BTW_TAG,
  type BtwAskResult,
  type BtwDismissOutput,
  type BtwKeepOutput,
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

const TIMEOUT = { timeout: 60_000 } as const

interface BtwIntegrationEnv {
  dataDir: string
  faux: FauxProviderHandle
  app: Awaited<ReturnType<typeof createHelmx>>
  turnContexts: ConversationTurnContextEvent[]
  holdToolDeferred: { current: Deferred<string> | undefined }
  searchHost: (query: string) => Promise<Array<{ conversationId: number }>>
  spawnFrom: (parentConversationId: number) => Promise<unknown>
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

  await app.kernel.plugins.register({
    id: 'test:btw-observer',
    definePlugin(ctx) {
      hostSearchFn = (query) => ctx.host.searchConversations(query)
      hostSpawnFn = (parentConversationId) =>
        ctx.host.spawnAgent({
          parentConversationId,
          prompt: 'nested spawn probe',
        })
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
    async close() {
      holdToolDeferred.current?.reject(new Error('env closed'))
      await app.close().catch(() => {})
      await cleanupDir(dataDir)
    },
  }
}

let env: BtwIntegrationEnv

before(async () => {
  env = await openBtwIntegrationEnv()
}, TIMEOUT)

after(async () => {
  await env?.close()
}, TIMEOUT)

function readBtwDoc(conversationId: number): BtwSessionState | null {
  return (
    (env.app.kernel.plugins.getPublicSessionDoc(BTW_PLUGIN_ID, BTW_SESSION_DOC, conversationId)
      .value as BtwSessionState | null) ?? null
  )
}

test('builtin:btw integration: keepOpen multi-turn cache reuse, zero XML prompt, agent_spawn block, and keep promotion', TIMEOUT, async () => {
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

test('builtin:btw integration: dismiss destroys #btw with zero FTS5 residue and ask on #btw replaces from parent', TIMEOUT, async () => {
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

test('builtin:btw integration: CLI default keepOpen:false reaps immediately, works while parent busy, and handles empty/reset parents', TIMEOUT, async () => {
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

test('builtin:btw integration: Plan Mode enforces read-only tools and blocks non-idempotent run_action across turns 1 & 2', TIMEOUT, async () => {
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

test('builtin:btw integration: stop respects keepOpen, and disabling plugin removes surfaces immediately', TIMEOUT, async () => {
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
})
