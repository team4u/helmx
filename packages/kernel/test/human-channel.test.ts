/**
 * First-class Human Channel capability (`ctx.humanChannel(spec) -> HumanChannelHandle`),
 * unforgeable input provenance (`input.channel`), `TurnSettledPayload.assistantText`,
 * non-builtin `ctx.host` ownership hardening, and HTTP `process`-token plugin mutation guard tests.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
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
import { registerClosableTempDir, type CleanupRegistrar } from '@helmx/test-kit/node'
import { createHubHandler } from '../src/http/hub.js'
import { PluginHost } from '../src/plugins/plugin-host.js'
import { KernelRuntime } from '../src/runtime/index.js'
import { createPlatform } from '@helmx/platform'
import { createPluginHostBackendFixture } from './helpers/plugin-host-backend.js'
import {
  doctorPluginDir,
  MemoryDocStore,
  assertRejectsCode,
  deferred,
  makeFauxModels,
  useTempDir,
  waitFor,
} from './helpers.js'
import { createEnvFabric } from '@helmx/envfabric'

function isHelmxErr(code: string, status?: number) {
  return (err: unknown): boolean =>
    err instanceof HelmxError && err.code === code && (status === undefined || err.status === status)
}

async function openRuntime(dir: string) {
  const { models, faux } = makeFauxModels()
  const kernel = await KernelRuntime.open({
    execution: createEnvFabric,
    platform: createPlatform,
    dataDir: dir,
    cwd: dir,
    model: 'faux/faux-1',
    models,
    buildProvider: createPluginBuildProvider(),
  })
  return { kernel, faux }
}

/**
 * Opens a real runtime whose temp data dir is removed only after `kernel.close()`.
 * node:test runs `after` hooks in registration order and skips the rest once one fails, so a
 * `useTempDir` registered before `kernel.close()` deletes the dir first; on Windows that hits EBUSY
 * on the open SQLite handle (≈11s retry, then the hook fails), `kernel.close()` never runs and the
 * leaked runtime keeps the test process alive. `registerClosableTempDir` registers one hook that
 * closes first and cleans in `finally`.
 */
async function openRuntimeWithCleanup(t: CleanupRegistrar, prefix: string) {
  let kernel: KernelRuntime | undefined
  const dir = await registerClosableTempDir(t, prefix, async () => {
    await kernel?.close()
  })
  const opened = await openRuntime(dir)
  kernel = opened.kernel
  return opened
}

// ---------------------------------------------------------------------------
// 1. Declaration boundary, disabled projection, doctor, unwired 501 & epoch/liveTasks
// ---------------------------------------------------------------------------

test('ctx.humanChannel declaration boundary validation, duplicate guard, and disabled projection', { timeout: 60_000 }, async (t) => {
  const dataDir = useTempDir(t, 'helmx-hc-decl-')
  const host = new PluginHost({
    dataDir,
    buildProvider: createPluginBuildProvider(),
    host: { ...createPluginHostBackendFixture(), emitEvent: () => {} },
    docs: new MemoryDocStore(),
  })
  t.after(() => host.dispose(), { timeout: 60_000 })

  // Invalid specs fail explicitly with 400 invalid_human_channel_spec.
  for (const badSpec of [
    null,
    { label: '   ' },
    { label: { en: 'Valid', 'fr-FR': 'Non' } },
    { label: 'WeChat', icon: 'InvalidIcon' },
    { label: 'WeChat', icon: 'has space' },
    { label: 'WeChat', description: 42 },
  ]) {
    await assertRejectsCode(
      () =>
        host.register({
          id: `ext:bad-${Math.random().toString(36).slice(2, 8)}`,
          definePlugin(ctx) {
            ctx.humanChannel(badSpec as never)
          },
        }),
      'invalid_human_channel_spec',
      400,
    )
  }

  // Duplicate declaration inside definePlugin fails 409 duplicate_human_channel.
  await assertRejectsCode(
    () =>
      host.register({
        id: 'ext:dup',
        definePlugin(ctx) {
          ctx.humanChannel({ label: 'Channel 1' })
          ctx.humanChannel({ label: 'Channel 2' })
        },
      }),
    'duplicate_human_channel',
    409,
  )

  // Calling ctx.humanChannel outside definePlugin (e.g. inside an action) fails 409 plugin_context_closed.
  let deferredCtx: Parameters<PluginDefinition['definePlugin']>[0] | undefined
  await host.register({
    id: 'ext:late-declare',
    definePlugin(ctx) {
      deferredCtx = ctx
    },
  })
  assert.throws(
    () => deferredCtx!.humanChannel({ label: 'Late' }),
    isHelmxErr('plugin_context_closed', 409),
  )

  // Disabled registration (enabled: false) still projects humanChannel in PluginSummary and PluginManifestProjection.
  await host.register(
    {
      id: 'ext:wechat',
      name: { en: 'WeChat Bridge', 'zh-CN': '微信渠道' },
      definePlugin(ctx) {
        ctx.humanChannel({
          label: { en: 'WeChat', 'zh-CN': '微信' },
          icon: 'message-circle',
          description: { en: 'WeChat interactive terminal', 'zh-CN': '微信交互终端' },
        })
      },
    },
    { enabled: false },
  )

  const summary = host.list().find((p) => p.id === 'ext:wechat')
  assert.equal(summary?.enabled, false)
  assert.deepEqual(summary?.humanChannel, {
    label: { en: 'WeChat', 'zh-CN': '微信' },
    icon: 'message-circle',
    description: { en: 'WeChat interactive terminal', 'zh-CN': '微信交互终端' },
  })
  const manifest = host.getManifest('ext:wechat')
  assert.deepEqual(manifest.humanChannel, summary?.humanChannel)
})

test('doctorPluginDir accepts ctx.humanChannel(spec) and rejects top-level handle invocations with 501', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-hc-doctor-')
  const buildProvider = createPluginBuildProvider()

  const okDir = join(dir, 'ok-channel')
  mkdirSync(okDir, { recursive: true })
  writeFileSync(join(okDir, 'plugin.json'), JSON.stringify({ id: 'ext-wechat-doc', main: 'index.mjs' }))
  writeFileSync(
    join(okDir, 'index.mjs'),
    `export default {
  id: 'ext-wechat-doc',
  name: 'WeChat Doctor Demo',
  definePlugin(ctx) {
    const ch = ctx.humanChannel({
      label: { en: 'WeChat', 'zh-CN': '微信' },
      icon: 'message-circle',
      description: 'Doctor dry-run channel',
    })
    ctx.hook.onTurnSettled(() => { void ch })
  },
}
`,
  )

  const okReport = await doctorPluginDir(okDir, { buildProvider })
  assert.equal(okReport.ok, true, JSON.stringify(okReport))
  assert.deepEqual(okReport.summary?.humanChannel, {
    label: { en: 'WeChat', 'zh-CN': '微信' },
    icon: 'message-circle',
    description: 'Doctor dry-run channel',
  })
  assert.deepEqual(okReport.manifest?.humanChannel, okReport.summary?.humanChannel)

  // Calling handle methods at top-level of definePlugin must fail doctor registration check with 501.
  const badDir = join(dir, 'bad-channel')
  mkdirSync(badDir, { recursive: true })
  writeFileSync(join(badDir, 'plugin.json'), JSON.stringify({ id: 'ext-wechat-bad-doc', main: 'index.mjs' }))
  writeFileSync(
    join(badDir, 'index.mjs'),
    `export default {
  id: 'ext-wechat-bad-doc',
  definePlugin(ctx) {
    const ch = ctx.humanChannel({ label: 'WeChat' })
    return ch.createConversation({ title: 'bad' })
  },
}
`,
  )

  const badReport = await doctorPluginDir(badDir, { buildProvider })
  assert.equal(badReport.ok, false)
  const registerCheck = badReport.checks.find((c) => c.id === 'register')
  assert.equal(registerCheck?.error?.code, 'unsupported')
})

