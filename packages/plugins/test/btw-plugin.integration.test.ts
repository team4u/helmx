/**
 * builtin:btw real composition-root integration tests (`createHelmx` + `faux` provider):
 * keepOpen multi-turn tool isolation & keep promotion, dismiss + FTS5 cleanup, CLI busy/reset fallback,
 * multi-turn Plan Mode guard, stop + disable cleanup, cross-profile `/btw @reviewer` & selective join,
 * and Hub restart hydration (idle, in-flight resume, expired/keepOpen:false reap, force-disable orphan cleanup).
 */
import { workspaceFileRef } from '@helmx/protocol/browser'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterAll, beforeAll, test, vi } from 'vitest'
import { fauxAssistantMessage, type FauxResponseFactory } from '@earendil-works/pi-ai/providers/faux'
import {
  COMPOSER_DOCK_SLOT, DISPATCH_TOOLS_CAPABILITY_ID, INTERACTION_TOOLS_CAPABILITY_ID, HelmxError, s,
  type ConversationInput, type ConversationTurnContextEvent,
} from '@helmx/protocol'
import type { KernelRuntime } from '@helmx/kernel'
import {
  createBtwPlugin, BTW_ACTION_ASK, BTW_ACTION_DISMISS, BTW_ACTION_JOIN, BTW_ACTION_KEEP, BTW_ACTION_STOP, BTW_ACTION_TURNS,
  BTW_COMMAND_SLASH, BTW_JOIN_RENDERER_ID, BTW_JOIN_REPORT_RENDERER, BTW_KV_NAMESPACE,
  BTW_PLUGIN_ID, BTW_SESSION_DOC, BTW_SLOT_ID, BTW_TAG, type BtwAskInput, type BtwAskResult, type BtwDismissOutput,
  type BtwJoinOutput, type BtwKeepOutput, type BtwKvRecord, type BtwSessionState, type BtwStopOutput, type BtwTurnsOutput,
} from '../src/btw.js'
import { createProjectsPlugin } from '../src/projects.js'
import { DEFAULT_PROJECT_ID, PROJECTS_PLUGIN_ID } from '../src/projects/contracts.js'
import { createPlanPlugin, PLAN_PLUGIN_ID } from '../src/plan.js'
import {
  assertRejectsCode, cleanupDir, deferred, fauxToolMsg, makeFauxProvider, makeTempDir, useTempDir, waitFor,
  type Deferred, type FauxProviderHandle,
} from './helpers/plugin-test-env.js'
import { openHelmxApp } from './helpers/hub-app-harness.js'

const btwInvoke = <T>(k: KernelRuntime, action: string, input: Record<string, unknown>) =>
  k.plugins.invokeAction(BTW_PLUGIN_ID, action, input) as Promise<T>
const askBtw = (k: KernelRuntime, conversationId: number, question: string, options: Omit<BtwAskInput, 'question' | 'conversationId'> = {}) =>
  btwInvoke<BtwAskResult>(k, BTW_ACTION_ASK, { question, conversationId, ...options })
const readBtwDocOn = (k: KernelRuntime, cid: number): BtwSessionState | null =>
  (k.plugins.getPublicSessionDoc(BTW_PLUGIN_ID, BTW_SESSION_DOC, cid).value as BtwSessionState | null) ?? null

async function seedTurn(k: KernelRuntime, cid: number, text: string) {
  await k.conversations.submitInput(cid, text); await k.conversations.waitForIdle(cid)
}
async function findJoinReportText(k: KernelRuntime, cid: number): Promise<string> {
  const detail = await k.conversations.getConversationDetail(cid, { limit: 100 })
  const entry = [...detail.entries].reverse().find((e) => e.kind === 'helmx.input' && (e.data as { meta?: { renderer?: unknown } } | null)?.meta?.renderer === BTW_JOIN_REPORT_RENDERER)
  assert.ok(entry !== undefined)
  return (entry.data as { text?: string }).text ?? ''
}
function readBtwKvRows(dataDir: string): Array<{ key: string; value: BtwKvRecord }> {
  const db = new DatabaseSync(join(dataDir, 'state.sqlite'), { readOnly: true })
  try {
    return (db.prepare('SELECT key, value_json FROM helmx_plugin_kv WHERE plugin_id = ? AND namespace = ?').all(BTW_PLUGIN_ID, BTW_KV_NAMESPACE) as Array<{ key: string; value_json: string }>)
      .map((r) => ({ key: r.key, value: JSON.parse(r.value_json) as BtwKvRecord }))
  } finally { db.close() }
}

let env!: {
  dataDir: string; faux: FauxProviderHandle; kernel: KernelRuntime
  turnContexts: ConversationTurnContextEvent[]; holdToolDeferred: { current: Deferred<string> | undefined }
  searchHost: (q: string) => Promise<Array<{ conversationId: number }>>
  spawnFrom: (pid: number) => Promise<unknown>
  saveProfile: (p: { id: string; name?: string; model?: string; managedByPlugin?: string; system?: string }) => Promise<unknown>
  close: () => Promise<void>
}

beforeAll(async () => {
  const dataDir = await makeTempDir('helmx-btw-it-')
  writeFileSync(join(dataDir, 'sample-note.txt'), 'secret-free diagnostic content\n')
  const { faux, kernel, close: closeApp } = await openHelmxApp({ dataDir, fauxOptions: { models: [{ id: 'faux-1' }, { id: 'faux-alt', name: 'Alt' }] } })
  await kernel.plugins.setConfig('builtin:title', { autoTitle: false })
  const turnContexts: ConversationTurnContextEvent[] = []
  const holdToolDeferred: { current: Deferred<string> | undefined } = { current: undefined }
  let searchHost!: typeof env.searchHost; let spawnFrom!: typeof env.spawnFrom; let saveProfile!: typeof env.saveProfile

  await kernel.plugins.register({
    id: 'test:btw-observer',
    definePlugin(ctx) {
      searchHost = async (q) => (await ctx.host.searchConversations(q)).hits
      spawnFrom = (pid) => ctx.host.spawnAgent({ parentConversationId: pid, prompt: 'nested probe' })
      saveProfile = (p) => ctx.host.profiles.save(p)
      ctx.host.onEvent('conversation.turn_context', (ev) => { turnContexts.push(ev) })
      ctx.tool({
        name: 'test_hold', description: 'Hold turn', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        async execute(_i, tc) {
          const d = holdToolDeferred.current; if (!d) return 'released'
          const onA = () => d.reject(new HelmxError('aborted', 'aborted', 409))
          tc.signal?.addEventListener('abort', onA, { once: true })
          try { return await d.promise } finally { tc.signal?.removeEventListener('abort', onA) }
        },
      })
      ctx.action<{ note: string }, { ok: boolean }>({
        id: 'non_idempotent_write', description: 'Mutating action', visibility: 'public', idempotent: false,
        inputSchema: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'], additionalProperties: false },
        outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
        handler: () => ({ ok: true }),
      })
    },
  })
  env = { dataDir, faux, kernel, turnContexts, holdToolDeferred, searchHost, spawnFrom, saveProfile, close: async () => { holdToolDeferred.current?.reject(new Error('closed')); await closeApp(); await cleanupDir(dataDir) } }
})

