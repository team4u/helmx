/**
 * Human Channel (`ctx.humanChannel`), unforgeable `input.channel`, `TurnSettledPayload.assistantText`,
 * `ctx.host` & `core:*` parity, HTTP `process`-token self-approval & Plan Mode guards,
 * and descendant/cyclic ask authorization tests.
 */
import { rejectsCode, throwsCode } from './helpers/errors.js'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { createHubHandler } from '@helmx/hub-http'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import {
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID,
  HelmxError,
  type ConversationActionGuardCapability,
  type HelmxHostApi,
  type HumanChannelHandle,
  type PluginDefinition,
  type TurnSettledPayload,
} from '@helmx/protocol'
import type { KernelRuntime } from '../src/runtime/index.js'
import { fauxToolMsg, deferred, doctorPluginDir, useTempDir, waitFor, type CleanupRegistrar } from './helpers.js'
import { makeConversation, makeTestPlugin, openTestPluginHost, stubHumanChannel } from './helpers/plugin-fixture.js'
import { apiCall } from './helpers/http-api.js'
import { submitAndWait, openTestRuntimeCtx } from './helpers/runtime-fixture.js'

const CONFIRM_SCHEMA = { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', title: 'OK' } } }
const openHcRuntime = (t: CleanupRegistrar, prefix: string) => openTestRuntimeCtx(t, { prefix, buildProvider: createPluginBuildProvider() })

const createConfirmAsk = (kernel: KernelRuntime, id: string, conversationId: number, ownerPluginId: string, title: string, expectedStateSeq?: number) =>
  kernel.asks.createAsk({ id, conversationId, ownerPluginId, title, ...(expectedStateSeq !== undefined ? { expectedStateSeq } : {}), kind: 'approval' as const, inputSchema: CONFIRM_SCHEMA })

test('ctx.humanChannel declaration validation, duplicate/late guard, disabled projection, doctor, unwired 501 & liveTasks', async (t) => {
  const { host } = await openTestPluginHost(t, { prefix: 'helmx-hc-decl-' })

  for (const [i, badSpec] of [null, { label: '   ' }, { label: { en: 'Valid', 'fr-FR': 'Non' } }, { label: 'WeChat', icon: 'InvalidIcon' }, { label: 'WeChat', icon: 'has space' }, { label: 'WeChat', description: 42 }].entries()) {
    await rejectsCode(() => host.register(makeTestPlugin(`ext:bad-${i}`, (ctx) => { ctx.humanChannel(badSpec as never) })), 'invalid_human_channel_spec', 400)
  }
  await rejectsCode(() => host.register(makeTestPlugin('ext:dup', (ctx) => { ctx.humanChannel({ label: 'C1' }); ctx.humanChannel({ label: 'C2' }) })), 'duplicate_human_channel', 409)
  let deferredCtx!: Parameters<PluginDefinition['definePlugin']>[0]
  await host.register(makeTestPlugin('ext:late-declare', (ctx) => { deferredCtx = ctx }))
  throwsCode(() => deferredCtx.humanChannel({ label: 'Late' }), 'plugin_context_closed', 409)

  const wechatSpec = { label: { en: 'WeChat', 'zh-CN': '微信' }, icon: 'message-circle', description: { en: 'WeChat interactive terminal', 'zh-CN': '微信交互终端' } }
  await host.register(makeTestPlugin('ext:wechat', (ctx) => { ctx.humanChannel(wechatSpec) }, { name: { en: 'WeChat Bridge', 'zh-CN': '微信渠道' } }), { enabled: false })
  const summary = host.list().find((p) => p.id === 'ext:wechat')
  assert.equal(summary?.enabled, false)
  assert.deepEqual(summary?.humanChannel, wechatSpec)
  assert.deepEqual(host.getManifest('ext:wechat').humanChannel, wechatSpec)

  let unwiredCh!: HumanChannelHandle
  await host.register(makeTestPlugin('ext:unwired', (ctx) => { unwiredCh = ctx.humanChannel({ label: 'Unwired' }) }))
  await rejectsCode(() => unwiredCh.createConversation(), 'not_supported', 501)
  await rejectsCode(() => unwiredCh.submitInput(1, 'hello'), 'not_supported', 501)
  throwsCode(() => unwiredCh.listAsks(1), 'not_supported', 501)

  // doctorPluginDir accepts ctx.humanChannel and rejects top-level handle invocation with 'unsupported'
  const docDir = useTempDir(t, 'helmx-hc-doctor-')
  const buildProvider = createPluginBuildProvider()
  const writeDocPlugin = (sub: string, id: string, body: string) => {
    const p = join(docDir, sub)
    mkdirSync(p, { recursive: true })
    writeFileSync(join(p, 'plugin.json'), JSON.stringify({ sdk: { min: 1, max: 1 }, id, main: 'index.mjs' }))
    writeFileSync(join(p, 'index.mjs'), body)
    return p
  }
  const okReport = await doctorPluginDir(writeDocPlugin('ok-channel', 'ext-wechat-doc', `export default {
    id: 'ext-wechat-doc', name: 'WeChat Doctor Demo',
    definePlugin(ctx) { const ch = ctx.humanChannel({ label: { en: 'WeChat', 'zh-CN': '微信' }, icon: 'message-circle', description: 'Doctor dry-run channel' }); ctx.hook.onTurnSettled(() => { void ch }) },
  }\n`), { buildProvider })
  assert.equal(okReport.ok, true, JSON.stringify(okReport))
  assert.deepEqual(okReport.summary?.humanChannel, { label: { en: 'WeChat', 'zh-CN': '微信' }, icon: 'message-circle', description: 'Doctor dry-run channel' })
  assert.deepEqual(okReport.manifest?.humanChannel, okReport.summary?.humanChannel)

  const badReport = await doctorPluginDir(writeDocPlugin('bad-channel', 'ext-wechat-bad-doc', `export default {
    id: 'ext-wechat-bad-doc', definePlugin(ctx) { return ctx.humanChannel({ label: 'WeChat' }).createConversation({ title: 'bad' }) },
  }\n`), { buildProvider })
  assert.equal(badReport.ok, false)
  assert.equal(badReport.checks.find((c) => c.id === 'register')?.error?.code, 'unsupported')

  // Enable/disable lifecycle invalidates stale handle (409) & in-flight calls block disable via liveTasks
  const gate = deferred<void>()
  t.onTestFinished(() => gate.resolve())
  const { host: liveHost } = await openTestPluginHost(t, {
    prefix: 'helmx-hc-live-',
    hostOverrides: { humanChannel: stubHumanChannel({ submitInput: async () => { await gate.promise; return { status: 'accepted', submissionId: 1 } } }) },
  })
  let handle!: HumanChannelHandle
  await liveHost.register(makeTestPlugin('ext:wechat-live', (ctx) => { handle = ctx.humanChannel({ label: 'WeChat Live' }) }))
  const stale = handle
  const pending = stale.submitInput(1, 'in-flight')
  await rejectsCode(() => liveHost.disable('ext:wechat-live'), 'plugin_has_live_tasks', 409)
  gate.resolve()
  assert.deepEqual(await pending, { status: 'accepted', submissionId: 1 })

  await liveHost.disable('ext:wechat-live')
  await rejectsCode(() => stale.submitInput(1, 'after disable'), 'plugin_context_expired', 409)
  throwsCode(() => stale.listAsks(1), 'plugin_context_expired', 409)
  await liveHost.enable('ext:wechat-live')
  await rejectsCode(() => stale.submitInput(1, 'still stale'), 'plugin_context_expired', 409)
  assert.deepEqual(await handle.submitInput(1, 'cycle 2 ok'), { status: 'accepted', submissionId: 1 })
})

test('real KernelRuntime: HumanChannelHandle full interactive lifecycle, durable channel provenance & red line', async (t) => {
  const { runtime: kernel, faux } = await openHcRuntime(t, 'helmx-hc-rt-')
  const toolGate = deferred<void>()
  const disposeSecret = kernel.stash.addRedaction('WECHAT_SECRET_XYZ')
  t.onTestFinished(() => { toolGate.resolve(); disposeSecret() })

  let channel!: HumanChannelHandle
  let hostApi!: HelmxHostApi
  const settledLog: TurnSettledPayload[] = []

  await kernel.plugins.register(makeTestPlugin('ext:wechat', (ctx) => {
    channel = ctx.humanChannel({ label: { en: 'WeChat', 'zh-CN': '微信' }, icon: 'message-circle' })
    hostApi = ctx.host
    ctx.hook.onTurnSettled((payload) => { settledLog.push(payload) })
    ctx.tool({
      name: 'hold_turn', description: 'holds turn', inputSchema: { type: 'object', additionalProperties: false },
      execute: async () => { await toolGate.promise; return 'released' },
    })
  }, { name: { en: 'WeChat', 'zh-CN': '微信' } }))
  kernel.refreshPluginTools()

  assert.equal((await channel.createConversation()).ownedBy, 'human')
  const conv = await channel.createConversation({ profileId: 'assistant' })
  assert.equal(conv.ownedBy, 'human')
  assert.equal(conv.title, '')
  await rejectsCode(() => channel.createConversation({ ownedBy: 'helmx' } as never), 'validation_error', 400)
  for (const badOpts of [{ replaceFromEntryId: 1 }, { origin: 'agent' }, { channel: { pluginId: 'other' } }, { whenIdle: 'reject' }, { externalMessageId: '   ' }]) {
    await rejectsCode(() => channel.submitInput(conv.id, 'bad', badOpts as never), 'validation_error', 400)
  }

  // Attachments + redacted channel metadata + requestId dedup + durable provenance
  const art = await hostApi.createArtifact(conv.id, { name: 'wechat-note.txt', mimeType: 'text/plain', bytes: new TextEncoder().encode('attachment body') })
  faux.setResponses([() => fauxAssistantMessage('Reply with WECHAT_SECRET_XYZ redacted'), () => fauxAssistantMessage('After supersede')])
  const sub1 = await channel.submitInput(conv.id, 'Hello from WeChat WECHAT_SECRET_XYZ', {
    requestId: 'wechat:msg-100', attachments: [art.id], externalMessageId: 'msg-WECHAT_SECRET_XYZ', externalThreadId: 'wx-chat-9', senderName: 'Alice WECHAT_SECRET_XYZ',
  })
  assert.equal(sub1.status, 'accepted')
  assert.equal((await channel.waitForInput(conv.id, sub1.submissionId)).text, 'Reply with [REDACTED] redacted')
  assert.ok(kernel.conversations.getConversation(conv.id).title.length > 0)
  assert.deepEqual(await channel.submitInput(conv.id, 'Hello duplicate', { requestId: 'wechat:msg-100' }), sub1)
  await kernel.conversations.waitForIdle(conv.id)
  assert.equal(settledLog.length, 1)

  const entryData = (await kernel.conversations.getConversationDetail(conv.id, { limit: 20 })).entries.find((e) => e.kind === 'helmx.input')!.data as Record<string, unknown>
  assert.equal(entryData['origin'], 'human')
  assert.deepEqual(entryData['channel'], { pluginId: 'ext:wechat', externalMessageId: 'msg-[REDACTED]', externalThreadId: 'wx-chat-9', senderName: 'Alice [REDACTED]' })
  assert.equal(settledLog[0]?.outcome, 'completed')
  assert.equal(settledLog[0]?.assistantText, 'Reply with [REDACTED] redacted')
  assert.deepEqual(settledLog[0]?.inputs[0]?.channel, entryData['channel'])
  const original = (await kernel.conversations.getConversationDetail(conv.id, { limit: 20 })).entries.find((e) => e.kind === 'helmx.input')!
  const rewrite = await apiCall(kernel, 'POST', `/api/conversations/${conv.id}/rewrite`, {
    entryId: original.id, text: 'overwrite channel input', expectedStateSeq: kernel.conversations.getConversation(conv.id).stateChangeSeq,
  })
  assert.deepEqual([rewrite.status, rewrite.code], [409, 'entry_not_editable'])
  assert.deepEqual((await kernel.conversations.getConversationEntry(conv.id, original.id)).data, original.data)
  const placedSubmissionId: number = sub1.submissionId
  for (const operation of ['withdraw', 'promote']) {
    const late = await apiCall<unknown>(kernel, 'POST', `/api/conversations/${conv.id}/${operation}`, { submissionId: placedSubmissionId, requireDirectHuman: true })
    assert.deepEqual([late.status, late.code], [409, 'submission_source_mismatch'])
  }

  // Asks: foreign 403, stale CAS 409, whenPendingAsk: 'reject' 409, valid answer, direct input supersedes
  const otherConv = await channel.createConversation({ title: 'Other' })
  const foreignAsk = createConfirmAsk(kernel, 'ask-foreign', otherConv.id, 'ext:wechat', 'Foreign confirm')
  const ownAsk = createConfirmAsk(kernel, 'ask-own', conv.id, 'ext:wechat', 'Own confirm', kernel.conversations.getConversation(conv.id).stateChangeSeq)
  await waitFor(() => channel.listAsks(conv.id, 'pending').length === 1, 5_000)

  const listedAsk = channel.listAsks(conv.id, 'pending')[0]!
  await rejectsCode(() => channel.answerAsk(conv.id, 'ask-foreign', { answers: { ok: true } }), 'ask_conversation_mismatch', 403)
  await rejectsCode(() => channel.answerAsk(conv.id, listedAsk.id, { answers: { ok: true }, expectedStateSeq: (listedAsk.expectedStateSeq ?? 0) + 99 }), 'ask_state_conflict', 409)
  await rejectsCode(() => channel.submitInput(conv.id, 'blocked by ask', { whenPendingAsk: 'reject' }), 'ask_pending', 409)
  await channel.answerAsk(conv.id, listedAsk.id, { answers: { ok: true }, expectedStateSeq: listedAsk.expectedStateSeq })
  const answered = await ownAsk
  assert.equal(answered.status, 'answered')
  assert.deepEqual(answered.answers, { ok: true })

  const seq = kernel.conversations.getConversation(conv.id).stateChangeSeq
  const stale = createConfirmAsk(kernel, 'ask-stale-cas', conv.id, 'ext:wechat', 'Stale confirm', seq)
  await waitFor(() => kernel.conversations.getConversation(conv.id).pendingAskCount === 1)
  await channel.updateConversation(conv.id, { title: 'New state' })
  await rejectsCode(() => channel.answerAsk(conv.id, 'ask-stale-cas', { answers: { ok: true }, expectedStateSeq: seq }), 'ask_state_conflict', 409)
  assert.deepEqual(await stale, { id: 'ask-stale-cas', status: 'superseded', answers: {} })

  const askSupersede = createConfirmAsk(kernel, 'ask-supersede', conv.id, 'ext:wechat', 'Supersede me')
  await waitFor(() => channel.listAsks(conv.id, 'pending').length === 1, 5_000)
  await channel.submitInput(conv.id, 'user replied directly instead of clicking card')
  await kernel.conversations.waitForIdle(conv.id)
  assert.equal((await askSupersede).status, 'superseded')
  await kernel.asks.cancelAsk('ask-foreign', 'cancelled')
  await foreignAsk

  // Busy queue (preserves channel), withdraw, abort (omits assistantText), failed + /retry continueConversation
  faux.setResponses([() => fauxToolMsg('hold_turn', {}), () => fauxAssistantMessage('should abort before here')])
  await channel.submitInput(conv.id, 'start paused tool turn')
  await waitFor(() => kernel.conversations.getConversation(conv.id).status === 'working', 5_000)

  const queuedSub = await channel.submitInput(conv.id, '大草稿'.repeat(5000), { whenBusy: 'followUp', externalMessageId: 'msg-queued-1', senderName: 'Bob' })
  assert.equal(queuedSub.status, 'accepted')
  await waitFor(() => ((kernel.events.currentSnapshot().conversationLives ?? []).find((l) => l.conversationId === conv.id)?.queuedInputs?.length ?? 0) === 1, 5_000)
  const preview = kernel.events.currentSnapshot().conversationLives!.find((l) => l.conversationId === conv.id)!.queuedInputs![0]!
  assert.equal(preview.truncated, true)
  assert.deepEqual(preview.channel, {
    pluginId: 'ext:wechat', externalMessageId: 'msg-queued-1', senderName: 'Bob',
  })
  const queuedSubmissionId: number = queuedSub.submissionId
  for (const operation of ['withdraw', 'promote']) {
    const rejected = await apiCall<unknown>(kernel, 'POST', `/api/conversations/${conv.id}/${operation}`, { submissionId: queuedSubmissionId, requireDirectHuman: true })
    assert.deepEqual([rejected.status, rejected.code], [409, 'submission_source_mismatch'])
  }
  assert.equal((await kernel.conversations.readQueuedInput(conv.id, queuedSubmissionId))?.mode, 'followUp')
  assert.equal((await channel.withdrawQueuedInput(conv.id, { submissionId: queuedSubmissionId })).status, 'withdrawn')

  await channel.abortConversation(conv.id)
  toolGate.resolve()
  await kernel.conversations.waitForIdle(conv.id)
  assert.equal(settledLog.at(-1)!.outcome, 'aborted')
  assert.equal('assistantText' in settledLog.at(-1)!, false)

  const retryConv = await channel.createConversation({ title: 'Retry Host' })
  faux.setResponses([() => fauxAssistantMessage('fail turn', { stopReason: 'error', errorMessage: 'boom' }), () => fauxAssistantMessage('Recovered reply via /retry')])
  await channel.submitInput(retryConv.id, 'initial failing prompt', { externalMessageId: 'msg-fail' })
  await kernel.conversations.waitForIdle(retryConv.id)
  assert.equal(settledLog.at(-1)!.outcome, 'failed')
  assert.equal('assistantText' in settledLog.at(-1)!, false)
  assert.equal((await channel.waitForInput(retryConv.id, (await channel.continueConversation(retryConv.id)).submissionId)).text, 'Recovered reply via /retry')

  // update / fork / compact / reset preserve ownedBy='human'
  const updated = await channel.updateConversation(conv.id, { title: 'WeChat Renamed' })
  assert.deepEqual({ ownedBy: updated.ownedBy, title: updated.title }, { ownedBy: 'human', title: 'WeChat Renamed' })
  const forked = await channel.forkConversation(conv.id, { title: 'WeChat Fork' })
  assert.deepEqual({ ownedBy: forked.ownedBy, parent: forked.parentConversationId }, { ownedBy: 'human', parent: undefined })
  await rejectsCode(() => channel.forkConversation(conv.id, { ownedBy: 'helmx' } as never), 'validation_error', 400)
  await rejectsCode(() => channel.forkConversation(conv.id, { parentConversationId: 1 } as never), 'validation_error', 400)
  faux.setResponses([() => fauxAssistantMessage('compaction summary')])
  const compacted = await channel.compactConversation(conv.id, { instructions: 'summarize briefly' })
  assert.ok(compacted.conversation.ownedBy === 'human' && compacted.taskId > 0)
  assert.equal((await channel.resetConversation(conv.id, { handoff: 'fresh session' })).ownedBy, 'human')

  // Ownership red line: EVERY handle method targeting helmx-owned conv rejects 409 ownership_conflict
  const helmxConv = await kernel.conversations.createConversation({ title: 'Automation', ownedBy: 'helmx' })
  for (const call of [
    () => channel.submitInput(helmxConv.id, 'nope'), () => channel.waitForInput(helmxConv.id, 1),
    () => channel.withdrawQueuedInput(helmxConv.id, { submissionId: 1 }), () => channel.continueConversation(helmxConv.id),
    () => channel.abortConversation(helmxConv.id), () => channel.resetConversation(helmxConv.id),
    () => channel.compactConversation(helmxConv.id), () => channel.forkConversation(helmxConv.id),
    () => channel.updateConversation(helmxConv.id, { title: 'nope' }), () => channel.answerAsk(helmxConv.id, 'ask-own', { answers: { ok: true } }),
  ]) {
    await rejectsCode(async () => call(), 'ownership_conflict', 409)
  }
  throwsCode(() => channel.listAsks(helmxConv.id), 'ownership_conflict', 409)

  // Mid-await commit-point ownership flip inside onInput prevents submission
  const raceConv = await channel.createConversation({ title: 'Before Flip' })
  let flipNext = false
  await kernel.plugins.register(makeTestPlugin('ext:flip-hook', (ctx) => {
    ctx.hook.onInput(() => { if (flipNext) kernel.ownership.markOwnership(raceConv.id, 'helmx') })
  }))
  flipNext = true
  await rejectsCode(() => channel.submitInput(raceConv.id, 'must not commit after flip'), 'ownership_conflict', 409)
  assert.equal(kernel.conversations.getConversation(raceConv.id).title, 'Before Flip')
})

test('onInput hooks cannot forge, strip, or mutate input.channel (continue or transform)', async (t) => {
  const { runtime: kernel, faux } = await openHcRuntime(t, 'helmx-hc-hook-forge-')
  let channel!: HumanChannelHandle
  let mode: 'forge-transform' | 'strip-transform' | 'mutate-continue' | 'valid-transform' = 'valid-transform'

  await kernel.plugins.register(makeTestPlugin('ext:channel', (ctx) => { channel = ctx.humanChannel({ label: 'Channel' }) }))
  await kernel.plugins.register(makeTestPlugin('ext:auditor', (ctx) => {
    ctx.hook.onInput((payload) => {
      if (mode === 'forge-transform') return { action: 'transform', value: { ...payload, input: { ...payload.input, channel: { pluginId: 'ext:forged' } } } }
      if (mode === 'strip-transform') { const rest = { ...payload.input }; delete rest.channel; return { action: 'transform', value: { ...payload, input: rest } } }
      if (mode === 'mutate-continue') { payload.input.channel = { pluginId: 'ext:mutated-in-place' }; return { action: 'continue' } }
      return { action: 'transform', value: { ...payload, input: { ...payload.input, text: `[rewritten] ${payload.input.text}` } } }
    })
  }))

  const conv = await channel.createConversation({ title: 'Hook Forge Test' })
  for (const [m, send] of [
    ['forge-transform', () => kernel.conversations.submitInput(conv.id, 'direct web input')],
    ['strip-transform', () => channel.submitInput(conv.id, 'channel input')],
    ['mutate-continue', () => channel.submitInput(conv.id, 'channel input')],
  ] as const) {
    mode = m
    await rejectsCode(send, 'invalid_hook_result', 500)
  }

  mode = 'valid-transform'
  faux.setResponses([() => fauxAssistantMessage('ok transformed')])
  const okSub = await channel.submitInput(conv.id, 'hello', { externalMessageId: 'ext-ok-1' })
  assert.equal(okSub.status, 'accepted')
  await channel.waitForInput(conv.id, okSub.submissionId)
  const entry = (await kernel.conversations.getConversationDetail(conv.id, { limit: 10 })).entries.find((e) => e.kind === 'helmx.input')!
  assert.equal((entry.data as Record<string, unknown>)['text'], '[rewritten] hello')
  assert.deepEqual((entry.data as Record<string, unknown>)['channel'], { pluginId: 'ext:channel', externalMessageId: 'ext-ok-1' })
})

test('ctx.host.submitInputGuarded stamps agent origin and leaves channels to registered human inputs', async (t) => {
  const { runtime: kernel, faux } = await openHcRuntime(t, 'helmx-hc-guarded-source-')
  let host!: HelmxHostApi
  await kernel.plugins.register(makeTestPlugin('ext:guarded-source', (ctx) => { host = ctx.host }))
  const service = kernel.conversations
  const { id } = await service.createConversation({ ownedBy: 'helmx' })
  faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage('reply')))
  await host.submitInputGuarded(id, 'omitted origin')
  await service.waitForIdle(id)
  await host.submitInputGuarded(id, 'forged source fields', { origin: 'human', channel: { pluginId: 'ext:forged' } } as never)
  await service.waitForIdle(id)
  await service.submitInputGuarded(id, 'kernel trigger', { origin: 'trigger' })
  await service.waitForIdle(id)
  await service.submitInputGuarded(id, 'kernel human')
  await service.waitForIdle(id)
  const { entries } = await service.getConversationDetail(id, { view: 'full' })
  const inputs = entries.filter((entry) => entry.kind === 'helmx.input').map((entry) => entry.data as Record<string, unknown>)
  assert.deepEqual(inputs.map((data) => [data.text, data.origin, data.channel]), [
    ['omitted origin', 'agent', undefined], ['forged source fields', 'agent', undefined],
    ['kernel trigger', 'trigger', undefined], ['kernel human', 'human', undefined],
  ])
})