test('unwired backend.humanChannel rejects handle calls with 501 not_supported', { timeout: 60_000 }, async (t) => {
  const dataDir = useTempDir(t, 'helmx-hc-unwired-')
  const host = new PluginHost({
    dataDir,
    buildProvider: createPluginBuildProvider(),
    host: {
      ...createPluginHostBackendFixture(),
      emitEvent: () => {},
      getConversationOwnership: () => 'human',
    },
    docs: new MemoryDocStore(),
  })
  t.after(() => host.dispose(), { timeout: 60_000 })

  let channel!: HumanChannelHandle
  await host.register({
    id: 'ext:unwired',
    definePlugin(ctx) {
      channel = ctx.humanChannel({ label: 'Unwired Channel' })
    },
  })

  await assertRejectsCode(() => channel.createConversation(), 'not_supported', 501)
  await assertRejectsCode(() => channel.submitInput(1, 'hello'), 'not_supported', 501)
  assert.throws(() => channel.listAsks(1), isHelmxErr('not_supported', 501))
})

test('enable/disable lifecycle invalidates stale handle (409) and in-flight handle calls block disable via liveTasks', { timeout: 60_000 }, async (t) => {
  const dataDir = useTempDir(t, 'helmx-hc-live-')
  const gate = deferred<void>()
  const base = createPluginHostBackendFixture()
  const host = new PluginHost({
    dataDir,
    buildProvider: createPluginBuildProvider(),
    host: {
      ...base,
      emitEvent: () => {},
      getConversationOwnership: () => 'human',
      humanChannel: {
        submitInput: async () => {
          await gate.promise
          return { submissionId: 'sub-1' }
        },
        waitForInput: async () => {
          throw new Error('unused')
        },
        withdrawQueuedInput: async () => ({ status: 'withdrawn' }),
        continueConversation: async () => ({ submissionId: 'sub-2' }),
        abortConversation: async () => {},
        resetConversation: async () => {
          throw new Error('unused')
        },
        compactConversation: async () => {
          throw new Error('unused')
        },
        createConversation: async () => {
          throw new Error('unused')
        },
        forkConversation: async () => {
          throw new Error('unused')
        },
        updateConversation: async () => {
          throw new Error('unused')
        },
        listAsks: () => [],
        getAsk: () => undefined,
        answerAsk: async () => {},
      },
    },
    docs: new MemoryDocStore(),
  })
  t.after(() => host.dispose(), { timeout: 60_000 })

  let handle!: HumanChannelHandle
  await host.register({
    id: 'ext:wechat-live',
    definePlugin(ctx) {
      handle = ctx.humanChannel({ label: 'WeChat Live' })
    },
  })

  const stale = handle
  const pending = stale.submitInput(1, 'in-flight')
  await assertRejectsCode(() => host.disable('ext:wechat-live'), 'plugin_has_live_tasks', 409)
  gate.resolve()
  assert.deepEqual(await pending, { submissionId: 'sub-1' })

  await host.disable('ext:wechat-live')
  await assertRejectsCode(() => stale.submitInput(1, 'after disable'), 'plugin_context_expired', 409)
  assert.throws(() => stale.listAsks(1), isHelmxErr('plugin_context_expired', 409))

  await host.enable('ext:wechat-live')
  // Old handle from cycle 1 stays expired forever while fresh handle works.
  await assertRejectsCode(() => stale.submitInput(1, 'still stale'), 'plugin_context_expired', 409)
  const res = await handle.submitInput(1, 'cycle 2 ok')
  assert.equal(res.submissionId, 'sub-1')
})

// ---------------------------------------------------------------------------
// 2. Real KernelRuntime end-to-end channel flows, queue, asks, reset/compact/fork, ownership red line
// ---------------------------------------------------------------------------