afterAll(async () => { await env?.close() })

test('ordinary side-question follow-ups require host tools until promotion', async t => {
  const { kernel, faux } = await openHelmxApp({ t, builtinFactories: [createProjectsPlugin, createBtwPlugin] })
  const { conversations } = kernel
  const external = makeFauxProvider({ provider: 'remote', models: [{ id: 'agent' }] })
  await kernel.plugins.register({ id: 'test:remote', definePlugin(ctx) {
    ctx.provider(external.provider, { executionMode: 'agent_turn' })
  } })
  const parent = await conversations.createConversation()
  faux.setResponses([fauxAssistantMessage('ready'), fauxAssistantMessage('continued')])
  const side = await askBtw(kernel, parent.id, 'open', { keepOpen: true })
  const id = side.btwConversationId!
  assert.ok(!side.readOnly && conversations.getConversation(id).requiresHostTools)
  const model = 'remote/agent'
  for (const request of [
    () => conversations.updateConversation(id, { model }),
    () => conversations.setConversationRuntimeModel(id, { model }),
    () => conversations.submitInput(id, 'once', { model }),
    () => conversations.submitInput(id, 'persist', { model, modelScope: 'session' }),
  ]) await assertRejectsCode(request, 'conversation_model_unsupported', 409)
  await seedTurn(kernel, id, 'normal follow-up')
  assert.equal(conversations.getConversation(id).model, parent.model)
  await btwInvoke(kernel, BTW_ACTION_KEEP, { conversationId: id })
  assert.equal(conversations.getConversation(id).requiresHostTools, false)
  assert.equal((await conversations.updateConversation(id, { model })).model, model)
})

test('keepOpen independent prefix, keep promotion, dismiss FTS5 cleanup, CLI busy/reset fallback, Plan Mode, stop & disable', async () => {
  const { kernel } = env
  assert.ok(kernel.plugins.get(BTW_PLUGIN_ID)?.enabled)

  // 1) keepOpen multi-turn tool isolation, zero-XML prompt, agent_spawn 409, keep promotion
  const p1 = await kernel.conversations.createConversation({ title: 'Parent 1' })
  const seenUserTexts: string[] = []
  env.faux.setResponses([
    fauxAssistantMessage('Parent ack.'),
    (ctx) => {
      const m = [...ctx.messages].reverse().find((x) => x.role === 'user')
      seenUserTexts.push(typeof m?.content === 'string' ? m.content : Array.isArray(m?.content) ? m.content.filter((b) => b.type === 'text').map((b) => ('text' in b ? b.text : '')).join('') : '')
      return fauxToolMsg('read', { path: 'sample-note.txt' })
    },
    fauxAssistantMessage('Turn 1 btw.'), fauxAssistantMessage('Turn 2 btw.'),
  ])
  await seedTurn(kernel, p1.id, 'Establish baseline')
  const parentReceipt = env.turnContexts.filter((c) => c.conversationId === p1.id).at(-1)!
  const beforeIdx = env.turnContexts.length
  const r1 = await askBtw(kernel, p1.id, 'Check sample-note.txt quickly', { keepOpen: true })
  assert.ok(r1.status === 'completed' && r1.keepOpen && seenUserTexts[0] === 'Check sample-note.txt quickly')
  const btw1 = r1.btwConversationId!
  await seedTurn(kernel, btw1, 'Follow up?')
  const receipts1 = env.turnContexts.slice(beforeIdx).filter((c) => c.conversationId === btw1)
  assert.ok(receipts1.length >= 2 && receipts1.every((r) => r.prefixSha256 !== parentReceipt.prefixSha256))
  await assertRejectsCode(() => env.spawnFrom(btw1), 'btw_spawn_forbidden', 409)
  const kept = await btwInvoke<BtwKeepOutput>(kernel, BTW_ACTION_KEEP, { conversationId: btw1 })
  assert.ok(kept.kept && kept.title === 'Check sample-note.txt quickly' && kernel.conversations.getConversation(btw1).ownedBy === 'human' && !kernel.conversations.getConversation(btw1).tags.includes(BTW_TAG) && readBtwDocOn(kernel, p1.id) === null)

  // 2) Replace from inside #btw + dismiss FTS5 cleanup
  const p2 = await kernel.conversations.createConversation({ title: 'Dismissible' })
  env.faux.setResponses([fauxAssistantMessage('Base'), fauxAssistantMessage('UNIQUE_BTW_DISMISS_456'), fauxAssistantMessage('Replaced')])
  await seedTurn(kernel, p2.id, 'Hello')
  const a1 = await askBtw(kernel, p2.id, 'First', { keepOpen: true })
  const a2 = await askBtw(kernel, a1.btwConversationId!, 'Second', { keepOpen: true })
  assert.ok(a2.btwConversationId !== a1.btwConversationId && a2.parentConversationId === p2.id && !kernel.conversations.listConversations().some((c) => c.id === a1.btwConversationId))
  assert.deepEqual(await btwInvoke<BtwDismissOutput>(kernel, BTW_ACTION_DISMISS, { conversationId: a2.btwConversationId! }), { dismissed: true, btwConversationId: a2.btwConversationId! })
  assert.equal((await env.searchHost('UNIQUE_BTW_DISMISS_456')).length, 0)

  // 3) CLI keepOpen:false while parent busy + reset fallback
  const p3 = await kernel.conversations.createConversation({ title: 'Busy' })
  const hold = deferred<string>(); env.holdToolDeferred.current = hold
  let holdStarted = false; let parentDone = false
  const route = (ctx: { messages: unknown[] }) => {
    if (JSON.stringify(ctx.messages).includes('UNIQUE_BUSY_Q')) return fauxAssistantMessage('Concurrent CLI answer')
    if (!holdStarted) { holdStarted = true; return fauxToolMsg('test_hold', {}) }
    parentDone = true; return fauxAssistantMessage('Parent done.')
  }
  env.faux.setResponses([route, route, route])
  await kernel.conversations.submitInput(p3.id, 'Start hold')
  await waitFor(() => holdStarted && kernel.conversations.getConversation(p3.id).status === 'working', { timeoutMs: 10_000 })
  const busyRes = await askBtw(kernel, p3.id, 'UNIQUE_BUSY_Q')
  assert.ok(busyRes.status === 'completed' && !busyRes.keepOpen && busyRes.btwConversationId === undefined && !parentDone)
  hold.resolve('done'); env.holdToolDeferred.current = undefined
  await kernel.conversations.waitForIdle(p3.id); assert.equal(parentDone, true)
  await kernel.conversations.resetConversation(p3.id)
  env.faux.setResponses([fauxAssistantMessage('Fallback')])
  const afterRst = await askBtw(kernel, p3.id, 'After reset')
  assert.ok(afterRst.answer === 'Fallback')

  // 4) Plan Mode across turns 1 & 2
  const pPlan = await kernel.conversations.createConversation({ title: 'Planned' })
  await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', { conversationId: pPlan.id, mode: 'planning' })
  const planIdx = env.turnContexts.length
  env.faux.setResponses([
    fauxToolMsg('run_action', { actionId: 'test:btw-observer.non_idempotent_write', input: { note: 't1' } }), fauxAssistantMessage('T1 blocked.'),
    fauxToolMsg('run_action', { actionId: 'test:btw-observer.non_idempotent_write', input: { note: 't2' } }), fauxAssistantMessage('T2 blocked.'),
  ])
  const planRes = await askBtw(kernel, pPlan.id, 'Write in plan', { keepOpen: true })
  assert.ok(planRes.readOnly && planRes.toolCalls.some((t) => t.name === 'run_action' && t.status === 'error'))
  await seedTurn(kernel, planRes.btwConversationId!, 'Try turn 2')
  const blockedHits = (await kernel.conversations.getConversationDetail(planRes.btwConversationId!, { limit: 100 })).entries.filter((e) => e.kind === 'pi.tool-result' && JSON.stringify(e.model).includes('Cannot execute non-idempotent action'))
  assert.equal(blockedHits.length, 2)
  for (const rc of env.turnContexts.slice(planIdx).filter((c) => c.conversationId === planRes.btwConversationId!)) {
    assert.ok(rc.sections.some((s) => s.id === 'btw.plan-mode') && !rc.toolNames.includes('write') && !rc.toolNames.includes('subagent'))
  }
  await btwInvoke(kernel, BTW_ACTION_DISMISS, { conversationId: planRes.btwConversationId! })

  // 5) stop (keepOpen:true vs false) & disable/re-enable
  for (const keepOpen of [true, false] as const) {
    const hStop = deferred<string>(); env.holdToolDeferred.current = hStop
    env.faux.setResponses([fauxToolMsg('test_hold', {}), fauxAssistantMessage('Never')])
    const w = await askBtw(kernel, p3.id, `Stop ${keepOpen}`, { keepOpen, wait: false })
    await waitFor(() => kernel.conversations.listConversations().some((c) => c.id === w.btwConversationId!), { timeoutMs: 10_000 })
    const st = await btwInvoke<BtwStopOutput>(kernel, BTW_ACTION_STOP, { conversationId: p3.id })
    env.holdToolDeferred.current = undefined
    assert.deepEqual({ stopped: st.stopped, keptOpen: st.keptOpen, exists: kernel.conversations.listConversations().some((c) => c.id === w.btwConversationId!) }, { stopped: true, keptOpen: keepOpen, exists: keepOpen })
    if (keepOpen) {
      assert.equal(readBtwDocOn(kernel, p3.id)?.interruption, 'aborted')
      assert.equal(readBtwDocOn(kernel, w.btwConversationId!)?.interruption, 'aborted')
      env.faux.setResponses([fauxAssistantMessage('Now done.')])
      await seedTurn(kernel, w.btwConversationId!, 'Continue')
      assert.equal(readBtwDocOn(kernel, p3.id)?.interruption, undefined)
      await btwInvoke(kernel, BTW_ACTION_DISMISS, { conversationId: w.btwConversationId! })
    }
  }
  await kernel.plugins.disable(BTW_PLUGIN_ID)
  assert.equal(kernel.plugins.listUi().some((u) => u.pluginId === BTW_PLUGIN_ID), false)
  await assert.rejects(askBtw(kernel, p3.id, 'fail'))
  await kernel.plugins.enable(BTW_PLUGIN_ID)
  const ui = kernel.plugins.listUi().filter((u) => u.pluginId === BTW_PLUGIN_ID)
  assert.ok(ui.some((u) => u.surface === 'commandPalette' && (u.spec as { slash?: string }).slash === BTW_COMMAND_SLASH))
  assert.ok(ui.some((u) => u.surface === 'plugin.slot' && (u.spec as { id?: string; target?: string }).id === BTW_SLOT_ID && (u.spec as { target?: string }).target === COMPOSER_DOCK_SLOT))
  assert.ok(ui.some((u) => u.surface === 'timeline.renderer' && (u.spec as { id?: string }).id === BTW_JOIN_RENDERER_ID))
})

