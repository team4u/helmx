import assert from 'node:assert/strict'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { test } from 'vitest'
import { createBarrier, fauxToolMsg } from './helpers.js'
import { collectSettled, holdNextTurn, pauseInput, pauseLookup } from './helpers/conv-fixture.js'
import { rejectsCode, throwsCode } from './helpers/errors.js'
import { captureHostApi, makeTestPlugin } from './helpers/plugin-fixture.js'
import { openTestRuntimeCtx, submitAndWait, waitForPendingAsk } from './helpers/runtime-fixture.js'

const managed = 'conversation_managed_by_plugin'
const report = { requestId: 'original', meta: { renderer: 'test:owner', pluginId: 'test:owner' } }
const exclusive = { exclusive: true }

test('exclusive reports retain input hooks, real AskDoc answers, one-turn model restoration and guarded cleanup', async t => {
  const { runtime, faux } = await openTestRuntimeCtx(t)
  const { conversations, plugins } = runtime
  const owner = await captureHostApi(plugins, 'test:owner')
  const other = await captureHostApi(plugins, 'test:other')
  const { id } = await owner.createConversation({ title: 'one shot', ownedBy: 'helmx', tags: ['temporary'] })
  const seen: string[] = []
  await plugins.register(makeTestPlugin('test:input-filter', ctx => {
    ctx.tool({
      name: 'request_approval', description: 'Ask for approval', inputSchema: { type: 'object' },
      async execute() {
        const answer = await ctx.host.createAsk({ conversationId: id, title: 'Proceed?', kind: 'approval',
          expectedStateSeq: ctx.host.getConversation(id).stateChangeSeq,
          inputSchema: { type: 'object', properties: { proceed: { type: 'boolean' } } } })
        return { content: [{ type: 'text', text: answer.status }] }
      },
    })
    ctx.hook.onInput(({ input }) => {
      seen.push(input.id)
      if (input.id !== report.requestId) return { action: 'block', reason: 'unexpected input ID' }
    })
  }))
  runtime.refreshPluginTools()
  const settled = await collectSettled(runtime)
  const release = owner.manageConversation(id, exclusive)
  const releaseOther = other.manageConversation(id)
  throwsCode(() => other.manageConversation(id, exclusive), managed, 409)
  await rejectsCode(other.deliverAgentReport(id, 'same ID', report), managed, 409)
  await rejectsCode(conversations.deliverAgentReport(id, 'unstamped', report), managed, 409)
  await rejectsCode(owner.submitInputGuarded(id, 'same ID', report), managed, 409)
  assert.deepEqual(seen, [])
  await rejectsCode(owner.deliverAgentReport(id, 'wrong ID', { ...report, requestId: 'wrong' }), 'input_blocked')
  faux.setResponses([fauxToolMsg('request_approval', {}), fauxAssistantMessage('answered')])
  await owner.deliverAgentReport(id, 'original question', { ...report, model: 'faux/faux-1', quiet: true })
  const ask = await waitForPendingAsk(runtime, id)
  assert.equal(owner.getConversation(id).runtimeModelOverride, true)
  const before = owner.getConversation(id)
  for (const change of [
    () => owner.updateConversation(id, { profileId: 'other' }),
    () => other.updateConversationGuarded(id, { tags: [] }),
    () => conversations.updateConversation(id, { title: 'changed', cwd: '/' }),
    () => owner.setConversationRuntimeModel(id, null),
    () => conversations.setConversationRuntimeModelGuarded(id, null),
    () => conversations.resetConversation(id),
    () => owner.resetConversationGuarded(id, { handoff: 'replacement' }),
    () => conversations.compactConversation(id),
    () => other.compactConversationGuarded(id, { instructions: 'manual' }),
    () => conversations.submitInput(id, 'overwrite', { replaceFromEntryId: 1 }),
    () => conversations.submitInput(id, 'steer', { whenBusy: 'steer' }),
    () => conversations.submitInput(id, 'later', { origin: 'agent', whenBusy: 'followUp' }),
    () => runtime.triggers.dispatchTrigger({ id: 'evt', source: 'test', text: 'event', targetConversationId: id, createdAt: Date.now() }),
    () => conversations.continueConversation(id),
    () => conversations.continueConversationGuarded(id),
    () => owner.deleteConversationGuarded(id, {}, { allowActive: true }),
  ]) await rejectsCode(change, managed, 409)
  throwsCode(() => other.markConversationOwnership(id, 'human'), managed, 409)
  const submission = await owner.getConversationSubmission(id, report.requestId)
  assert.ok(submission)
  await rejectsCode(conversations.withdrawQueuedInput(id, { submissionId: submission.id }), managed, 409)
  await rejectsCode(conversations.promoteQueuedInputGuarded(id, { submissionId: submission.id }), managed, 409)
  assert.deepEqual(owner.getConversation(id), before)
  assert.deepEqual(seen, ['wrong', 'original'])
  assert.equal((await runtime.asks.answerAsk(ask.id, { answers: { proceed: true }, expectedStateSeq: ask.expectedStateSeq })).status, 'answered')
  await conversations.waitForIdle(id)
  assert.partialDeepStrictEqual(settled, [{ outcome: 'completed', assistantText: 'answered', inputs: [{ id: 'original', origin: 'agent' }] }])
  assert.equal(owner.getConversation(id).runtimeModelOverride, undefined)
  releaseOther()
  await rejectsCode(owner.deleteConversationGuarded(id), managed, 409)
  release()
  await owner.deleteConversationGuarded(id)
})