test('real KernelRuntime: HumanChannelHandle full interactive lifecycle, durable channel provenance & red line', { timeout: 60_000 }, async (t) => {
  const { kernel, faux } = await openRuntimeWithCleanup(t, 'helmx-hc-rt-')

  const toolGate = deferred<void>()
  const disposeSecret = kernel.stash.addRedaction('WECHAT_SECRET_XYZ')

  let channel!: HumanChannelHandle
  let hostApi!: HelmxHostApi
  const settledLog: TurnSettledPayload[] = []

  await kernel.plugins.register({
    id: 'ext:wechat',
    name: { en: 'WeChat', 'zh-CN': '微信' },
    definePlugin(ctx) {
      channel = ctx.humanChannel({
        label: { en: 'WeChat', 'zh-CN': '微信' },
        icon: 'message-circle',
      })
      hostApi = ctx.host
      ctx.hook.onTurnSettled((payload) => {
        settledLog.push(payload)
      })
      ctx.tool({
        name: 'hold_turn',
        description: 'holds the current turn until released',
        inputSchema: { type: 'object', additionalProperties: false },
        execute: async () => {
          await toolGate.promise
          return 'released'
        },
      })
    },
  })
  kernel.refreshPluginTools()

  try {
    // 1. /new with empty args & explicit profile/title: always ownedBy='human'; rejects caller ownedBy.
    const emptyConv = await channel.createConversation()
    assert.equal(emptyConv.ownedBy, 'human')
    const conv = await channel.createConversation({ profileId: 'assistant' })
    assert.equal(conv.ownedBy, 'human')
    assert.equal(conv.title, '')
    await assertRejectsCode(
      () => channel.createConversation({ ownedBy: 'helmx' } as never),
      'validation_error',
      400,
    )

    // 2. Reject invalid submitInput options (replaceFromEntryId, origin, channel, whenIdle, blank metadata).
    for (const badOpts of [
      { replaceFromEntryId: 1 },
      { origin: 'agent' },
      { channel: { pluginId: 'other' } },
      { whenIdle: 'reject' },
      { externalMessageId: '   ' },
    ]) {
      await assertRejectsCode(
        () => channel.submitInput(conv.id, 'bad', badOpts as never),
        'validation_error',
        400,
      )
    }

    // 3. Submit normal input with attachments + external metadata (with SecretStash secret redacted) + requestId dedup.
    const art = await hostApi.createArtifact(conv.id, {
      name: 'wechat-note.txt',
      mimeType: 'text/plain',
      bytes: new TextEncoder().encode('attachment body'),
    })
    faux.setResponses([
      () => fauxAssistantMessage('Reply with WECHAT_SECRET_XYZ redacted'),
      () => fauxAssistantMessage('After supersede'),
    ])
    const sub1 = await channel.submitInput(conv.id, 'Hello from WeChat WECHAT_SECRET_XYZ', {
      requestId: 'wechat:msg-100',
      attachments: [art.id],
      externalMessageId: 'msg-WECHAT_SECRET_XYZ',
      externalThreadId: 'wx-chat-9',
      senderName: 'Alice WECHAT_SECRET_XYZ',
    })
    const wait1 = await channel.waitForInput(conv.id, sub1.submissionId)
    assert.equal(wait1.text, 'Reply with [REDACTED] redacted')
    assert.ok(kernel.conversations.getConversation(conv.id).title.length > 0, 'first input auto-derives title')

    // Duplicate requestId returns exact existing submissionId without triggering a second turn.
    const dupSub = await channel.submitInput(conv.id, 'Hello duplicate', { requestId: 'wechat:msg-100' })
    assert.equal(dupSub.submissionId, sub1.submissionId)
    await kernel.conversations.waitForIdle(conv.id)
    assert.equal(settledLog.length, 1)

    // Check durable entry provenance + redaction + completed assistantText.
    const detail = await kernel.conversations.getConversationDetail(conv.id, { limit: 20 })
    const inputEntry = detail.entries.find((e) => e.kind === 'helmx.input')
    assert.ok(inputEntry)
    const entryData = inputEntry.data as Record<string, unknown>
    assert.equal(entryData['origin'], 'human')
    assert.deepEqual(entryData['channel'], {
      pluginId: 'ext:wechat',
      externalMessageId: 'msg-[REDACTED]',
      externalThreadId: 'wx-chat-9',
      senderName: 'Alice [REDACTED]',
    })
    assert.equal(settledLog[0]?.outcome, 'completed')
    assert.equal(settledLog[0]?.assistantText, 'Reply with [REDACTED] redacted')
    assert.deepEqual(settledLog[0]?.inputs[0]?.channel, entryData['channel'])

    // 4. whenPendingAsk: 'reject' vs supersede, plus listAsks & answerAsk (cross-conversation 403 + CAS 409).
    const otherConv = await channel.createConversation({ title: 'Other' })
    const foreignAskPromise = kernel.asks.createAsk({
      id: 'ask-foreign',
      conversationId: otherConv.id,
      ownerPluginId: 'ext:wechat',
      title: 'Foreign confirm',
      fields: [{ name: 'ok', label: 'OK', type: 'confirm' }],
    })
    const ownAskPromise = kernel.asks.createAsk({
      id: 'ask-own',
      conversationId: conv.id,
      ownerPluginId: 'ext:wechat',
      title: 'Own confirm',
      expectedStateSeq: kernel.conversations.getConversation(conv.id).stateChangeSeq,
      fields: [{ name: 'ok', label: 'OK', type: 'confirm' }],
    })
    await waitFor(() => channel.listAsks(conv.id, 'pending').length === 1, 5_000)

    // Cannot answer foreign AskDoc targeting another conversation -> 403 ask_conversation_mismatch.
    await assertRejectsCode(
      () => channel.answerAsk(conv.id, 'ask-foreign', { ok: 'true' }),
      'ask_conversation_mismatch',
      403,
    )
    // Stale expectedStateSeq -> 409 ask_state_conflict.
    const listedAsk = channel.listAsks(conv.id, 'pending')[0]!
    await assertRejectsCode(
      () =>
        channel.answerAsk(
          conv.id,
          listedAsk.id,
          { ok: 'true' },
          { expectedStateSeq: (listedAsk.expectedStateSeq ?? 0) + 99 },
        ),
      'ask_state_conflict',
      409,
    )
    // whenPendingAsk: 'reject' leaves title/state untouched and fails 409 ask_pending.
    await assertRejectsCode(
      () => channel.submitInput(conv.id, 'blocked by ask', { whenPendingAsk: 'reject' }),
      'ask_pending',
      409,
    )
    // Valid answer settles ownAskPromise.
    await channel.answerAsk(conv.id, listedAsk.id, { ok: 'true' }, { expectedStateSeq: listedAsk.expectedStateSeq })
    const answered = await ownAskPromise
    assert.equal(answered.status, 'answered')
    assert.deepEqual(answered.answers, { ok: 'true' })

    // Direct channel input without whenPendingAsk='reject' supersedes pending asks.
    const askToSupersedePromise = kernel.asks.createAsk({
      id: 'ask-supersede',
      conversationId: conv.id,
      ownerPluginId: 'ext:wechat',
      title: 'Supersede me',
      fields: [{ name: 'ok', label: 'OK', type: 'confirm' }],
    })
    await waitFor(() => channel.listAsks(conv.id, 'pending').length === 1, 5_000)
    await channel.submitInput(conv.id, 'user replied directly instead of clicking card')
    await kernel.conversations.waitForIdle(conv.id)
    const superseded = await askToSupersedePromise
    assert.equal(superseded.status, 'superseded')

    // Clean up foreign ask
    await kernel.asks.cancelAsk('ask-foreign', 'cancelled')
    await foreignAskPromise

    // 5. Busy queue (live.queuedInputs preserves channel), withdrawQueuedInput, abortConversation & continueConversation (/retry).
    faux.setResponses([
      () => fauxAssistantMessage([fauxToolCall('hold_turn', {})], { stopReason: 'toolUse' }),
      () => fauxAssistantMessage('should abort before here'),
    ])
    await channel.submitInput(conv.id, 'start paused tool turn')
    await waitFor(() => kernel.conversations.getConversation(conv.id).status === 'working', 5_000)

    const queuedSub = await channel.submitInput(conv.id, 'queued followUp via WeChat', {
      whenBusy: 'followUp',
      externalMessageId: 'msg-queued-1',
      senderName: 'Bob',
    })
    await waitFor(
      () =>
        ((kernel.events.currentSnapshot().conversationLives ?? []).find((l) => l.conversationId === conv.id)
          ?.queuedInputs?.length ?? 0) === 1,
      5_000,
    )
    const liveQueued = (kernel.events.currentSnapshot().conversationLives ?? []).find(
      (l) => l.conversationId === conv.id,
    )!.queuedInputs![0]!
    assert.deepEqual(liveQueued.channel, {
      pluginId: 'ext:wechat',
      externalMessageId: 'msg-queued-1',
      senderName: 'Bob',
    })

    const withdrawn = await channel.withdrawQueuedInput(conv.id, { submissionId: Number(queuedSub.submissionId) })
    assert.equal(withdrawn.status, 'withdrawn')

    // Abort paused turn (/stop) -> aborted turn_settled omits assistantText (must not leak prior completed turn text!).
    await channel.abortConversation(conv.id)
    toolGate.resolve()
    await kernel.conversations.waitForIdle(conv.id)
    const abortedSettled = settledLog.at(-1)!
    assert.equal(abortedSettled.outcome, 'aborted')
    assert.equal('assistantText' in abortedSettled, false)

    // /retry (continueConversation) continues cleanly on aborted tail when last non-system message is user/toolResult.
    faux.setResponses([() => fauxAssistantMessage('Resumed after abort')])
    const retryConv = await channel.createConversation({ title: 'Retry Host' })
    faux.setResponses([
      () => fauxAssistantMessage('fail turn', { stopReason: 'error', errorMessage: 'boom' }),
      () => fauxAssistantMessage('Recovered reply via /retry'),
    ])
    await channel.submitInput(retryConv.id, 'initial failing prompt', { externalMessageId: 'msg-fail' })
    await kernel.conversations.waitForIdle(retryConv.id)
    const failedSettled = settledLog.at(-1)!
    assert.equal(failedSettled.outcome, 'failed')
    assert.equal('assistantText' in failedSettled, false)

    const contSub = await channel.continueConversation(retryConv.id)
    const contWait = await channel.waitForInput(retryConv.id, contSub.submissionId)
    assert.equal(contWait.text, 'Recovered reply via /retry')

    // 6. /clear, /compact, /fork, updateConversation all preserve ownedBy='human'.
    const updated = await channel.updateConversation(conv.id, { title: 'WeChat Renamed' })
    assert.equal(updated.ownedBy, 'human')
    assert.equal(updated.title, 'WeChat Renamed')

    const forked = await channel.forkConversation(conv.id, { title: 'WeChat Fork' })
    assert.equal(forked.ownedBy, 'human')
    assert.equal(forked.parentConversationId, undefined)
    await assertRejectsCode(
      () => channel.forkConversation(conv.id, { ownedBy: 'helmx' } as never),
      'validation_error',
      400,
    )
    await assertRejectsCode(
      () => channel.forkConversation(conv.id, { parentConversationId: 1 } as never),
      'validation_error',
      400,
    )

    faux.setResponses([() => fauxAssistantMessage('compaction summary')])
    const compacted = await channel.compactConversation(conv.id, { instructions: 'summarize briefly' })
    assert.equal(compacted.conversation.ownedBy, 'human')
    assert.ok(compacted.taskId > 0)

    const cleared = await channel.resetConversation(conv.id, { handoff: 'fresh session' })
    assert.equal(cleared.ownedBy, 'human')

    // 7. Ownership red line: EVERY handle method targeting helmx-owned conversation rejects 409 ownership_conflict.
    const helmxConv = await kernel.conversations.createConversation({ title: 'Automation', ownedBy: 'helmx' })
    await assertRejectsCode(() => channel.submitInput(helmxConv.id, 'nope'), 'ownership_conflict', 409)
    await assertRejectsCode(() => channel.waitForInput(helmxConv.id, '1'), 'ownership_conflict', 409)
    await assertRejectsCode(
      () => channel.withdrawQueuedInput(helmxConv.id, { submissionId: 1 }),
      'ownership_conflict',
      409,
    )
    await assertRejectsCode(() => channel.continueConversation(helmxConv.id), 'ownership_conflict', 409)
    await assertRejectsCode(() => channel.abortConversation(helmxConv.id), 'ownership_conflict', 409)
    await assertRejectsCode(() => channel.resetConversation(helmxConv.id), 'ownership_conflict', 409)
    await assertRejectsCode(() => channel.compactConversation(helmxConv.id), 'ownership_conflict', 409)
    await assertRejectsCode(() => channel.forkConversation(helmxConv.id), 'ownership_conflict', 409)
    await assertRejectsCode(
      () => channel.updateConversation(helmxConv.id, { title: 'nope' }),
      'ownership_conflict',
      409,
    )
    assert.throws(() => channel.listAsks(helmxConv.id), isHelmxErr('ownership_conflict', 409))
    await assertRejectsCode(
      () => channel.answerAsk(helmxConv.id, 'ask-own', { ok: 'true' }),
      'ownership_conflict',
      409,
    )

    // Mid-await commit-point ownership check: flipping ownership to helmx inside onInput prevents SDK submission.
    const raceConv = await channel.createConversation({ title: 'Before Flip' })
    let flipOnNextInput = false
    await kernel.plugins.register({
      id: 'ext:flip-hook',
      definePlugin(ctx) {
        ctx.hook.onInput(() => {
          if (flipOnNextInput) {
            kernel.ownership.markOwnership(raceConv.id, 'helmx')
          }
        })
      },
    })
    flipOnNextInput = true
    await assertRejectsCode(
      () => channel.submitInput(raceConv.id, 'must not commit after flip'),
      'ownership_conflict',
      409,
    )
    assert.equal(kernel.conversations.getConversation(raceConv.id).title, 'Before Flip')
  } finally {
    toolGate.resolve()
    disposeSecret()
  }
})