test('provider declarations protect direct tools, action aliases, discovery and collaboration mutations across a live fork', async () => {
  const { kernel, faux, turnContexts } = env
  const { plugins, conversations } = kernel
  const pluginId = 'test:btw-policy'
  const executed: string[] = []
  const schema = s.object({})
  await plugins.register({
    id: pluginId,
    definePlugin(ctx) {
      ctx.provide(DISPATCH_TOOLS_CAPABILITY_ID, { toolNames: ['other_delegate'] })
      ctx.provide(INTERACTION_TOOLS_CAPABILITY_ID, { toolNames: ['other_dialog'] })
      ctx.tool({ name: 'other_delegate', description: 'dispatch probe', inputSchema: schema,
        promptGuidelines: ['Forbidden dispatch guideline'], execute() { executed.push('delegate'); return 'ok' } })
      for (const [id, name, readOnly] of [['dialog', 'other_dialog', true], ['reset', 'other_reset', false], ['inspect', 'other_inspect', true]] as const) {
        ctx.action({ id, description: id, inputSchema: schema, outputSchema: schema, idempotent: true, readOnly,
          exposeAsTool: { name }, handler() { executed.push(id); return {} } })
      }
      ctx.action({ id: 'schedule', description: 'schedule probe', inputSchema: schema, outputSchema: schema,
        handler() { executed.push('schedule'); return {} } })
    },
  })
  await plugins.invokeAction('core:profiles', 'create', { id: 'btw-reader', resources: Array.from({ length: 13 }, (_, i) => ({
    id: `file-${i + 1}`, name: `File ${i + 1}`, kind: 'file', nodeId: 'local', path: join(env.dataDir, 'sample-note.txt'),
  })) })
  const parent = await conversations.createConversation({ title: 'Tool policy parent', profileId: 'btw-reader' })
  let prompt = ''
  faux.setResponses([
    fauxAssistantMessage('Ready.'),
    ctx => {
      prompt = JSON.stringify(ctx.messages.filter(m => m.role === 'system').map(m => m.sections))
      return fauxToolMsg('run_action', { discover: true, pluginId }, { id: 'discover' })
    },
    fauxToolMsg('run_action', { actionId: `${pluginId}.dialog`, describe: true }, { id: 'describe' }),
    fauxToolMsg('run_action', { actionId: `${pluginId}.dialog` }, { id: 'alias' }),
    fauxToolMsg('run_action', { actionId: `${pluginId}.reset` }, { id: 'mutation' }),
    fauxToolMsg('run_action', { actionId: `${pluginId}.inspect` }, { id: 'query' }),
    fauxToolMsg('other_delegate', {}, { id: 'direct' }),
    fauxAssistantMessage('Reviewed.'),
  ])
  await seedTurn(kernel, parent.id, 'Establish a permissive parent prefix')
  const base = turnContexts.find(c => c.conversationId === parent.id)!
  assert.ok(base.toolNames.includes('other_delegate') && base.sections.some(s => s.id === 'collaboration.guidance'))
  const side = await askBtw(kernel, parent.id, 'Check the result', { keepOpen: true })
  assert.equal(side.status, 'completed', side.error)
  const conversationId = side.btwConversationId!
  const context = { conversationId }
  const receipt = () => turnContexts.findLast(c => c.conversationId === conversationId)!
  for (const name of ['read', 'write', 'run_action', 'test_hold', 'other_inspect']) assert.ok(receipt().toolNames.includes(name), name)
  for (const name of ['other_delegate', 'other_dialog', 'other_reset', 'ask_user', 'update_steps', 'subagent', 'SubagentWorkflow', 'swarm_create_group', 'collaboration_send', 'collaboration_suggest_discussion']) {
    assert.ok(!receipt().toolNames.includes(name), name)
  }
  assert.doesNotMatch(prompt, /Forbidden dispatch guideline|test:btw-policy.schedule|<available_profiles>|collaboration.guidance|prompt.tools.ask_user|update_steps/)
  assert.match(prompt, /file-13/)
  assert.match(prompt, /core:profiles\.read_resource/)
  assert.doesNotMatch(prompt, /core:profiles\.get/)
  assert.deepEqual(executed, ['inspect'])
  const results = (await conversations.getConversationDetail(conversationId, { limit: 100 })).entries.filter(e => e.kind === 'pi.tool-result')
  assert.equal(results.length, 6)
  const catalog = JSON.stringify(results[0]!.model)
  assert.match(catalog, /test:btw-policy.inspect/)
  assert.doesNotMatch(catalog, /test:btw-policy\.(dialog|reset|schedule)/)
  assert.deepEqual(side.toolCalls.map(t => t.status), ['done', 'error', 'error', 'error', 'done', 'error'])
  for (const tool of ['other_delegate', 'other_dialog', `${pluginId}.dialog`, 'update_steps', 'plan_save', 'plan_propose', 'subagent', 'SubagentWorkflow']) {
    await assertRejectsCode(() => plugins.executeTool(tool, {}, context), 'conversation_scope_violation', 403)
  }
  for (const caller of [{ surface: 'run_action' }, { surface: 'plugin', callerPluginId: pluginId }, { surface: 'http', authKind: 'process' }] as const) {
    await assertRejectsCode(() => plugins.invokeAction(pluginId, 'reset', {}, context, caller), 'action_read_only_violation', 403)
    await assertRejectsCode(() => plugins.invokeAction(pluginId, 'dialog', {}, context, caller), 'conversation_scope_violation', 403)
  }
  const invoke = (owner: string, action: string, input: object) => {
    const entry = plugins.listActions(context.conversationId).find(m => m.pluginId === owner && m.id === action)
    return plugins.invokeAction(owner, action, input, { ...context, expectedContract: entry?.contract }, { surface: 'run_action' })
  }
  for (const [owner, action, input] of [
    ['builtin:collaboration', 'send', { text: 'probe', requestId: 'probe' }],
    ['builtin:collaboration', 'send', { intent: 'result', replyTo: 'a'.repeat(32), text: 'probe', requestId: 'reply' }],
    ['builtin:collaboration', 'wait', { wait: { kind: 'message' }, requestId: 'probe' }],
    ['builtin:collaboration', 'stop_waiting', { messageId: 'a'.repeat(32) }],
    ['builtin:workflow', 'run_graph', { script: 'return 1' }],
    ['builtin:workflow', 'subagent', { prompt: 'probe' }],
    ['builtin:plan', 'set_mode', { mode: 'planning' }],
    ['core:conversations', 'send', { conversationId: parent.id, text: 'probe' }],
    [BTW_PLUGIN_ID, 'keep', {}],
  ] as const) await assertRejectsCode(() => invoke(owner, action, input), 'action_read_only_violation', 403)
  // Explicit source IDs can also arrive without a model caller (e.g. from the Web).
  await assertRejectsCode(() => plugins.invokeAction('builtin:collaboration', 'send', { sourceConversationId: conversationId, text: 'probe', requestId: 'explicit' }), 'btw_spawn_forbidden', 409)
  await assertRejectsCode(() => plugins.invokeAction('builtin:workflow', 'run_graph', { conversationId, script: 'return 1' }), 'btw_spawn_forbidden', 409)
  const actions = plugins.listActions(conversationId).map(a => `${a.pluginId}.${a.id}`)
  for (const name of ['get', 'search']) assert.ok(actions.includes(`builtin:memory.${name}`))
  for (const name of ['read_text', 'grep']) assert.ok(actions.includes(`builtin:notes.${name}`))
  const note = await plugins.invokeAction('builtin:notes', 'create', { title: 'Reading continuation', content: 'one\ntwo\nthree' }) as { path: string }
  const page = await invoke('builtin:notes', 'read_text', { path: note.path, offset: 2, limit: 1 }) as { content: string }
  assert.equal(page.content.trim(), 'two')
  assert.ok(!('backlinks' in page))
  await invoke('builtin:notes', 'grep', { path: note.path, query: 'two' })
  for (const id of ['read', 'edit']) assert.ok(!actions.includes(`builtin:notes.${id}`))
  for (const name of ['list', 'catalog', 'read']) assert.ok(actions.includes(`core:skills.${name}`))
  for (const name of ['messages', 'waits', 'effects']) assert.ok(actions.includes(`builtin:collaboration.${name}`))
  for (const name of ['send', 'stop_waiting', 'withdraw', 'retry', 'handoff', 'takeover', 'publish_reply', 'wait', 'wait_cancel', 'effect', 'effect_cancel', 'effect_check']) assert.ok(!actions.includes(`builtin:collaboration.${name}`))
  for (const [owner, action] of [['collaboration', 'messages'], ['workflow', 'list'], ['swarm', 'list_groups'], ['plan', 'get'], ['steps', 'get']] as const) {
    await invoke(`builtin:${owner}`, action, {})
  }
  await plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', { conversationId: parent.id, mode: 'planning' })
  faux.setResponses([fauxToolMsg('write', { path: 'blocked.txt', content: 'blocked' }), fauxAssistantMessage('Inspected.'), fauxAssistantMessage('Promoted.')])
  await seedTurn(kernel, conversationId, 'Check again')
  assert.ok(receipt().sections.some(s => s.id === 'btw.plan-mode') && !receipt().toolNames.includes('write'))
  const last = (await conversations.getConversationDetail(conversationId, { limit: 100 })).entries.findLast(e => e.kind === 'pi.tool-result')!
  assert.match(JSON.stringify(last.model), /not allowed|unavailable/)
  await btwInvoke(kernel, BTW_ACTION_KEEP, context)
  await seedTurn(kernel, conversationId, 'Normal turn')
  assert.ok(receipt().toolNames.includes('other_delegate') && receipt().toolNames.includes('update_steps'))
  assert.ok(!receipt().sections.some(s => s.id.startsWith('btw.')))
  await invoke(pluginId, 'reset', {})
  assert.deepEqual(executed, ['inspect', 'reset'])
  await plugins.disable(pluginId)
})