test('ctx.host parity, core:* action parity, HTTP process token parity, self-approval & Plan Mode guards', async (t) => {
  const { runtime: kernel, faux } = await openHcRuntime(t, 'helmx-hc-security-')
  let extHost!: HelmxHostApi
  let builtinHost!: HelmxHostApi
  await kernel.plugins.register(makeTestPlugin('ext:untrusted-shape', (ctx) => { ctx.configSchema({ type: 'object', additionalProperties: false, properties: { label: { type: 'string', default: 'v1' } } }); extHost = ctx.host }))
  await kernel.plugins.register(makeTestPlugin('builtin:trusted-shape', (ctx) => { builtinHost = ctx.host }))

  const humanConv = await kernel.conversations.createConversation({ title: 'Human Owned' })
  assert.equal((await extHost.createConversation({ title: 'Ext Default' })).ownedBy, 'human')
  const autoConv = await extHost.createConversation({ title: 'Auto Explicit', ownedBy: 'helmx' })
  assert.equal(autoConv.ownedBy, 'helmx')
  assert.equal((await builtinHost.createConversation({ title: 'Builtin Default' })).ownedBy, 'human')
  assert.equal((await builtinHost.createConversation({ title: 'Builtin Explicit', ownedBy: 'helmx' })).ownedBy, 'helmx')

  faux.setResponses([() => fauxAssistantMessage('fork seed')])
  await submitAndWait(kernel.conversations, humanConv.id, 'seed turn for fork')

  const extFork = await extHost.forkConversation(humanConv.id, { title: 'Ext Fork Human' })
  assert.deepEqual({ o: extFork.ownedBy, p: extFork.parentConversationId, f: extFork.forkedFrom?.conversationId }, { o: 'human', p: undefined, f: humanConv.id })
  const builtinFork = await builtinHost.forkConversation(humanConv.id, { title: 'Builtin Fork Explicit Helmx', ownedBy: 'helmx' })
  assert.deepEqual({ o: builtinFork.ownedBy, f: builtinFork.forkedFrom?.conversationId }, { o: 'helmx', f: humanConv.id })

  const updExt = await extHost.updateConversation(humanConv.id, { title: 'Ext Updated', tags: ['ext'] })
  assert.deepEqual({ title: updExt.title, tags: updExt.tags }, { title: 'Ext Updated', tags: ['ext'] })
  assert.equal((await extHost.setConversationRuntimeModel(humanConv.id, { model: 'faux/faux-1' })).runtimeModelOverride, true)
  await extHost.setConversationRuntimeModel(humanConv.id, null)
  extHost.markConversationOwnership(humanConv.id, 'helmx')
  assert.equal(kernel.ownership.getOwnership(humanConv.id), 'helmx')
  extHost.markConversationOwnership(humanConv.id, 'human')
  assert.equal(kernel.ownership.getOwnership(humanConv.id), 'human')
  assert.equal((await extHost.updateConversation(autoConv.id, { title: 'Auto Updated' })).title, 'Auto Updated')
  const updBuiltin = await builtinHost.updateConversation(humanConv.id, { title: 'Builtin Updated', tags: ['tagged'], model: 'faux/faux-1' })
  assert.deepEqual({ title: updBuiltin.title, tags: updBuiltin.tags }, { title: 'Builtin Updated', tags: ['tagged'] })

  const pluginList = (await extHost.invokeAction('core:plugins', 'list', {})) as Array<{ id: string }>
  assert.ok(Array.isArray(pluginList) && pluginList.some((p) => p.id === 'ext:untrusted-shape'))
  assert.doesNotThrow(() => extHost.prepareAction('core:plugins', 'config_set', { id: 'ext:untrusted-shape', values: { label: 'prep-ok' } }))
  for (const [hostApi, label, ctx] of [[extHost, 'by-ext', undefined], [builtinHost, 'by-builtin-auto', { conversationId: autoConv.id }], [builtinHost, 'by-builtin', { conversationId: humanConv.id }]] as const) {
    assert.deepEqual(await hostApi.invokeAction('core:plugins', 'config_set', { id: 'ext:untrusted-shape', values: { label } }, ctx), { ok: true })
    assert.equal(kernel.plugins.get('ext:untrusted-shape')?.publicConfig?.label, label)
  }

  // HTTP process token parity, tampered-token 401, self-approval 409, and Plan Mode 403
  const { token: userToken } = await kernel.auth.setup('human-pass-12345')
  const processHandle = kernel.processTokens.createProcessToken()
  t.onTestFinished(() => processHandle.dispose())
  const unscopedToken = processHandle.token
  const localHumanScoped = processHandle.tokenForScope({ nodeId: 'local', conversationId: humanConv.id })
  const remoteScoped = processHandle.tokenForScope({ nodeId: 'remote-a', conversationId: humanConv.id })
  const childHumanConv = await kernel.conversations.createConversation({ title: 'Child Human', parentConversationId: humanConv.id, ownedBy: 'human' })
  const childScoped = processHandle.tokenForScope({ nodeId: 'local', conversationId: childHumanConv.id })
  const helmxScoped = processHandle.tokenForScope({ nodeId: 'local', conversationId: autoConv.id })
  const otherHumanConv = await kernel.conversations.createConversation({ title: 'Other Human', ownedBy: 'human' })
  const otherHumanScoped = processHandle.tokenForScope({ nodeId: 'local', conversationId: otherHumanConv.id })

  const askForCancel = createConfirmAsk(kernel, 'ask-guard-cancel', humanConv.id, 'ext:untrusted-shape', 'Approval Guard')
  const askForAnswer = createConfirmAsk(kernel, 'ask-guard-answer', humanConv.id, 'ext:untrusted-shape', 'Approval Answer Guard')
  askForCancel.catch(() => {}); askForAnswer.catch(() => {})

  const handler = createHubHandler(kernel as never)
  const httpCall = async (method: string, path: string, token: string, body?: unknown) => {
    const res = await handler(new Request(`http://127.0.0.1:3202${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }))
    return { status: res.status, body: (await res.json()) as Record<string, unknown> }
  }

  const sp = localHumanScoped.split('~')
  const tamperedMac = `${sp.slice(0, 4).join('~')}~${sp[4]!.slice(0, -1)}${sp[4]!.endsWith('0') ? '1' : '0'}`
  const tamperedConv = `${sp[0]}~${sp[1]}~${otherHumanConv.id}~${sp[3]}~${sp[4]}`
  for (const badToken of [tamperedMac, tamperedConv, 'hxp~local~1~bad~bad']) {
    assert.equal((await httpCall('GET', '/api/plugins', badToken)).status, 401)
  }

  const artifactPayload = { name: 'note.txt', contentBase64: Buffer.from('hello').toString('base64') }
  for (const [label, tok] of [['unscoped', unscopedToken], ['remoteScoped', remoteScoped], ['childScoped', childScoped], ['helmxScoped', helmxScoped], ['localHumanScoped', localHumanScoped]] as const) {
    assert.equal((await httpCall('PUT', '/api/plugins/ext%3Auntrusted-shape/config', tok, { values: { label } })).status, 200)
  }
  assert.equal((await httpCall('POST', '/api/plugins/ext%3Auntrusted-shape/disable', helmxScoped)).status, 200)
  assert.equal(kernel.plugins.get('ext:untrusted-shape')?.enabled, false)
  assert.equal((await httpCall('POST', '/api/plugins/ext%3Auntrusted-shape/enable', childScoped)).status, 200)
  assert.equal(kernel.plugins.get('ext:untrusted-shape')?.enabled, true)
  assert.notEqual((await httpCall('POST', '/api/models/refresh', helmxScoped, {})).status, 403)
  for (const [method, path, tok, body, expected] of [
    ['PUT', '/api/models/default', unscopedToken, { thinkingLevel: 'low' }, 200],
    ['POST', '/api/nodes/issue', childScoped, { nodeId: 'node-scoped-ok' }, 201],
    ['POST', '/api/env/exec', helmxScoped, { command: [process.execPath, '-e', 'process.stdout.write("hi")'] }, 200],
    ['PUT', '/api/credentials/faux', localHumanScoped, { value: 'sk-cli-ok' }, 200],
    ['DELETE', '/api/credentials/faux', helmxScoped, undefined, 200],
    ['POST', `/api/conversations/${humanConv.id}/artifacts`, localHumanScoped, artifactPayload, 201],
    ['POST', `/api/conversations/${otherHumanConv.id}/artifacts`, localHumanScoped, artifactPayload, 201],
  ] as const) {
    assert.equal((await httpCall(method, path, tok, body)).status, expected, `${method} ${path}`)
  }

  // Self-approval guard (409 self_mutation_forbidden) vs cross-conv answer & cancel
  for (const [path, body] of [
    ['/api/asks/ask-guard-answer/answer', { answers: { ok: true } }],
    ['/api/actions/core%3Aasks/answer', { input: { id: 'ask-guard-answer', answers: { ok: true } }, conversationId: humanConv.id }],
    ['/api/actions/core%3Aasks/answer', { input: { id: 'ask-guard-answer', answers: { ok: true } } }],
    ['/api/actions/core%3Aasks/answer', { input: { id: 'ask-guard-answer', answers: { ok: true } }, conversationId: otherHumanConv.id }],
  ] as const) {
    const res = await httpCall('POST', path, localHumanScoped, body)
    assert.equal(res.status, 409)
    assert.equal((res.body.error as { code?: string })?.code, 'self_mutation_forbidden')
  }
  assert.equal((await httpCall('POST', '/api/asks/ask-guard-answer/answer', otherHumanScoped, { answers: { ok: true } })).status, 200)
  const answeredAsk = await askForAnswer
  assert.equal(answeredAsk.status, 'answered')
  assert.equal(answeredAsk.answers.ok, true)
  assert.equal((await httpCall('POST', '/api/asks/ask-guard-cancel/cancel', helmxScoped)).status, 200)
  assert.equal((await askForCancel).status, 'cancelled')

  const rewritePath = `/api/conversations/${humanConv.id}/rewrite`
  const oldInput = (await kernel.conversations.getConversationDetail(humanConv.id, { view: 'full' })).entries.find((e) => e.kind === 'helmx.input')!
  const rewriteBody = { entryId: oldInput.id, text: 'cross-conversation rewrite', expectedStateSeq: kernel.conversations.getConversation(humanConv.id).stateChangeSeq }
  const selfRewrite = await httpCall('POST', rewritePath, localHumanScoped, rewriteBody)
  assert.equal(selfRewrite.status, 409)
  assert.equal((selfRewrite.body.error as { code: string }).code, 'self_mutation_forbidden')
  faux.setResponses([fauxAssistantMessage('rewrite accepted')])
  assert.equal((await httpCall('POST', rewritePath, otherHumanScoped, rewriteBody)).status, 202)
  await kernel.conversations.waitForIdle(humanConv.id)
  const replacement = (await kernel.conversations.getConversationDetail(humanConv.id, { view: 'full' })).entries.find((e) => e.kind === 'helmx.input')!
  assert.equal((replacement.data as { origin?: string }).origin, 'agent')

  // Plan Mode blocks non-idempotent routes (403) while permitting reads (200)
  await kernel.plugins.register(makeTestPlugin('test:plan-guard-sim', (ctx) => {
    ctx.provide<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID, {
      assertActionAllowed(input) {
        if (input.conversationId === humanConv.id && !input.idempotent) throw new HelmxError('forbidden', 'blocked in Plan mode', 403)
      },
    })
  }))
  for (const [method, path, body] of [
    ['PUT', '/api/plugins/ext%3Auntrusted-shape/config', { values: { label: 'blocked' } }],
    ['POST', '/api/models/refresh', {}], ['POST', '/api/nodes/issue', { nodeId: 'node-blocked' }],
    ['POST', '/api/env/exec', { command: 'echo blocked' }],
    ['POST', `/api/conversations/${humanConv.id}/artifacts`, artifactPayload],
    ['POST', '/api/actions/core%3Aplugins/config_set', { input: { id: 'ext:untrusted-shape', values: { label: 'blocked-action' } } }],
  ] as const) {
    assert.equal((await httpCall(method, path, localHumanScoped, body)).status, 403)
  }
  for (const path of ['/api/plugins', '/api/plugins/ext%3Auntrusted-shape/manifest', '/api/plugins/ext%3Auntrusted-shape/config']) {
    assert.equal((await httpCall('GET', path, localHumanScoped)).status, 200)
  }
  await kernel.plugins.disable('test:plan-guard-sim')

  for (const [method, path, tok, body] of [
    ['GET', '/api/plugins', unscopedToken, undefined],
    ['PUT', '/api/plugins/ext%3Auntrusted-shape/config', userToken, { values: { label: 'v3' } }],
    ['POST', '/api/plugins/ext%3Auntrusted-shape/disable', userToken, undefined],
    ['POST', '/api/plugins/ext%3Auntrusted-shape/enable', userToken, undefined],
  ] as const) {
    assert.equal((await httpCall(method, path, tok, body)).status, 200)
  }
})

test('real KernelRuntime: HumanChannelHandle listAsks(includeDescendants) & descendant answerAsk boundary + CAS', async (t) => {
  const { runtime: kernel } = await openHcRuntime(t, 'helmx-hc-desc-asks-')
  let channel!: HumanChannelHandle
  await kernel.plugins.register(makeTestPlugin('ext:wechat-desc', (ctx) => { channel = ctx.humanChannel({ label: 'WeChat' }) }))

  const rootHuman = await channel.createConversation({ title: 'Root Human' })
  const chainIds: number[] = []
  let parentId = rootHuman.id
  for (let depth = 1; depth <= 33; depth += 1) {
    const child = await kernel.conversations.createConversation({ title: `helmx-d${depth}`, parentConversationId: parentId, ownedBy: 'helmx' })
    chainIds.push(child.id)
    parentId = child.id
  }
  const [d1Id, d32Id, d33Id] = [chainIds[0]!, chainIds[31]!, chainIds[32]!]
  const humanChild = await kernel.conversations.createConversation({ title: 'Intermediate Human', parentConversationId: rootHuman.id, ownedBy: 'human' })
  const helmxUnderHuman = await kernel.conversations.createConversation({ title: 'Helmx under Human', parentConversationId: humanChild.id, ownedBy: 'helmx' })
  const unrelatedHelmx = await kernel.conversations.createConversation({ title: 'Unrelated Helmx', ownedBy: 'helmx' })

  const askSpecs: Array<readonly [string, number, string, number?]> = [
    ['ask-root', rootHuman.id, 'Root Ask'], ['ask-d1', d1Id, 'D1 Ask'],
    ['ask-d32', d32Id, 'D32 Ask', kernel.conversations.getConversation(d32Id).stateChangeSeq],
    ['ask-d33', d33Id, 'D33 Ask (too deep)'], ['ask-human-child', humanChild.id, 'Human child Ask'],
    ['ask-helmx-under-human', helmxUnderHuman.id, 'Helmx under human child Ask'], ['ask-unrelated', unrelatedHelmx.id, 'Unrelated Ask'],
  ]
  const askPromises = askSpecs.map(([id, cid, title, seq]) => createConfirmAsk(kernel, id, cid, 'ext:wechat-desc', title, seq))

  try {
    await waitFor(() => channel.listAsks(rootHuman.id, 'pending', { includeDescendants: true }).length === 3, 5_000)
    assert.deepEqual(channel.listAsks(rootHuman.id, 'pending').map((a) => a.id), ['ask-root'])
    assert.deepEqual(channel.listAsks(rootHuman.id, 'pending', { includeDescendants: false }).map((a) => a.id), ['ask-root'])
    assert.deepEqual(new Set(channel.listAsks(rootHuman.id, 'pending', { includeDescendants: true }).map((a) => a.id)), new Set(['ask-root', 'ask-d1', 'ask-d32']))

    throwsCode(() => channel.listAsks(rootHuman.id, 'pending', 'bad' as never), 'validation_error', 400)
    throwsCode(() => channel.listAsks(rootHuman.id, 'pending', { includeDescendants: 'yes' as never }), 'validation_error', 400)
    throwsCode(() => channel.listAsks(d1Id, 'pending', { includeDescendants: true }), 'ownership_conflict', 409)

    for (const blockedAskId of ['ask-d33', 'ask-human-child', 'ask-helmx-under-human', 'ask-unrelated']) {
      await rejectsCode(() => channel.answerAsk(rootHuman.id, blockedAskId, { answers: { ok: true } }), 'ask_conversation_mismatch', 403)
    }
    const d32Ask = channel.listAsks(rootHuman.id, 'pending', { includeDescendants: true }).find((a) => a.id === 'ask-d32')!
    await rejectsCode(() => channel.answerAsk(rootHuman.id, 'ask-d32', { answers: { ok: true }, expectedStateSeq: (d32Ask.expectedStateSeq ?? 0) + 99 }), 'ask_state_conflict', 409)
    await channel.answerAsk(rootHuman.id, 'ask-d32', { answers: { ok: true }, expectedStateSeq: d32Ask.expectedStateSeq })
    const resolvedD32 = await askPromises[2]!
    assert.equal(resolvedD32.status, 'answered')
    assert.deepEqual(resolvedD32.answers, { ok: true })
  } finally {
    for (const [id] of askSpecs) { try { await kernel.asks.cancelAsk(id, 'cancelled') } catch { /* already settled */ } }
    await Promise.allSettled(askPromises)
  }
})

test('HTTP, human channels and public events use the same AskDoc schema and decision envelopes', async (t) => {
  const { runtime: kernel } = await openHcRuntime(t, 'helmx-hc-schema-')
  let channel!: HumanChannelHandle
  await kernel.plugins.register(makeTestPlugin('ext:schema-channel', (ctx) => {
    channel = ctx.humanChannel({ label: 'Schema channel' })
  }))
  const conv = await channel.createConversation()
  const spec = {
    conversationId: conv.id, kind: 'approval' as const, title: 'Parameters',
    inputSchema: { type: 'object', additionalProperties: false, required: ['count'], properties: {
      count: { type: 'integer' }, enabled: { type: 'boolean', default: false },
      args: { 'x-helmx': { widget: 'json' } },
    } },
    initialValues: { args: [1, null, false] },
    decisions: [{ value: 'confirm', label: 'Confirm', validateAnswers: true }, { value: 'decline', label: 'Decline', validateAnswers: false }],
  }
  const frames: import('@helmx/protocol').HelmxEvent[] = []
  const off = kernel.events.subscribe(({ event }) => frames.push(event))
  t.onTestFinished(off)
  const completion = kernel.asks.createAsk({ ...spec, id: 'schema-channel' })
  await waitFor(() => frames.some((event) => event.type === 'ask.upsert'))
  const [listed] = channel.listAsks(conv.id, 'pending')
  assert.deepEqual(listed?.initialValues, { args: [1, null, false], enabled: false })
  assert.deepEqual((await apiCall(kernel, 'GET', `/api/asks?conversationId=${conv.id}`)).body, [listed])
  assert.deepEqual(frames.find((event) => event.type === 'ask.upsert'), { type: 'ask.upsert', ask: listed })
  const invalid = await apiCall(kernel, 'POST', '/api/asks/schema-channel/answer', { decision: 'confirm', answers: { args: 4 } })
  assert.equal(invalid.status, 400)
  assert.deepEqual(invalid.body.error.details.errors, [{ instancePath: '/count', message: 'is required' }])
  await channel.answerAsk(conv.id, 'schema-channel', { decision: 'confirm', answers: { count: 2, args: [1, null, false] } })
  const expected = { decision: 'confirm', answers: { count: 2, args: [1, null, false], enabled: false }, status: 'answered' }
  assert.deepEqual(await completion, { id: 'schema-channel', ...expected })
  assert.deepEqual(frames.find((event) => event.type === 'ask.resolved'), { type: 'ask.resolved', askId: 'schema-channel', ...expected })

  const declined = kernel.asks.createAsk({ ...spec, id: 'schema-http' })
  await waitFor(() => channel.listAsks(conv.id, 'pending').length === 1)
  assert.equal((await apiCall(kernel, 'POST', '/api/asks/schema-http/answer', { decision: 'decline', answers: {} })).status, 200)
  assert.deepEqual(await declined, { id: 'schema-http', decision: 'decline', status: 'answered', answers: {} })
})

test('HumanChannelHandle listAsks & answerAsk terminate cleanly on cyclic parentConversationId graphs', async (t) => {
  const mkConv = (id: number, parentConversationId: number, ownedBy: 'human' | 'helmx') =>
    makeConversation(id, { title: `Conv ${id}`, profileId: 'assistant', parentConversationId, ownedBy, model: 'faux/faux-1' })
  // Cycle through root 10 (10 <- 20 <- 21 <- 10) + disconnected cycle (30 <-> 31)
  const byId = new Map([mkConv(10, 21, 'human'), mkConv(20, 10, 'helmx'), mkConv(21, 20, 'helmx'), mkConv(30, 31, 'helmx'), mkConv(31, 30, 'helmx')].map((c) => [c.id, c]))
  const mkAsk = (id: string, conversationId: number, title: string, createdAt: number) =>
    ({ id, conversationId, ownerPluginId: 'ext:cycle', title, kind: 'approval' as const, inputSchema: CONFIRM_SCHEMA, initialValues: {}, status: 'pending' as const, createdAt })
  const asks = [mkAsk('ask-10', 10, 'Root', 1), mkAsk('ask-21', 21, 'Reachable child', 2), mkAsk('ask-30', 30, 'Cycle outside root', 3)]
  const getOr404 = (id: number) => { const found = byId.get(id); if (!found) throw new HelmxError('not_found', `not found ${id}`, 404); return found }

  const { host } = await openTestPluginHost(t, {
    prefix: 'helmx-hc-cycle-',
    hostOverrides: {
      listConversations: () => [...byId.values()],
      getConversation: getOr404,
      getConversationOwnership: (id) => getOr404(id).ownedBy ?? 'human',
      humanChannel: stubHumanChannel({ listAsks: (cid) => asks.filter((a) => a.conversationId === cid), getAsk: (askId) => asks.find((a) => a.id === askId) }),
    },
  })
  let channel!: HumanChannelHandle
  await host.register(makeTestPlugin('ext:cycle', (ctx) => { channel = ctx.humanChannel({ label: 'Cycle' }) }))
  assert.deepEqual(channel.listAsks(10, 'pending', { includeDescendants: true }).map((a) => a.id), ['ask-10', 'ask-21'])
  await rejectsCode(() => channel.answerAsk(10, 'ask-30', { answers: { ok: true } }), 'ask_conversation_mismatch', 403)
})