// ---------------------------------------------------------------------------
// 3. onInput hook anti-forging & non-builtin ctx.host ownership closure & HTTP process-token guard
// ---------------------------------------------------------------------------

test('onInput hooks cannot forge, strip, or mutate input.channel (continue or transform)', { timeout: 60_000 }, async (t) => {
  const { kernel, faux } = await openRuntimeWithCleanup(t, 'helmx-hc-hook-forge-')

  let channel!: HumanChannelHandle
  let mode: 'forge-transform' | 'strip-transform' | 'mutate-continue' | 'valid-transform' = 'valid-transform'

  await kernel.plugins.register({
    id: 'ext:channel',
    definePlugin(ctx) {
      channel = ctx.humanChannel({ label: 'Channel' })
    },
  })
  await kernel.plugins.register({
    id: 'ext:auditor',
    definePlugin(ctx) {
      ctx.hook.onInput((payload) => {
        if (mode === 'forge-transform') {
          return {
            action: 'transform',
            value: {
              ...payload,
              input: {
                ...payload.input,
                channel: { pluginId: 'ext:forged' },
              },
            },
          }
        }
        if (mode === 'strip-transform') {
          const rest = { ...payload.input }
          delete rest.channel
          return {
            action: 'transform',
            value: { ...payload, input: rest },
          }
        }
        if (mode === 'mutate-continue') {
          payload.input.channel = { pluginId: 'ext:mutated-in-place' }
          return { action: 'continue' }
        }
        return {
          action: 'transform',
          value: {
            ...payload,
            input: {
              ...payload.input,
              text: `[rewritten] ${payload.input.text}`,
            },
          },
        }
      })
    },
  })

  const conv = await channel.createConversation({ title: 'Hook Forge Test' })

  mode = 'forge-transform'
  await assertRejectsCode(
    () => kernel.conversations.submitInput(conv.id, 'direct web input'),
    'invalid_hook_result',
    500,
  )

  mode = 'strip-transform'
  await assertRejectsCode(
    () => channel.submitInput(conv.id, 'channel input'),
    'invalid_hook_result',
    500,
  )

  mode = 'mutate-continue'
  await assertRejectsCode(
    () => channel.submitInput(conv.id, 'channel input'),
    'invalid_hook_result',
    500,
  )

  mode = 'valid-transform'
  faux.setResponses([() => fauxAssistantMessage('ok transformed')])
  const okSub = await channel.submitInput(conv.id, 'hello', { externalMessageId: 'ext-ok-1' })
  await channel.waitForInput(conv.id, okSub.submissionId)
  const detail = await kernel.conversations.getConversationDetail(conv.id, { limit: 10 })
  const entry = detail.entries.find((e) => e.kind === 'helmx.input')
  assert.ok(entry)
  assert.equal((entry.data as Record<string, unknown>)['text'], '[rewritten] hello')
  assert.deepEqual((entry.data as Record<string, unknown>)['channel'], {
    pluginId: 'ext:channel',
    externalMessageId: 'ext-ok-1',
  })
})