test('local Plan Mode in a cross-profile side thread cannot advertise or execute unavailable tools', async () => {
  const { kernel, faux } = env
  const parent = await kernel.conversations.createConversation({ title: 'Local mode parent' })
  await env.saveProfile({ id: 'policy-peer', model: 'faux/faux-alt' })
  let prompt = ''
  let mention = ''
  faux.setResponses([ctx => {
    mention = JSON.stringify(ctx.messages.find(m => m.role === 'user')?.content)
    return fauxAssistantMessage('Ready.')
  }, ctx => {
    prompt = JSON.stringify(ctx.messages.filter(m => m.role === 'system').map(m => m.sections))
    return fauxAssistantMessage('Plan in text.')
  }])
  const id = (await askBtw(kernel, parent.id, 'Inspect', {
    profileId: 'policy-peer', keepOpen: true,
    references: [{ provider: 'builtin:mentions', kind: 'profile', id: `profile:${parent.profileId}`, label: `@${parent.profileId}` }],
  })).btwConversationId!
  assert.match(mention, /Dispatch is unavailable in this conversation/)
  assert.doesNotMatch(mention, /collaboration_send|swarm_dispatch_worker|SubagentWorkflow/)
  await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', { conversationId: id, mode: 'planning' })
  await seedTurn(kernel, id, 'Plan here')
  assert.match(prompt, /<plan_mode>/)
  assert.doesNotMatch(prompt, /plan_save|plan_propose|ask_user/)
  await assertRejectsCode(() => kernel.plugins.executeTool('test_hold', {}, { conversationId: id }), 'conversation_scope_violation', 403)
  await btwInvoke(kernel, BTW_ACTION_DISMISS, { conversationId: id })
})