test('ordinary holds only protect deletion, exclusive holds release independently and abort stays available', async t => {
  const { runtime, faux } = await openTestRuntimeCtx(t)
  const host = await captureHostApi(runtime.plugins, 'test:owner')
  const { id } = await host.createConversation({ ownedBy: 'helmx' })
  throwsCode(() => host.manageConversation(id, { exclusive: 'true' as never }), 'validation_error', 400)
  const ordinary = host.manageConversation(id)
  await host.updateConversation(id, { tags: ['allowed'] })
  faux.setResponses([fauxAssistantMessage('ok')])
  await submitAndWait(runtime.conversations, id, 'ordinary')
  const release = host.manageConversation(id, exclusive)
  host.manageConversation(id, exclusive)
  release()
  release()
  ordinary()
  await rejectsCode(runtime.conversations.resetConversation(id), managed, 409)
  const turn = holdNextTurn(runtime, t)
  await host.deliverAgentReport(id, 'start', report)
  await turn.started
  await host.abortConversationGuarded(id, {})
  await runtime.conversations.waitForIdle(id)
  assert.equal(host.isConversationBusy(id), false)
  await runtime.plugins.disable('test:owner')
  await runtime.conversations.resetConversation(id, { handoff: 'released' })
  await runtime.conversations.deleteConversationGuarded(id)
})

test('a lock acquired during input hooks or SDK lookup wins before mutation', async t => {
  const { runtime, faux } = await openTestRuntimeCtx(t)
  const { conversations, plugins } = runtime
  const host = await captureHostApi(plugins, 'test:owner')
  const other = await captureHostApi(plugins, 'test:other')
  const { id } = await host.createConversation({ title: 'before', ownedBy: 'helmx' })
  faux.setResponses([fauxAssistantMessage('original answer')])
  await submitAndWait(conversations, id, 'seed')
  const before = await host.getConversationDetail(id)
  const entry = before.entries.find(e => e.kind === 'helmx.input')!
  const mutation = createBarrier(t)
  const held = conversations.withMutationGate(id, () => mutation.wait())
  await mutation.entered
  const tags = conversations.updateConversation(id, { tags: ['changed'] })
  const releaseTags = host.manageConversation(id, exclusive)
  mutation.release()
  try { await rejectsCode(tags, managed, 409) }
  finally { releaseTags(); await held }

  for (const change of [
    () => conversations.updateConversation(id, { title: 'changed' }),
    () => conversations.resetConversation(id, { handoff: 'must not land' }),
    () => host.compactConversationGuarded(id),
    () => conversations.submitInput(id, 'edit', { replaceFromEntryId: entry.id }),
    () => conversations.continueConversation(id),
  ]) {
    const gate = pauseLookup(t, runtime, 'conversation', id)
    const pending = change()
    await gate.entered
    const release = host.manageConversation(id, exclusive)
    gate.release()
    await rejectsCode(pending, managed, 409)
    release()
  }
  const hook = await pauseInput(t, runtime, 'test:delay', () => true)
  const pending = other.deliverAgentReport(id, 'late', report)
  await hook.entered
  const release = host.manageConversation(id, exclusive)
  hook.release()
  await rejectsCode(pending, managed, 409)
  assert.equal(await host.getConversationSubmission(id, report.requestId), undefined)
  const after = await host.getConversationDetail(id)
  assert.deepEqual([after.stateChangeSeq, after.title, after.tags, after.entries], [before.stateChangeSeq, before.title, before.tags, before.entries])
  release()
})

test('child registration checks the final parent under the gate and rejected children stay absent across restart', async t => {
  const { runtime, faux, dir } = await openTestRuntimeCtx(t)
  const host = await captureHostApi(runtime.plugins, 'test:owner')
  const { id } = await host.createConversation({ parentConversationId: 1, ownedBy: 'helmx' })
  faux.setResponses([fauxAssistantMessage('fork anchor')])
  await submitAndWait(runtime.conversations, 1, 'source')
  const options = { parentConversationId: id, ownedBy: 'human' } as const
  const create = host.createConversation(options)
  const fork = host.forkConversation(1, options)
  host.manageConversation(id, exclusive)
  await Promise.all([rejectsCode(create, managed, 409), rejectsCode(fork, managed, 409)])
  await rejectsCode(host.createConversation(options), managed, 409)
  await rejectsCode(host.spawnAgent({ parentConversationId: id, prompt: 'attach', agentType: 'assistant' }), managed, 409)
  await rejectsCode(host.spawnAgent({ parentConversationId: 1, resume: String(id), prompt: 'resume' }), managed, 409)
  const turn = holdNextTurn(runtime, t)
  await host.deliverAgentReport(id, 'resume after restart', report)
  await turn.started
  await runtime.close()
  const { runtime: restarted } = await openTestRuntimeCtx(t, { dir, autoResume: false })
  const restored = await captureHostApi(restarted.plugins, 'test:owner')
  const release = restored.manageConversation(id, exclusive)
  restarted.__faux.setResponses([fauxAssistantMessage('recovered')])
  await restarted.start()
  await restarted.conversations.waitForIdle(id)
  const submission = await restored.getConversationSubmission(id, report.requestId)
  assert.ok(submission)
  assert.equal((await restored.waitForInput(id, submission.id)).text, 'recovered')
  assert.deepEqual(restored.listConversations().map(c => c.id), [id, 1])
  await rejectsCode(restored.updateConversation(id, { tags: [] }), managed, 409)
  release()
  await restored.deleteConversationGuarded(id)
})