test('ctx.host parity, core:* action parity, HTTP process token parity, self-approval & Plan Mode guards', { timeout: 60_000 }, async (t) => {
  const { kernel, faux } = await openRuntimeWithCleanup(t, 'helmx-hc-security-')

  let extHost!: HelmxHostApi
  let builtinHost!: HelmxHostApi
  await kernel.plugins.register({
    id: 'ext:untrusted-shape',
    definePlugin(ctx) {
      ctx.configSchema({ label: { type: 'string', default: 'v1' } })
      extHost = ctx.host
    },
  })
  await kernel.plugins.register({
    id: 'builtin:trusted-shape',
    definePlugin(ctx) {
      builtinHost = ctx.host
    },
  })

  const humanConv = await kernel.conversations.createConversation({ title: 'Human Owned' })

  // 1. Full parity on ctx.host across external and builtin plugins (create defaults 'human', fork inherits source + sets forkedFrom)
  const extDefaultConv = await extHost.createConversation({ title: 'Ext Default' })
  assert.equal(extDefaultConv.ownedBy, 'human')
  const autoConv = await extHost.createConversation({ title: 'Auto Explicit', ownedBy: 'helmx' })
  assert.equal(autoConv.ownedBy, 'helmx')

  const builtinDefaultConv = await builtinHost.createConversation({ title: 'Builtin Default' })
  assert.equal(builtinDefaultConv.ownedBy, 'human')
  const builtinAuto = await builtinHost.createConversation({ title: 'Builtin Explicit', ownedBy: 'helmx' })
  assert.equal(builtinAuto.ownedBy, 'helmx')

  faux.setResponses([() => fauxAssistantMessage('fork seed')])
  await kernel.conversations.submitInput(humanConv.id, 'seed turn for fork')
  await kernel.conversations.waitForIdle(humanConv.id)

  const extForkHuman = await extHost.forkConversation(humanConv.id, { title: 'Ext Fork Human' })
  assert.equal(extForkHuman.ownedBy, 'human')
  assert.equal(extForkHuman.parentConversationId, undefined)
  assert.equal(extForkHuman.forkedFrom?.conversationId, humanConv.id)

  const builtinForkHelmx = await builtinHost.forkConversation(humanConv.id, {
    title: 'Builtin Fork Explicit Helmx',
    ownedBy: 'helmx',
  })
  assert.equal(builtinForkHelmx.ownedBy, 'helmx')
  assert.equal(builtinForkHelmx.forkedFrom?.conversationId, humanConv.id)

  const updatedHumanByExt = await extHost.updateConversation(humanConv.id, { title: 'Ext Updated', tags: ['ext'] })
  assert.equal(updatedHumanByExt.title, 'Ext Updated')
  assert.deepEqual(updatedHumanByExt.tags, ['ext'])

  const rtModelHuman = await extHost.setConversationRuntimeModel(humanConv.id, { model: 'faux/faux-1' })
  assert.equal(rtModelHuman.runtimeModelOverride, true)
  await extHost.setConversationRuntimeModel(humanConv.id, null)

  extHost.markConversationOwnership(humanConv.id, 'helmx')
  assert.equal(kernel.ownership.getOwnership(humanConv.id), 'helmx')
  extHost.markConversationOwnership(humanConv.id, 'human')
  assert.equal(kernel.ownership.getOwnership(humanConv.id), 'human')

  const updatedAuto = await extHost.updateConversation(autoConv.id, { title: 'Auto Updated' })
  assert.equal(updatedAuto.title, 'Auto Updated')

  const updatedHumanByBuiltin = await builtinHost.updateConversation(humanConv.id, {
    title: 'Builtin Updated',
    tags: ['tagged'],
    model: 'faux/faux-1',
  })
  assert.equal(updatedHumanByBuiltin.title, 'Builtin Updated')
  assert.deepEqual(updatedHumanByBuiltin.tags, ['tagged'])

  // Both external and builtin plugins can prepare/invoke core:* actions without ownership/plugin-id bans.
  const pluginList = (await extHost.invokeAction('core:plugins', 'list', {})) as Array<{ id: string }>
  assert.ok(Array.isArray(pluginList) && pluginList.some((p) => p.id === 'ext:untrusted-shape'))
  assert.doesNotThrow(() =>
    extHost.prepareAction('core:plugins', 'config_set', { id: 'ext:untrusted-shape', values: { label: 'prep-ok' } }),
  )
  const extCfgRes = await extHost.invokeAction('core:plugins', 'config_set', {
    id: 'ext:untrusted-shape',
    values: { label: 'by-ext' },
  })
  assert.deepEqual(extCfgRes, { ok: true })
  assert.equal(kernel.plugins.get('ext:untrusted-shape')?.publicConfig?.label, 'by-ext')

  const builtinCfgFromAuto = await builtinHost.invokeAction(
    'core:plugins',
    'config_set',
    { id: 'ext:untrusted-shape', values: { label: 'by-builtin-auto' } },
    { conversationId: autoConv.id },
  )
  assert.deepEqual(builtinCfgFromAuto, { ok: true })
  assert.equal(kernel.plugins.get('ext:untrusted-shape')?.publicConfig?.label, 'by-builtin-auto')

  const builtinCfgRes = await builtinHost.invokeAction(
    'core:plugins',
    'config_set',
    { id: 'ext:untrusted-shape', values: { label: 'by-builtin' } },
    { conversationId: humanConv.id },
  )
  assert.deepEqual(builtinCfgRes, { ok: true })
  assert.equal(kernel.plugins.get('ext:untrusted-shape')?.publicConfig?.label, 'by-builtin')

  // 2. HTTP process token parity + retained invariants:
  //    - unscoped, local/remote/child/helmx scoped tokens all pass core routes, credentials, env/exec, artifacts, asks;
  //    - tampered MAC/scope still fails 401;
  //    - self-approval on own conversation's pending ask fails 409 self_mutation_forbidden (both /api/asks and /api/actions);
  //    - active Plan Mode (CONVERSATION_ACTION_GUARD_CAPABILITY_ID) blocks non-idempotent HTTP & action mutations for scoped tokens.
  const { token: userToken } = await kernel.auth.setup('human-pass-12345')
  const processHandle = kernel.processTokens.createProcessToken()
  t.after(() => processHandle.dispose(), { timeout: 60_000 })
  const unscopedProcessToken = processHandle.token
  const localHumanScoped = processHandle.tokenForScope({ nodeId: 'local', conversationId: humanConv.id })
  const remoteScoped = processHandle.tokenForScope({ nodeId: 'remote-a', conversationId: humanConv.id })
  const childHumanConv = await kernel.conversations.createConversation({
    title: 'Child Human',
    parentConversationId: humanConv.id,
    ownedBy: 'human',
  })
  const childScoped = processHandle.tokenForScope({ nodeId: 'local', conversationId: childHumanConv.id })
  const helmxScoped = processHandle.tokenForScope({ nodeId: 'local', conversationId: autoConv.id })
  const otherHumanConv = await kernel.conversations.createConversation({ title: 'Other Human', ownedBy: 'human' })
  const otherHumanScoped = processHandle.tokenForScope({ nodeId: 'local', conversationId: otherHumanConv.id })

  const askForCancel = kernel.asks.createAsk({
    id: 'ask-guard-cancel',
    conversationId: humanConv.id,
    ownerPluginId: 'ext:untrusted-shape',
    title: 'Approval Guard',
    fields: [{ name: 'ok', label: 'OK', type: 'confirm' }],
  })
  const askForAnswer = kernel.asks.createAsk({
    id: 'ask-guard-answer',
    conversationId: humanConv.id,
    ownerPluginId: 'ext:untrusted-shape',
    title: 'Approval Answer Guard',
    fields: [{ name: 'ok', label: 'OK', type: 'confirm' }],
  })
  askForCancel.catch(() => {})
  askForAnswer.catch(() => {})

  const handler = createHubHandler(kernel as never)
  const httpCall = async (method: string, path: string, token: string, body?: unknown) => {
    const res = await handler(
      new Request(`http://127.0.0.1:3202${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }),
    )
    const parsed = (await res.json()) as Record<string, unknown>
    return { status: res.status, body: parsed }
  }

  // Tampered MAC or scope claims are still rejected at authentication (401 unauthorized).
  const scopeParts = localHumanScoped.split('~')
  const lastHex = scopeParts[4]!.slice(-1)
  const flippedHex = lastHex === '0' ? '1' : '0'
  const tamperedMac = `${scopeParts.slice(0, 4).join('~')}~${scopeParts[4]!.slice(0, -1)}${flippedHex}`
  const tamperedConv = `${scopeParts[0]}~${scopeParts[1]}~${otherHumanConv.id}~${scopeParts[3]}~${scopeParts[4]}`
  for (const badToken of [tamperedMac, tamperedConv, 'hxp~local~1~bad~bad']) {
    assert.equal((await httpCall('GET', '/api/plugins', badToken)).status, 401, 'tampered scoped token must return 401')
  }

  // Unscoped, remote, child, helmx, and local human process tokens all succeed across core governance, credentials, env/exec & foreign artifacts.
  const artifactPayload = { name: 'note.txt', contentBase64: Buffer.from('hello').toString('base64') }
  for (const [label, token] of [
    ['unscoped', unscopedProcessToken],
    ['remoteScoped', remoteScoped],
    ['childScoped', childScoped],
    ['helmxScoped', helmxScoped],
    ['localHumanScoped', localHumanScoped],
  ] as const) {
    assert.equal(
      (await httpCall('PUT', '/api/plugins/ext%3Auntrusted-shape/config', token, { values: { label } })).status,
      200,
      `${label} must succeed on plugin config_set`,
    )
  }
  assert.equal((await httpCall('POST', '/api/plugins/ext%3Auntrusted-shape/disable', helmxScoped)).status, 200)
  assert.equal(kernel.plugins.get('ext:untrusted-shape')?.enabled, false)
  assert.equal((await httpCall('POST', '/api/plugins/ext%3Auntrusted-shape/enable', childScoped)).status, 200)
  assert.equal(kernel.plugins.get('ext:untrusted-shape')?.enabled, true)
  const refreshAllowed = await httpCall('POST', '/api/models/refresh', helmxScoped, {})
  assert.notEqual(refreshAllowed.status, 403, 'helmxScoped must pass process auth on models.refresh')
  assert.equal((await httpCall('PUT', '/api/models/default', unscopedProcessToken, { thinkingLevel: 'low' })).status, 200)
  assert.equal((await httpCall('POST', '/api/nodes/issue', childScoped, { nodeId: 'node-scoped-ok' })).status, 201)
  assert.equal(
    (
      await httpCall('POST', '/api/env/exec', helmxScoped, {
        command: [process.execPath, '-e', 'process.stdout.write("hi")'],
      })
    ).status,
    200,
  )
  assert.equal((await httpCall('PUT', '/api/credentials/faux', localHumanScoped, { value: 'sk-cli-ok' })).status, 200)
  assert.equal((await httpCall('DELETE', '/api/credentials/faux', helmxScoped)).status, 200)
  assert.equal(
    (await httpCall('POST', `/api/conversations/${humanConv.id}/artifacts`, localHumanScoped, artifactPayload)).status,
    201,
  )
  assert.equal(
    (await httpCall('POST', `/api/conversations/${otherHumanConv.id}/artifacts`, localHumanScoped, artifactPayload)).status,
    201,
  )

  // Self-approval guard: token scoped to ask's own conversation (humanConv.id) MUST get 409 self_mutation_forbidden
  // on both POST /api/asks/:id/answer and POST /api/actions/core%3Aasks/answer (even with omitted or spoofed conversationId).
  const selfHttpAnswer = await httpCall('POST', '/api/asks/ask-guard-answer/answer', localHumanScoped, {
    answers: { ok: 'true' },
  })
  assert.equal(selfHttpAnswer.status, 409)
  assert.equal((selfHttpAnswer.body.error as { code?: string })?.code, 'self_mutation_forbidden')

  for (const body of [
    { input: { id: 'ask-guard-answer', answers: { ok: 'true' } }, conversationId: humanConv.id },
    { input: { id: 'ask-guard-answer', answers: { ok: 'true' } } },
    { input: { id: 'ask-guard-answer', answers: { ok: 'true' } }, conversationId: otherHumanConv.id },
  ]) {
    const selfActionAnswer = await httpCall('POST', '/api/actions/core%3Aasks/answer', localHumanScoped, body)
    assert.equal(selfActionAnswer.status, 409)
    assert.equal((selfActionAnswer.body.error as { code?: string })?.code, 'self_mutation_forbidden')
  }

  // Cross-conversation process token (otherHumanScoped) CAN answer askForAnswer on humanConv.id!
  const crossAnswerRes = await httpCall('POST', '/api/asks/ask-guard-answer/answer', otherHumanScoped, {
    answers: { ok: 'true' },
  })
  assert.equal(crossAnswerRes.status, 200)
  const answeredAsk = await askForAnswer
  assert.equal(answeredAsk.status, 'answered')
  assert.equal(answeredAsk.answers.ok, 'true')

  // Process token can cancel pending ask via HTTP and actions.
  const cancelByProcess = await httpCall('POST', '/api/asks/ask-guard-cancel/cancel', helmxScoped)
  assert.equal(cancelByProcess.status, 200)
  const cancelledAsk = await askForCancel
  assert.equal(cancelledAsk.status, 'cancelled')

  // Active CONVERSATION_ACTION_GUARD_CAPABILITY_ID (e.g. Plan mode) STILL blocks non-idempotent HTTP & action mutations for scoped tokens.
  await kernel.plugins.register({
    id: 'test:plan-guard-sim',
    definePlugin(ctx) {
      ctx.provide<ConversationActionGuardCapability>(CONVERSATION_ACTION_GUARD_CAPABILITY_ID, {
        assertActionAllowed(input) {
          if (input.conversationId === humanConv.id && !input.idempotent) {
            throw new HelmxError('forbidden', 'blocked while conversation is in Plan mode', 403)
          }
        },
      })
    },
  })
  assert.equal(
    (await httpCall('PUT', '/api/plugins/ext%3Auntrusted-shape/config', localHumanScoped, { values: { label: 'blocked' } }))
      .status,
    403,
  )
  assert.equal((await httpCall('POST', '/api/models/refresh', localHumanScoped, {})).status, 403)
  assert.equal((await httpCall('POST', '/api/nodes/issue', localHumanScoped, { nodeId: 'node-blocked' })).status, 403)
  assert.equal((await httpCall('POST', '/api/env/exec', localHumanScoped, { command: 'echo blocked' })).status, 403)
  assert.equal(
    (await httpCall('POST', `/api/conversations/${humanConv.id}/artifacts`, localHumanScoped, artifactPayload)).status,
    403,
  )
  assert.equal(
    (
      await httpCall('POST', '/api/actions/core%3Aplugins/config_set', localHumanScoped, {
        input: { id: 'ext:untrusted-shape', values: { label: 'blocked-action' } },
      })
    ).status,
    403,
  )
  // Read routes remain permitted while Plan Mode is active.
  assert.equal((await httpCall('GET', '/api/plugins', localHumanScoped)).status, 200)
  assert.equal((await httpCall('GET', '/api/plugins/ext%3Auntrusted-shape/manifest', localHumanScoped)).status, 200)
  assert.equal((await httpCall('GET', '/api/plugins/ext%3Auntrusted-shape/config', localHumanScoped)).status, 200)
  await kernel.plugins.disable('test:plan-guard-sim')

  // Unscoped read route & human user token continue working normally.
  assert.equal((await httpCall('GET', '/api/plugins', unscopedProcessToken)).status, 200)
  assert.equal(
    (await httpCall('PUT', '/api/plugins/ext%3Auntrusted-shape/config', userToken, { values: { label: 'v3' } })).status,
    200,
  )
  assert.equal((await httpCall('POST', '/api/plugins/ext%3Auntrusted-shape/disable', userToken)).status, 200)
  assert.equal((await httpCall('POST', '/api/plugins/ext%3Auntrusted-shape/enable', userToken)).status, 200)
})

// ---------------------------------------------------------------------------
// 4. Descendant ask authorization (32 hops, human boundary isolation, cycle-safe, CAS)
// ---------------------------------------------------------------------------

test(
  'real KernelRuntime: HumanChannelHandle listAsks(includeDescendants) & descendant answerAsk boundary + CAS',
  { timeout: 60_000 },
  async (t) => {
    const { kernel } = await openRuntimeWithCleanup(t, 'helmx-hc-desc-asks-')

    let channel!: HumanChannelHandle
    await kernel.plugins.register({
      id: 'ext:wechat-desc',
      definePlugin(ctx) {
        channel = ctx.humanChannel({ label: 'WeChat' })
      },
    })

    const rootHuman = await channel.createConversation({ title: 'Root Human' })

    // Build 33 hops of helmx-owned descendants: rootHuman -> d1 -> ... -> d32 -> d33.
    const chainIds: number[] = []
    let parentId = rootHuman.id
    for (let depth = 1; depth <= 33; depth += 1) {
      const child = await kernel.conversations.createConversation({
        title: `helmx-d${depth}`,
        parentConversationId: parentId,
        ownedBy: 'helmx',
      })
      chainIds.push(child.id)
      parentId = child.id
    }
    const d1Id = chainIds[0]!
    const d32Id = chainIds[31]!
    const d33Id = chainIds[32]!

    // Intermediate human conversation under rootHuman cuts off its own subtree from rootHuman.
    const humanChild = await kernel.conversations.createConversation({
      title: 'Intermediate Human',
      parentConversationId: rootHuman.id,
      ownedBy: 'human',
    })
    const helmxUnderHumanChild = await kernel.conversations.createConversation({
      title: 'Helmx under Intermediate Human',
      parentConversationId: humanChild.id,
      ownedBy: 'helmx',
    })
    const unrelatedHelmx = await kernel.conversations.createConversation({
      title: 'Unrelated Helmx',
      ownedBy: 'helmx',
    })

    const askPromises = [
      kernel.asks.createAsk({
        id: 'ask-root',
        conversationId: rootHuman.id,
        ownerPluginId: 'ext:wechat-desc',
        title: 'Root Ask',
        fields: [{ name: 'ok', label: 'OK', type: 'confirm' }],
      }),
      kernel.asks.createAsk({
        id: 'ask-d1',
        conversationId: d1Id,
        ownerPluginId: 'ext:wechat-desc',
        title: 'D1 Ask',
        fields: [{ name: 'ok', label: 'OK', type: 'confirm' }],
      }),
      kernel.asks.createAsk({
        id: 'ask-d32',
        conversationId: d32Id,
        ownerPluginId: 'ext:wechat-desc',
        title: 'D32 Ask',
        expectedStateSeq: kernel.conversations.getConversation(d32Id).stateChangeSeq,
        fields: [{ name: 'ok', label: 'OK', type: 'confirm' }],
      }),
      kernel.asks.createAsk({
        id: 'ask-d33',
        conversationId: d33Id,
        ownerPluginId: 'ext:wechat-desc',
        title: 'D33 Ask (too deep)',
        fields: [{ name: 'ok', label: 'OK', type: 'confirm' }],
      }),
      kernel.asks.createAsk({
        id: 'ask-human-child',
        conversationId: humanChild.id,
        ownerPluginId: 'ext:wechat-desc',
        title: 'Human child Ask',
        fields: [{ name: 'ok', label: 'OK', type: 'confirm' }],
      }),
      kernel.asks.createAsk({
        id: 'ask-helmx-under-human',
        conversationId: helmxUnderHumanChild.id,
        ownerPluginId: 'ext:wechat-desc',
        title: 'Helmx under human child Ask',
        fields: [{ name: 'ok', label: 'OK', type: 'confirm' }],
      }),
      kernel.asks.createAsk({
        id: 'ask-unrelated',
        conversationId: unrelatedHelmx.id,
        ownerPluginId: 'ext:wechat-desc',
        title: 'Unrelated Ask',
        fields: [{ name: 'ok', label: 'OK', type: 'confirm' }],
      }),
    ]

    try {
      await waitFor(() => channel.listAsks(rootHuman.id, 'pending', { includeDescendants: true }).length === 3, 5_000)

      // Default listAsks stays strictly scoped to rootHuman.
      assert.deepEqual(
        channel.listAsks(rootHuman.id, 'pending').map((a) => a.id),
        ['ask-root'],
      )
      assert.deepEqual(
        channel.listAsks(rootHuman.id, 'pending', { includeDescendants: false }).map((a) => a.id),
        ['ask-root'],
      )

      // includeDescendants collects root + helmx descendants up to 32 hops, skipping 33rd hop and intermediate human subtrees.
      const descendantIds = channel
        .listAsks(rootHuman.id, 'pending', { includeDescendants: true })
        .map((a) => a.id)
      assert.deepEqual(new Set(descendantIds), new Set(['ask-root', 'ask-d1', 'ask-d32']))

      // Invalid listAsks options reject explicitly; helmx root still rejects 409 ownership_conflict.
      assert.throws(() => channel.listAsks(rootHuman.id, 'pending', 'bad' as never), isHelmxErr('validation_error', 400))
      assert.throws(
        () => channel.listAsks(rootHuman.id, 'pending', { includeDescendants: 'yes' as never }),
        isHelmxErr('validation_error', 400),
      )
      assert.throws(
        () => channel.listAsks(d1Id, 'pending', { includeDescendants: true }),
        isHelmxErr('ownership_conflict', 409),
      )

      // Out-of-scope descendants / intermediate human branches / unrelated conversations reject 403 ask_conversation_mismatch.
      for (const blockedAskId of ['ask-d33', 'ask-human-child', 'ask-helmx-under-human', 'ask-unrelated']) {
        await assertRejectsCode(
          () => channel.answerAsk(rootHuman.id, blockedAskId, { ok: 'true' }),
          'ask_conversation_mismatch',
          403,
        )
      }

      // 32-hop authorized descendant ask enforces CAS on ask.conversationId (d32Id) and succeeds with matching stateChangeSeq.
      const d32Ask = channel.listAsks(rootHuman.id, 'pending', { includeDescendants: true }).find((a) => a.id === 'ask-d32')!
      await assertRejectsCode(
        () =>
          channel.answerAsk(
            rootHuman.id,
            'ask-d32',
            { ok: 'true' },
            { expectedStateSeq: (d32Ask.expectedStateSeq ?? 0) + 99 },
          ),
        'ask_state_conflict',
        409,
      )
      await channel.answerAsk(
        rootHuman.id,
        'ask-d32',
        { ok: 'true' },
        { expectedStateSeq: d32Ask.expectedStateSeq },
      )
      const resolvedD32 = await askPromises[2]!
      assert.equal(resolvedD32.status, 'answered')
      assert.deepEqual(resolvedD32.answers, { ok: 'true' })
    } finally {
      for (const pendingId of [
        'ask-root',
        'ask-d1',
        'ask-d33',
        'ask-human-child',
        'ask-helmx-under-human',
        'ask-unrelated',
      ]) {
        try {
          await kernel.asks.cancelAsk(pendingId, 'cancelled')
        } catch {
          // ignore if already settled
        }
      }
      await Promise.allSettled(askPromises)
    }
  },
)

test(
  'HumanChannelHandle listAsks & answerAsk terminate cleanly on cyclic parentConversationId graphs',
  { timeout: 60_000 },
  async (t) => {
    const dataDir = useTempDir(t, 'helmx-hc-cycle-')
    const base = createPluginHostBackendFixture()
    const makeSummary = (id: number, parentConversationId: number | undefined, ownedBy: 'human' | 'helmx') => ({
      id,
      title: `Conv ${id}`,
      profileId: 'assistant',
      tags: [],
      ...(parentConversationId !== undefined ? { parentConversationId } : {}),
      ownedBy,
      cwd: dataDir,
      model: 'faux/faux-1',
      thinkingLevel: '',
      status: 'idle' as const,
      stateChangeSeq: 1,
      completionSeq: 0,
      unread: false,
      pinned: false,
      pendingAskCount: 0,
      createdAt: 1,
      updatedAt: 1,
    })
    const convs = [
      // Cycle directly involving root 10: 10 <- 20 <- 21 <- 10
      makeSummary(10, 21, 'human'),
      makeSummary(20, 10, 'helmx'),
      makeSummary(21, 20, 'helmx'),
      // Cycle disconnected from root 10: 30 <-> 31
      makeSummary(30, 31, 'helmx'),
      makeSummary(31, 30, 'helmx'),
    ]
    const byId = new Map(convs.map((c) => [c.id, c]))
    const asks = [
      {
        id: 'ask-10',
        conversationId: 10,
        ownerPluginId: 'ext:cycle',
        title: 'Root',
        fields: [{ name: 'ok', label: 'OK', type: 'confirm' as const }],
        status: 'pending' as const,
        createdAt: 1,
      },
      {
        id: 'ask-21',
        conversationId: 21,
        ownerPluginId: 'ext:cycle',
        title: 'Reachable child',
        fields: [{ name: 'ok', label: 'OK', type: 'confirm' as const }],
        status: 'pending' as const,
        createdAt: 2,
      },
      {
        id: 'ask-30',
        conversationId: 30,
        ownerPluginId: 'ext:cycle',
        title: 'Cycle outside root',
        fields: [{ name: 'ok', label: 'OK', type: 'confirm' as const }],
        status: 'pending' as const,
        createdAt: 3,
      },
    ]

    const host = new PluginHost({
      dataDir,
      buildProvider: createPluginBuildProvider(),
      docs: new MemoryDocStore(),
      host: {
        ...base,
        emitEvent: () => {},
        listConversations: () => [...byId.values()],
        getConversation: (id) => {
          const found = byId.get(id)
          if (!found) throw new HelmxError('not_found', `not found ${id}`, 404)
          return found
        },
        getConversationOwnership: (id) => {
          const found = byId.get(id)
          if (!found) throw new HelmxError('not_found', `not found ${id}`, 404)
          return found.ownedBy
        },
        humanChannel: {
          submitInput: async () => ({ submissionId: '1' }),
          waitForInput: async () => ({
            conversationId: 10,
            submissionId: '1',
            text: '',
            entry: { id: '1', kind: 'pi.assistant' },
          }),
          withdrawQueuedInput: async () => ({ status: 'withdrawn' }),
          continueConversation: async () => ({ submissionId: '1' }),
          abortConversation: async () => {},
          resetConversation: async () => byId.get(10)!,
          compactConversation: async () => ({ taskId: 1, conversation: byId.get(10)! }),
          createConversation: async () => byId.get(10)!,
          forkConversation: async () => byId.get(10)!,
          updateConversation: async () => byId.get(10)!,
          listAsks: (conversationId) => asks.filter((a) => a.conversationId === conversationId),
          getAsk: (askId) => asks.find((a) => a.id === askId),
          answerAsk: async () => {},
        },
      },
    })
    t.after(() => host.dispose(), { timeout: 60_000 })

    let channel!: HumanChannelHandle
    await host.register({
      id: 'ext:cycle',
      definePlugin(ctx) {
        channel = ctx.humanChannel({ label: 'Cycle' })
      },
    })

    const visible = channel.listAsks(10, 'pending', { includeDescendants: true })
    assert.deepEqual(
      visible.map((a) => a.id),
      ['ask-10', 'ask-21'],
    )
    await assertRejectsCode(() => channel.answerAsk(10, 'ask-30', { ok: 'true' }), 'ask_conversation_mismatch', 403)
  },
)