test('draft uploads and references reach the side conversation, and first-turn overrides expire before follow-up', async () => {
  const { kernel, faux } = env
  const { conversations, artifacts } = kernel
  const parent = await conversations.createConversation({ title: 'Draft source' })
  const upload = await artifacts.writeUploaded(parent.id, { name: 'draft.txt', bytes: Buffer.from('draft contents') })
  const references = [{ ...workspaceFileRef(parent, 'sample-note.txt'), label: 'Sample note' }]
  await env.saveProfile({ id: 'draft-peer', model: 'faux/faux-alt' })
  faux.setResponses([fauxAssistantMessage('Parent ready.')])
  await seedTurn(kernel, parent.id, 'Baseline')
  for (const cross of [false, true]) {
    if (cross) await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', { conversationId: parent.id, mode: 'planning' })
    const settings: string[][] = []
    let firstPrompt = ''
    const recordSettings = () => {
      const child = conversations.getConversation(readBtwDocOn(kernel, parent.id)!.btwConversationId)
      settings.push([child.model, child.thinkingLevel])
      return fauxAssistantMessage('Reviewed.')
    }
    faux.setResponses([
      ctx => { firstPrompt = JSON.stringify(ctx.messages.at(-1)?.content); return recordSettings() },
      recordSettings,
    ])
    const result = await askBtw(kernel, parent.id, 'Check draft', {
      keepOpen: true, expectedScope: { pluginId: PROJECTS_PLUGIN_ID, id: DEFAULT_PROJECT_ID }, attachments: [upload.id], references,
      ...(cross ? { profileId: 'draft-peer', model: 'faux/faux-1' } : {}),
      thinkingLevel: 'low', nextTurnModel: 'faux/faux-alt', nextTurnThinkingLevel: 'high',
    })
    assert.equal(result.status, 'completed', result.error)
    assert.deepEqual([result.crossProfile, result.readOnly, result.model], [cross, cross, 'faux/faux-alt'])
    const id = result.btwConversationId!
    const [copy] = await artifacts.list(id)
    assert.ok(copy && copy.id !== upload.id && copy.conversationId === id)
    assert.equal(Buffer.from(await artifacts.readBuffer(copy.id)).toString(), 'draft contents')
    const detail = await conversations.getConversationDetail(id)
    const input = detail.entries.findLast(e => e.kind === 'helmx.input')!.data as ConversationInput
    assert.equal(input.origin, 'agent')
    assert.deepEqual(input.attachments?.map(a => a.id), [copy.id])
    assert.deepEqual(input.references, references)
    assert.ok(firstPrompt.includes('secret-free diagnostic content') && firstPrompt.includes('draft.txt'))
    await seedTurn(kernel, id, 'Follow up')
    assert.deepEqual(settings, [['faux/faux-alt', 'high'], ['faux/faux-1', 'low']])
    if (cross) {
      const turns = env.turnContexts.filter(c => c.conversationId === id)
      assert.ok(turns.length === 2 && turns.every(c => !c.toolNames.includes('write') && c.sections.some(s => s.id === 'btw.plan-mode')))
    }
    await btwInvoke(kernel, BTW_ACTION_DISMISS, { conversationId: id })
  }
  assert.deepEqual((await artifacts.list(parent.id)).map(a => a.id), [upload.id])
})

test('invalid draft fields and foreign attachments cannot leave a side conversation behind', async () => {
  const { kernel } = env
  const { conversations } = kernel
  const { id: conversationId } = await conversations.createConversation({ title: 'Draft owner' })
  const other = await conversations.createConversation({ title: 'Other owner' })
  const foreign = await kernel.artifacts.writeUploaded(other.id, { name: 'other.txt', bytes: Buffer.from('private') })
  const ids = () => conversations.listConversations().map(c => c.id).sort((a, b) => a - b)
  const before = ids()
  const ask = (draft: object) => btwInvoke(kernel, BTW_ACTION_ASK, { question: 'Review', conversationId, keepOpen: true, wait: false, ...draft })
  for (const draft of [
    { thinkingLevel: 'invalid' }, { nextTurnModel: 'missing-provider' }, { nextTurnThinkingLevel: 'invalid' },
    { attachments: [123] }, { references: [{ provider: 'core:workspace', id: 'sample-note.txt' }] },
  ]) await assertRejectsCode(() => ask(draft), 'validation_error', 400)
  await assertRejectsCode(() => ask({ attachments: [foreign.id] }), 'artifact_forbidden', 403)
  assert.deepEqual(ids(), before)
  assert.equal(readBtwDocOn(kernel, conversationId), null)
})

test('replacing a side question validates and reads its attachments before tearing it down', async () => {
  const { kernel, faux } = env
  const { conversations, artifacts } = kernel
  const parent = await conversations.createConversation({ title: 'Nested question' })
  faux.setResponses([fauxAssistantMessage('Ready'), fauxAssistantMessage('Reviewed')])
  const first = (await askBtw(kernel, parent.id, 'Prepare', { keepOpen: true })).btwConversationId!
  const file = await artifacts.writeUploaded(first, { name: 'side.txt', bytes: Buffer.from('side note') })
  const foreign = await artifacts.writeUploaded(parent.id, { name: 'parent.txt', bytes: Buffer.from('parent note') })
  const replace = (id: string) => askBtw(kernel, first, 'Review', { keepOpen: true, attachments: [id] })
  await assertRejectsCode(() => replace(foreign.id), 'artifact_forbidden', 403)
  assert.equal(readBtwDocOn(kernel, parent.id)?.btwConversationId, first)
  const second = (await replace(file.id)).btwConversationId!
  assert.ok(second !== first && !conversations.listConversations().some(c => c.id === first))
  const [copy] = await artifacts.list(second)
  assert.equal(Buffer.from(await artifacts.readBuffer(copy!.id)).toString(), 'side note')
  await btwInvoke(kernel, BTW_ACTION_DISMISS, { conversationId: second })
})

