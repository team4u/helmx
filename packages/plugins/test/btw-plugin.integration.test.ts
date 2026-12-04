/**
 * builtin:btw real composition-root integration tests (`createHelmx` + `faux` provider):
 * 1. Normal `/btw` on a populated parent conversation: full tools, byte-identical prompt-prefix cache
 *    (`prefixSha256`), parent history & SQLite/FTS5 untouched, immediate `#btw` reaping, and `dismiss`.
 * 2. Concurrent `/btw` while parent conversation is `working`.
 * 3. Empty & `/clear` (`resetConversation`) parent fallback (`createConversation`, `prefixInherited: false`).
 * 4. Plan Mode respect: `#btw` strips write/plan/steps/ask tools, injects `<btw_plan_mode>`, and blocks
 *    non-idempotent `run_action` calls via `CONVERSATION_ACTION_GUARD_CAPABILITY_ID`.
 * 5. `stop` aborts in-flight `/btw` and reaps `#btw` cleanly.
 * 6. Disabling `builtin:btw` removes `/btw` command, actions, and `btw-overlay` slot immediately.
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
  BTW_ACTION_STOP,
  BTW_COMMAND_SLASH,
  BTW_PLUGIN_ID,
  BTW_SESSION_DOC,
  type BtwSessionSnapshot,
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

  // Prevent background first-turn title generation from consuming faux responses
  if (app.kernel.plugins.get('builtin:title')?.enabled) {
    await app.kernel.plugins.setConfig('builtin:title', { autoTitle: false })
  }

  const turnContexts: ConversationTurnContextEvent[] = []
  const holdToolDeferred: { current: Deferred<string> | undefined } = { current: undefined }
  let hostSearchFn: ((query: string) => Promise<Array<{ conversationId: number }>>) | undefined

  await app.kernel.plugins.register({
    id: 'test:btw-observer',
    definePlugin(ctx) {
      hostSearchFn = (query) => ctx.host.searchConversations(query)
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

function readBtwDoc(conversationId: number): BtwSessionSnapshot | null {
  return (env.app.kernel.plugins.getPublicSessionDoc(BTW_PLUGIN_ID, BTW_SESSION_DOC, conversationId).value as BtwSessionSnapshot | null) ?? null
}

test('builtin:btw integration: prefix cache parity, tool calls, zero parent/FTS5 residue, and dismiss', TIMEOUT, async () => {
  const { kernel } = env.app
  const summary = kernel.plugins.get(BTW_PLUGIN_ID)
  assert.ok(summary && summary.enabled, 'builtin:btw must be registered and enabled by default')

  const parent = await kernel.conversations.createConversation({ title: 'Parent session' })

  env.faux.setResponses([
    fauxAssistantMessage('Parent reply acknowledging baseline context.'),
    fauxAssistantMessage(
      [fauxToolCall('read', { path: 'sample-note.txt' })],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage('Answer from btw: UNIQUE_BTW_SEARCH_MARKER_789 in sample-note.txt.'),
  ])

  await kernel.conversations.submitInput(parent.id, 'Establish initial parent history')
  await kernel.conversations.waitForIdle(parent.id)

  const parentReceipt = env.turnContexts.filter((c) => c.conversationId === parent.id).at(-1)
  assert.ok(parentReceipt !== undefined, 'parent turn_context receipt must exist')
  const detailBefore = await kernel.conversations.getConversationDetail(parent.id, { limit: 100 })

  const beforeIdx = env.turnContexts.length
  const btwResult = (await kernel.plugins.invokeAction(
    BTW_PLUGIN_ID,
    BTW_ACTION_ASK,
    { question: 'Check sample-note.txt quickly', conversationId: parent.id },
  )) as BtwSessionSnapshot

  assert.equal(btwResult.status, 'completed')
  assert.equal(btwResult.parentConversationId, parent.id)
  assert.equal(btwResult.prefixInherited, true)
  assert.equal(btwResult.btwConversationId, undefined, 'ephemeral conversation ID must clear on settle')
  assert.match(btwResult.answer, /UNIQUE_BTW_SEARCH_MARKER_789/)
  assert.ok(btwResult.toolCalls.some((t) => t.name === 'read' && t.status === 'done'))
  assert.ok(btwResult.usage !== undefined)

  // Prompt prefix cache parity against parent conversation
  const btwTurnContexts = env.turnContexts.slice(beforeIdx).filter((c) => c.conversationId !== parent.id)
  assert.ok(btwTurnContexts.length >= 1)
  const btwReceipt = btwTurnContexts[0]!
  assert.equal(btwReceipt.prefixSha256, parentReceipt.prefixSha256, 'same-model /btw must match parent prefixSha256')
  assert.equal(btwReceipt.sectionsSha256, parentReceipt.sectionsSha256)
  assert.equal(btwReceipt.toolsSha256, parentReceipt.toolsSha256)

  // Parent JSONL history completely untouched
  const detailAfter = await kernel.conversations.getConversationDetail(parent.id, { limit: 100 })
  assert.equal(detailAfter.entries.length, detailBefore.entries.length, 'parent entries count must stay unchanged')

  // Ephemeral `#btw` conversation immediately reaped (zero conversation list & FTS5 search residue)
  const surviving = kernel.conversations.listConversations()
  assert.equal(surviving.some((c) => c.tags.includes('btw')), false, 'no btw conversation may survive')
  const searchHits = await env.searchHost('UNIQUE_BTW_SEARCH_MARKER_789')
  assert.equal(searchHits.length, 0, 'FTS5 search must not retain deleted btw messages')

  // Public session doc matches & dismiss clears cleanly
  assert.equal(readBtwDoc(parent.id)?.id, btwResult.id)
  const dismissRes = (await kernel.plugins.invokeAction(
    BTW_PLUGIN_ID,
    BTW_ACTION_DISMISS,
    { conversationId: parent.id },
  )) as { dismissed: boolean }
  assert.equal(dismissRes.dismissed, true)
  assert.equal(readBtwDoc(parent.id), null)
})

test('builtin:btw integration: works concurrently while parent conversation is working', TIMEOUT, async () => {
  const { kernel } = env.app
  const parent = await kernel.conversations.createConversation({ title: 'Busy parent' })
  const hold = deferred<string>()
  env.holdToolDeferred.current = hold

  // Route responses by inspecting whether prompt belongs to ephemeral `/btw` vs parent turn
  let parentDoneSent = false
  let btwIdx = 0
  env.faux.setResponses([
    () => fauxAssistantMessage([fauxToolCall('test_hold', {})], { stopReason: 'toolUse' }),
    (context) => {
      const promptText = JSON.stringify(context.messages)
      if (promptText.includes('<btw_ephemeral_side_question>')) {
        btwIdx += 1
        return fauxAssistantMessage(`Concurrent btw answer #${btwIdx}`)
      }
      parentDoneSent = true
      return fauxAssistantMessage('Parent work completed after btw.')
    },
    (context) => {
      const promptText = JSON.stringify(context.messages)
      if (promptText.includes('<btw_ephemeral_side_question>')) {
        btwIdx += 1
        return fauxAssistantMessage(`Concurrent btw answer #${btwIdx}`)
      }
      parentDoneSent = true
      return fauxAssistantMessage('Parent work completed after btw.')
    },
  ])

  await kernel.conversations.submitInput(parent.id, 'Start long parent tool')
  await waitFor(() => kernel.conversations.getConversation(parent.id).status === 'working', { timeoutMs: 10_000 })

  const btwRes = (await kernel.plugins.invokeAction(
    BTW_PLUGIN_ID,
    BTW_ACTION_ASK,
    { question: 'Side query while working', conversationId: parent.id },
  )) as BtwSessionSnapshot
  assert.equal(btwRes.status, 'completed')
  assert.match(btwRes.answer, /Concurrent btw answer/)
  assert.equal(parentDoneSent, false, 'parent must still be blocked on test_hold')
  assert.equal(kernel.conversations.getConversation(parent.id).status, 'working')

  hold.resolve('hold finished')
  env.holdToolDeferred.current = undefined
  await kernel.conversations.waitForIdle(parent.id)
  assert.equal(parentDoneSent, true)
})

test('builtin:btw integration: falls back cleanly on empty and reset parent conversations', TIMEOUT, async () => {
  const { kernel } = env.app
  const emptyConv = await kernel.conversations.createConversation({ title: 'Brand new empty' })

  env.faux.setResponses([
    fauxAssistantMessage('Fallback reply for empty parent.'),
    fauxAssistantMessage('After reset reply.'),
  ])

  const resEmpty = (await kernel.plugins.invokeAction(
    BTW_PLUGIN_ID,
    BTW_ACTION_ASK,
    { question: 'Can you answer before first message?', conversationId: emptyConv.id },
  )) as BtwSessionSnapshot
  assert.equal(resEmpty.status, 'completed')
  assert.equal(resEmpty.prefixInherited, false)
  assert.equal(resEmpty.answer, 'Fallback reply for empty parent.')
  assert.equal(kernel.conversations.listConversations().some((c) => c.tags.includes('btw')), false)

  // Now test after /clear (resetConversation)
  env.faux.setResponses([
    fauxAssistantMessage('Turn before reset'),
    fauxAssistantMessage('Fallback after reset'),
  ])
  await kernel.conversations.submitInput(emptyConv.id, 'Message before reset')
  await kernel.conversations.waitForIdle(emptyConv.id)
  await kernel.conversations.resetConversation(emptyConv.id)

  const resAfterReset = (await kernel.plugins.invokeAction(
    BTW_PLUGIN_ID,
    BTW_ACTION_ASK,
    { question: 'After /clear question', conversationId: emptyConv.id },
  )) as BtwSessionSnapshot
  assert.equal(resAfterReset.status, 'completed')
  assert.equal(resAfterReset.prefixInherited, false)
  assert.equal(resAfterReset.answer, 'Fallback after reset')
})

test('builtin:btw integration: Plan Mode enforces read-only tools and blocks non-idempotent run_action', TIMEOUT, async () => {
  const { kernel } = env.app
  const conv = await kernel.conversations.createConversation({ title: 'Planned parent' })

  // Enter planning mode on parent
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
          input: { note: 'should be blocked' },
        }),
      ],
      { stopReason: 'toolUse' },
    ),
    fauxAssistantMessage('Blocked by Plan Mode read-only guard as expected.'),
  ])

  const res = (await kernel.plugins.invokeAction(
    BTW_PLUGIN_ID,
    BTW_ACTION_ASK,
    { question: 'Try writing in plan mode', conversationId: conv.id },
  )) as BtwSessionSnapshot

  assert.equal(res.status, 'completed')
  assert.equal(res.prefixInherited, false, 'read-only Plan Mode must disable frozen normal-mode prefix')
  assert.ok(
    res.toolCalls.some(
      (t) =>
        t.name === 'run_action' &&
        t.status === 'error' &&
        (t.summary ?? '').includes('Cannot execute non-idempotent action'),
    ),
    `expected non-idempotent run_action to be blocked, got ${JSON.stringify(res.toolCalls)}`,
  )

  const btwReceipt = env.turnContexts.slice(beforeIdx).find((c) => c.conversationId !== conv.id)
  assert.ok(btwReceipt !== undefined)
  assert.ok(btwReceipt.sections.some((s) => s.id === 'btw.plan-mode'))
  for (const forbidden of ['write', 'edit', 'update_steps', 'plan_save', 'plan_propose', 'ask_user']) {
    assert.equal(btwReceipt.toolNames.includes(forbidden), false, `forbidden tool ${forbidden} leaked into Plan /btw`)
  }
})

test('builtin:btw integration: stop aborts in-flight /btw and disabling plugin removes surfaces', TIMEOUT, async () => {
  const { kernel } = env.app
  const conv = await kernel.conversations.createConversation({ title: 'Stoppable btw' })

  const hold = deferred<string>()
  env.holdToolDeferred.current = hold
  env.faux.setResponses([
    fauxAssistantMessage([fauxToolCall('test_hold', {})], { stopReason: 'toolUse' }),
    fauxAssistantMessage('Should never reach after abort'),
  ])

  const workingSnap = (await kernel.plugins.invokeAction(
    BTW_PLUGIN_ID,
    BTW_ACTION_ASK,
    { question: 'Hold until stopped', conversationId: conv.id, wait: false },
  )) as BtwSessionSnapshot
  assert.equal(workingSnap.status, 'working')
  assert.ok(workingSnap.btwConversationId !== undefined)

  await waitFor(
    () => kernel.conversations.listConversations().some((c) => c.id === workingSnap.btwConversationId),
    { timeoutMs: 10_000 },
  )

  const stopRes = (await kernel.plugins.invokeAction(
    BTW_PLUGIN_ID,
    BTW_ACTION_STOP,
    { conversationId: conv.id },
  )) as { stopped: boolean; snapshot: BtwSessionSnapshot | null }
  env.holdToolDeferred.current = undefined

  assert.equal(stopRes.stopped, true)
  assert.equal(stopRes.snapshot?.status, 'aborted')
  assert.equal(stopRes.snapshot?.btwConversationId, undefined)
  assert.equal(
    kernel.conversations.listConversations().some((c) => c.id === workingSnap.btwConversationId),
    false,
    'stopped #btw conversation must be immediately reaped',
  )

  // Disabling builtin:btw removes command, actions, and slot immediately
  await kernel.plugins.disable(BTW_PLUGIN_ID)
  assert.equal(
    kernel.plugins.listUi().some((u) => u.pluginId === BTW_PLUGIN_ID),
    false,
    'disabled builtin:btw must remove command and slot',
  )
  assert.equal(
    kernel.plugins
      .listUi()
      .some((u) => u.pluginId === BTW_PLUGIN_ID && (u.spec as { target?: string }).target === COMPOSER_DOCK_SLOT),
    false,
  )
  await assert.rejects(
    kernel.plugins.invokeAction(BTW_PLUGIN_ID, BTW_ACTION_ASK, {
      question: 'Should fail when disabled',
      conversationId: conv.id,
    }),
  )

  // Re-enable cleanly so subsequent checks/cleanup stay consistent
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
})