test('a steering message and original question share the final answer, and reset invalidates the selection', async () => {
  const { kernel, faux } = env
  const parent = await kernel.conversations.createConversation({ title: 'Steering' })
  const hold = deferred<string>()
  env.holdToolDeferred.current = hold
  faux.setResponses([fauxToolMsg('test_hold', {}), fauxAssistantMessage('Both answers.')])
  const { btwConversationId: id } = await askBtw(kernel, parent.id, 'Check A', { keepOpen: true, wait: false })
  assert.ok(id)
  try {
    await waitFor(() => kernel.conversations.getConversation(id).doing?.includes('test_hold') === true)
    await kernel.conversations.submitInput(id, 'Also check B', { whenBusy: 'steer' })
  } finally {
    hold.resolve('ready')
    env.holdToolDeferred.current = undefined
  }
  await kernel.conversations.waitForIdle(id)
  const { turns } = await btwInvoke<BtwTurnsOutput>(kernel, BTW_ACTION_TURNS, { conversationId: id })
  assert.deepEqual(turns.map(t => [t.question, t.answer]), [['Check A\n\nAlso check B', 'Both answers.']])
  await kernel.conversations.resetConversation(id)
  await assertRejectsCode(() => btwInvoke(kernel, BTW_ACTION_JOIN, { conversationId: id, turnIds: [turns[0]!.id], dismiss: true }), 'btw_turns_changed', 409)
  assert.ok(!kernel.conversations.getConversation(parent.id).lastEntryId)
  await btwInvoke(kernel, BTW_ACTION_DISMISS, { conversationId: id })
})

test('project /btw rebuilds its own prefix and routes default update_memory to the project before and after keep', async () => {
  const { kernel, faux, turnContexts } = env
  const { plugins, conversations } = kernel
  const projects = (action: string, input: object) => plugins.invokeAction('builtin:projects', action, input)
  const { id: projectId } = await projects('create', { name: 'btw-isolation' }) as { id: string }
  const parent = await conversations.createConversation({ title: 'Project parent', scope: { pluginId: PROJECTS_PLUGIN_ID, id: projectId } })
  const memory = async (scope: object) => (await plugins.invokeAction('builtin:memory', 'get', scope) as { content: string }).content
  const profile = { profileId: parent.profileId }
  const ask = (question: string) => askBtw(kernel, parent.id, question, { keepOpen: true })
  await plugins.invokeAction('builtin:memory', 'set', { projectId, text: 'initial project facts' })
  faux.setResponses([
    fauxAssistantMessage('Ready.'),
    fauxToolMsg('update_memory', { mode: 'replace', text: 'side project facts' }), fauxAssistantMessage('Updated.'),
    fauxToolMsg('update_memory', { mode: 'replace', text: 'kept project facts' }), fauxAssistantMessage('Updated again.'),
    fauxAssistantMessage('Moved.'),
  ])
  await seedTurn(kernel, parent.id, 'Set up project history')
  const before = await memory(profile)
  const result = await ask('Remember this in our project')
  const id = result.btwConversationId!
  assert.equal(conversations.getConversation(id).forkedFrom?.conversationId, parent.id)
  const original = turnContexts.find(c => c.conversationId === parent.id)!
  const side = turnContexts.find(c => c.conversationId === id)!
  const contextHash = (receipt: ConversationTurnContextEvent) => receipt.sections.find(s => s.id === 'projects.context')?.sha256
  assert.ok(contextHash(original))
  assert.equal(contextHash(side), contextHash(original))
  assert.equal(await memory({ projectId }), 'side project facts')
  assert.equal(await memory(profile), before)
  await btwInvoke(kernel, BTW_ACTION_KEEP, { conversationId: id })
  await seedTurn(kernel, id, 'Update it again')
  assert.equal(await memory({ projectId }), 'kept project facts')
  assert.equal(await memory(profile), before)

  await projects('move', { conversationId: parent.id, fromProjectId: projectId, projectId: DEFAULT_PROJECT_ID })
  const moved = await ask('What context applies now?')
  const after = turnContexts.find(c => c.conversationId === moved.btwConversationId)!
  assert.ok(contextHash(after) && contextHash(after) !== contextHash(original))
  assert.partialDeepStrictEqual(await projects('current', { conversationId: moved.btwConversationId }), { project: { id: DEFAULT_PROJECT_ID } })
  assert.partialDeepStrictEqual(await projects('current', { conversationId: id }), { project: { id: projectId } })
  await btwInvoke(kernel, BTW_ACTION_DISMISS, { conversationId: parent.id })
})

test('project /btw covers empty history and cross-profile peers, and preserves existing sessions on archive', async () => {
  const { kernel, faux } = env
  const { plugins, conversations } = kernel
  const { id: projectId } = await plugins.invokeAction('builtin:projects', 'create', { name: 'btw-empty' }) as { id: string }
  const { id: conversationId } = await conversations.createConversation({ title: 'Empty project parent', scope: { pluginId: PROJECTS_PLUGIN_ID, id: projectId } })
  await conversations.updateConversation(conversationId, { thinkingLevel: 'medium' })
  const ask = () => askBtw(kernel, conversationId, 'Context?', { keepOpen: true })
  faux.setResponses([fauxAssistantMessage('Ready.')])
  const result = await ask()
  assert.ok(result.btwConversationId)
  assert.equal(conversations.getConversation(result.btwConversationId).thinkingLevel, 'medium')
  const current = await plugins.invokeAction('builtin:projects', 'current', { conversationId: result.btwConversationId }) as { membership: { projectId: string } }
  assert.equal(current.membership.projectId, projectId)
  await btwInvoke(kernel, BTW_ACTION_DISMISS, { conversationId })
  await env.saveProfile({ id: 'observer', name: 'Observer', model: 'faux/faux-alt' })
  faux.setResponses([fauxAssistantMessage('Cross-profile reply.')])
  const cross = await askBtw(kernel, conversationId, '@observer Review', { keepOpen: true })
  assert.ok(cross.crossProfile)
  const peer = await plugins.invokeAction('builtin:projects', 'current', { conversationId: cross.btwConversationId }) as { membership: { projectId: string } }
  assert.equal(peer.membership.projectId, projectId)
  await plugins.invokeAction('builtin:projects', 'archive', { projectId })
  await assertRejectsCode(ask, 'project_archived', 409)
  assert.equal(readBtwDocOn(kernel, conversationId)?.btwConversationId, cross.btwConversationId)
  await btwInvoke(kernel, BTW_ACTION_DISMISS, { conversationId })
  const ids = () => conversations.listConversations().map(c => c.id).sort((a, b) => a - b)
  const before = ids()
  await assertRejectsCode(ask, 'project_archived', 409)
  assert.deepEqual(ids(), before)
  assert.equal(readBtwDocOn(kernel, conversationId), null)
})

test('cross-profile /btw @reviewer, selective join, and pi.reset isolation', async () => {
  const { kernel } = env
  await env.saveProfile({ id: 'reviewer', name: 'Reviewer', model: 'faux/faux-alt', system: 'Critical reviewer.' })
  await env.saveProfile({ id: 'ghost-owner', name: 'Inactive', managedByPlugin: 'test:inactive' })
  const parent = await kernel.conversations.createConversation({ title: 'Cross-profile parent' })
  await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', { conversationId: parent.id, mode: 'planning' })
  await kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'update_draft', { conversationId: parent.id, title: 'Queue Lock Plan', markdown: '1. Lock B before A' })
  env.faux.setResponses([fauxAssistantMessage('Parent asserts lock B then A is fine.')])
  await seedTurn(kernel, parent.id, 'Draft lock plan')

  await assertRejectsCode(() => askBtw(kernel, parent.id, '@unknown review', { keepOpen: true }), 'not_found', 404)
  await assertRejectsCode(() => askBtw(kernel, parent.id, 'review', { profileId: 'ghost-owner', keepOpen: true }), 'profile_owner_inactive', 409)

  let revCalls = 0; let captured: Array<{ role: string; content: unknown }> = []
  env.faux.setResponses([
    (ctx) => { revCalls += 1; captured = ctx.messages.map((m) => ({ role: m.role, content: m.content })); return fauxAssistantMessage('- Invert lock order\n- Clear timers') },
    fauxAssistantMessage('Parent ack join 1.'), fauxAssistantMessage('- Add regression test'), fauxAssistantMessage('Parent ack join 2.'),
  ])
  const cross = await askBtw(kernel, parent.id, '@reviewer Audit lock plan', { keepOpen: true })
  assert.ok(revCalls === 1 && cross.crossProfile && cross.readOnly && !captured.some((m) => m.role === 'assistant'))
  const uTxt = JSON.stringify(captured.find((m) => m.role === 'user')?.content ?? '')
  assert.ok(uTxt.includes('<upstream_context') && uTxt.includes('Queue Lock Plan') && uTxt.includes('Parent asserts lock B then A is fine.'))
  await assertRejectsCode(() => env.spawnFrom(cross.btwConversationId!), 'btw_spawn_forbidden', 409)

  const j1 = await btwInvoke<BtwJoinOutput>(kernel, BTW_ACTION_JOIN, { conversationId: cross.btwConversationId!, note: 'Adopt findings' })
  assert.ok(j1.joined && !j1.dismissed)
  await kernel.conversations.waitForIdle(parent.id)
  assert.ok((await findJoinReportText(kernel, parent.id)).includes('Adopt findings'))

  await seedTurn(kernel, cross.btwConversationId!, 'Any test?')
  const { turns } = await btwInvoke<BtwTurnsOutput>(kernel, BTW_ACTION_TURNS, { conversationId: parent.id })
  assert.deepEqual(turns.map(t => [t.question, t.answer]), [['Audit lock plan', '- Invert lock order\n- Clear timers'], ['Any test?', '- Add regression test']])
  const j2 = await btwInvoke<BtwJoinOutput>(kernel, BTW_ACTION_JOIN, { conversationId: parent.id, turnIds: [turns[0]!.id], dismiss: true })
  assert.ok(j2.joined && j2.turnCount === 1 && j2.dismissed && !kernel.conversations.listConversations().some((c) => c.id === cross.btwConversationId!))
  await kernel.conversations.waitForIdle(parent.id)

  const text = await findJoinReportText(kernel, parent.id)
  assert.ok(text.includes('Audit lock plan') && text.includes('Clear timers') && !text.includes('Any test?') && !text.includes('upstream_context'))

  // pi.reset blocks pre-reset history from leaking into cross-profile <upstream_context>
  await kernel.conversations.resetConversation(parent.id)
  let postReset = ''
  env.faux.setResponses([fauxAssistantMessage('Fresh reply.'), (ctx) => { postReset = JSON.stringify(ctx.messages.find((m) => m.role === 'user')?.content ?? ''); return fauxAssistantMessage('Ok.') }])
  await seedTurn(kernel, parent.id, 'Fresh q')
  await askBtw(kernel, parent.id, '@reviewer Check scope', { keepOpen: false })
  assert.ok(postReset.includes('Fresh reply.') && !postReset.includes('Parent asserts lock B then A is fine.'))
})

test('Hub restart hydration: idle survival, pre-fork join guard, expired/keepOpen:false reap, in-flight resume, and force-disable orphan cleanup', async (t) => {
  // Part 1: Idle keepOpen survival, pre-fork leak guard, expired & keepOpen:false reap, force-disable orphan cleanup
  const dir1 = useTempDir(t, 'helmx-btw-restart-idle-')
  const open = (dataDir: string, autoStart = true) => openHelmxApp({ t, dataDir, autoStart, builtinFactories: [createProjectsPlugin, createPlanPlugin, createBtwPlugin] })
  const b1 = await open(dir1)
  const hold = deferred<string>(); let holdEntered = false
  await b1.kernel.plugins.register({
    id: 'test:btw-idle-helper',
    definePlugin(ctx) {
      ctx.tool({
        name: 'test_hold', description: 'Hold', inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        async execute(_i, tc) { holdEntered = true; tc.signal?.addEventListener('abort', () => hold.reject(new HelmxError('aborted', 'aborted', 409)), { once: true }); return await hold.promise },
      })
    },
  })
  const [pA, pB, pC, pOne] = await Promise.all([
    b1.kernel.conversations.createConversation({ title: 'Parent A' }),
    b1.kernel.conversations.createConversation({ title: 'Parent B' }),
    b1.kernel.conversations.createConversation({ title: 'Parent C' }),
    b1.kernel.conversations.createConversation({ title: 'Parent One' }),
  ])
  b1.faux.setResponses([fauxAssistantMessage('PRE_A'), fauxAssistantMessage('PRE_B'), fauxAssistantMessage('PRE_C'), fauxAssistantMessage('POST_A'), fauxToolMsg('test_hold', {})])
  await seedTurn(b1.kernel, pA.id, 'sA'); await seedTurn(b1.kernel, pB.id, 'sB'); await seedTurn(b1.kernel, pC.id, 'sC')

  const btwAId = (await askBtw(b1.kernel, pA.id, 'Idle A', { keepOpen: true })).btwConversationId!
  const btwBId = (await askBtw(b1.kernel, pB.id, 'Aborted B', { keepOpen: true, wait: false })).btwConversationId!
  await waitFor(() => holdEntered, { timeoutMs: 10_000 })
  await btwInvoke(b1.kernel, BTW_ACTION_STOP, { conversationId: btwBId })
  await b1.kernel.conversations.waitForIdle(btwBId)

  // 只阻塞跨重启的请求，避免给所有准备回合逐字限速。
  const holdUntilClose = (started: Deferred<void>): FauxResponseFactory => async (_ctx, options) => {
    const signal = options?.signal
    assert.ok(signal && !signal.aborted)
    started.resolve()
    await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    return fauxAssistantMessage('interrupted')
  }
  const startedOneShot = deferred<void>()
  b1.faux.setResponses([fauxAssistantMessage('C_EXP'), holdUntilClose(startedOneShot)])
  const btwCId = (await askBtw(b1.kernel, pC.id, 'Expired C', { keepOpen: true })).btwConversationId!
  await b1.kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', { conversationId: pOne.id, mode: 'planning' })
  const oneShotId = (await askBtw(b1.kernel, pOne.id, 'One-shot', { keepOpen: false, wait: false })).btwConversationId!
  await startedOneShot.promise
  assert.equal(b1.kernel.conversations.getConversation(oneShotId).status, 'working')
  await b1.close()

  // Backdate btwC past TTL
  const db = new DatabaseSync(join(dir1, 'state.sqlite'))
  try {
    const row = db.prepare('SELECT value_json FROM helmx_plugin_kv WHERE plugin_id = ? AND namespace = ? AND key = ?').get(BTW_PLUGIN_ID, BTW_KV_NAMESPACE, String(btwCId)) as { value_json: string }
    db.prepare('UPDATE helmx_plugin_kv SET value_json = ? WHERE plugin_id = ? AND namespace = ? AND key = ?').run(JSON.stringify({ ...(JSON.parse(row.value_json) as BtwKvRecord), lastActivityAt: Date.now() - 3_600_000 }), BTW_PLUGIN_ID, BTW_KV_NAMESPACE, String(btwCId))
  } finally { db.close() }

  const b2 = await open(dir1, false)
  const resumed: ConversationTurnContextEvent[] = []
  await b2.kernel.plugins.register({ id: 'test:resumed-one-shot', definePlugin(ctx) {
    ctx.host.onEvent('conversation.turn_context', event => { if (event.conversationId === oneShotId) resumed.push(event) })
  } })
  b2.faux.setResponses([fauxAssistantMessage('one-shot resumed')])
  const reconcile = b2.kernel.plugins.reconcile.bind(b2.kernel.plugins)
  const beforeReap = vi.spyOn(b2.kernel.plugins, 'reconcile').mockImplementationOnce(async () => {
    await waitFor(() => resumed.length > 0)
    assert.equal(b2.kernel.conversations.getConversation(oneShotId).requiresHostTools, true)
    assert.ok(resumed.every(turn => turn.toolNames.length === 0))
    assert.throws(() => b2.kernel.plugins.assertConversationActionGuard({ conversationId: oneShotId, pluginId: 'test:probe', actionId: 'write', idempotent: false, surface: 'run_action' }), { code: 'action_read_only_violation' })
    await reconcile()
  })
  try { await b2.kernel.start() } finally { beforeReap.mockRestore() }
  b2.faux.setResponses([fauxAssistantMessage('Parent A joined.')])
  assert.ok(readBtwDocOn(b2.kernel, pA.id)?.btwConversationId === btwAId && readBtwDocOn(b2.kernel, pC.id) === null && !b2.kernel.conversations.listConversations().some((c) => c.id === btwCId || c.id === oneShotId))
  await btwInvoke(b2.kernel, BTW_ACTION_JOIN, { conversationId: btwAId })
  await b2.kernel.conversations.waitForIdle(pA.id)
  const jTxt = await findJoinReportText(b2.kernel, pA.id)
  assert.ok(jTxt.includes('POST_A') && !jTxt.includes('PRE_A'))
  assert.equal(readBtwDocOn(b2.kernel, btwBId)?.interruption, 'aborted')
  await assertRejectsCode(() => btwInvoke(b2.kernel, BTW_ACTION_JOIN, { conversationId: btwBId }), 'btw_no_reply', 409)

  // inUse blocks disable; --force marks orphaned; re-enable reaps helmx A while preserving externally promoted human B
  await assertRejectsCode(() => b2.kernel.plugins.disable(BTW_PLUGIN_ID), 'plugin_in_use', 409)
  await b2.kernel.plugins.disable(BTW_PLUGIN_ID, { force: true })
  assert.ok(readBtwKvRows(dir1).every((r) => r.value.orphaned === true))
  await b2.kernel.conversations.deleteConversation(pA.id)
  b2.kernel.ownership.markOwnership(btwBId, 'human')
  await b2.kernel.plugins.enable(BTW_PLUGIN_ID)
  assert.ok(!b2.kernel.conversations.listConversations().some((c) => c.id === btwAId) && b2.kernel.conversations.getConversation(btwBId).ownedBy === 'human' && readBtwKvRows(dir1).length === 0)

  // Part 2: In-flight working keepOpen hydrates in prepare() BEFORE harness.resume() with Plan Mode & guards intact
  const dir2 = useTempDir(t, 'helmx-btw-restart-inflight-')
  const resumeHold = deferred<string>(); t.onTestFinished(() => resumeHold.resolve('cleanup'))
  const i1 = await open(dir2)
  const startedPlan = deferred<void>()
  const pInf = await i1.kernel.conversations.createConversation({ title: 'In-flight Plan' })
  await i1.kernel.plugins.invokeAction(PLAN_PLUGIN_ID, 'set_mode', { conversationId: pInf.id, mode: 'planning' })
  i1.faux.setResponses([holdUntilClose(startedPlan)])
  const infId = (await askBtw(i1.kernel, pInf.id, 'In-flight plan', { keepOpen: true, wait: false })).btwConversationId!
  await startedPlan.promise
  assert.equal(i1.kernel.conversations.getConversation(infId).status, 'working')
  await i1.close()

  let holdReached = false; const tc2: ConversationTurnContextEvent[] = []; let spawn2!: (pid: number) => Promise<unknown>
  const i2 = await open(dir2, false)
  i2.faux.setResponses([
    fauxToolMsg('run_action', { actionId: 'test:obs2.write', input: { note: 'x' } }),
    fauxToolMsg('run_action', { actionId: 'test:obs2.hold', input: {} }),
    fauxAssistantMessage('Resumed safely.'),
  ])
  await i2.kernel.plugins.register({
    id: 'test:obs2',
    definePlugin(ctx) {
      spawn2 = (pid) => ctx.host.spawnAgent({ parentConversationId: pid, prompt: 'probe' })
      ctx.host.onEvent('conversation.turn_context', (e) => { tc2.push(e) })
      ctx.action({ id: 'write', description: 'w', visibility: 'public', idempotent: false, inputSchema: { type: 'object', properties: { note: { type: 'string' } }, required: ['note'] }, outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }, handler: () => ({ ok: true }) })
      ctx.action({ id: 'hold', description: 'h', visibility: 'public', idempotent: true, readOnly: true, inputSchema: { type: 'object', properties: {} }, outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }, async handler() { holdReached = true; await resumeHold.promise; return { ok: true } } })
    },
  })
  await i2.kernel.start()
  await waitFor(() => holdReached, { timeoutMs: 10_000 })
  await assertRejectsCode(() => i2.kernel.plugins.disable(BTW_PLUGIN_ID, { force: true }), 'plugin_has_live_tasks', 409)
  await assertRejectsCode(() => i2.kernel.conversations.deleteConversation(infId), 'conversation_managed_by_plugin', 409)
  await assertRejectsCode(() => spawn2(infId), 'btw_spawn_forbidden', 409)
  resumeHold.resolve('go'); await i2.kernel.conversations.waitForIdle(infId)
  assert.ok(tc2.filter((c) => c.conversationId === infId).every((r) => r.sections.some((s) => s.id === 'btw.plan-mode') && !r.toolNames.includes('write')))
  assert.ok((await i2.kernel.conversations.getConversationDetail(infId, { limit: 100 })).entries.some((e) => e.kind === 'pi.tool-result' && JSON.stringify(e.model).includes('Cannot execute non-idempotent action')))
  await assertRejectsCode(() => i2.kernel.plugins.disable(BTW_PLUGIN_ID), 'plugin_in_use', 409)
})
