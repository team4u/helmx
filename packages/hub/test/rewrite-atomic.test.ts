/**
 * 原地覆盖重写（replaceFromEntryId）原子性、并发竞态、hook 拦截、目标约束、分页投影与 FTS 回归测试。
 */
import type { TranscriptContext } from '@earendil-works/pi-ai'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError } from '@helmx/protocol'
import assert from 'node:assert/strict'
import { afterAll, beforeAll, test } from 'vitest'
import { isHelmxErr, messageTextsOf, openHubTestEnv, runTurn, sdkContext, sdkEntrySummaries, type HubTestEnv } from './helpers/hub-test-env.js'

let env: HubTestEnv
beforeAll(async () => { env = await openHubTestEnv({ builtinFactories: [], prefix: 'helmx-rewind-atomic-', swallowCloseError: true }) })
afterAll(async () => { await env?.close() })

const contextTextsOf = async (cid: number) =>
  messageTextsOf((await sdkContext(env.kernel, cid)).messages)
const findInputId = async (cid: number, text: string) =>
  (await sdkEntrySummaries(env.kernel, cid)).find((e) => e.kind === 'helmx.input' && e.text === text)!.id

test('原子事务：rewind 与新输入同批提交、SDK 原始历史保留、详情与 provider 上下文排除旧问答', async () => {
  const contexts: TranscriptContext[] = []
  env.faux.setResponses([
    fauxAssistantMessage('one round answer'),
    fauxAssistantMessage('second round old answer'),
    (async (ctx: TranscriptContext) => { contexts.push(ctx); return fauxAssistantMessage('heavy after new answer') }) as never,
  ])
  const conv = await env.kernel.conversations.createConversation({ title: 'atomic heavy' })
  await runTurn(env, conv.id, 'one round issue')
  await runTurn(env, conv.id, 'second round old issue')

  const secondId = await findInputId(conv.id, 'second round old issue')
  const admission = await env.kernel.conversations.submitInput(conv.id, 'change write after new issue', { replaceFromEntryId: secondId })
  assert.equal(admission.status, 'accepted')
  const submissionId = admission.submissionId
  assert.ok(Number.isInteger(Number(submissionId)))
  await env.kernel.conversations.waitForIdle(conv.id)

  const after = await sdkEntrySummaries(env.kernel, conv.id)
  const rewindData = after.find((e) => e.kind === 'helmx.rewind')!.data as { fromEntryId: number; throughEntryId: number; omittedInputIds: string[] }
  const newInput = after.find((e) => e.kind === 'helmx.input' && e.text === 'change write after new issue')!
  assert.ok(rewindData.fromEntryId === secondId && rewindData.throughEntryId >= secondId && Number(newInput.id) > rewindData.throughEntryId && rewindData.omittedInputIds.some((id) => id.length > 0))
  assert.ok(after.some((e) => e.kind === 'helmx.input' && e.text === 'second round old issue') && after.some((e) => e.kind === 'pi.assistant' && e.text === 'second round old answer'))

  const detailBlob = JSON.stringify((await env.kernel.conversations.getConversationDetail(conv.id, { limit: 200 })).entries)
  assert.ok(!detailBlob.includes('second round old issue') && !detailBlob.includes('second round old answer'))
  assert.ok(detailBlob.includes('one round issue') && detailBlob.includes('change write after new issue') && detailBlob.includes('heavy after new answer'))

  assert.equal(contexts.length, 1)
  const providerTexts = messageTextsOf(contexts[0]!.messages as never)
  assert.ok(!providerTexts.some((t) => t.includes('second round old issue') || t.includes('second round old answer')))
  assert.ok(providerTexts.some((t) => t.includes('change write after new issue')) && providerTexts.some((t) => t.includes('one round issue')))
})

test('首轮覆盖与错误边界：全量截断保留 system；404/400/重复覆盖 409/越过 reset 409；并发双改至多一次成功', async () => {
  env.faux.setResponses([fauxAssistantMessage('old one round answer'), fauxAssistantMessage('all new one round answer')])
  const conv = await env.kernel.conversations.createConversation({ title: 'override one round' })
  await runTurn(env, conv.id, 'old one round issue')

  await assert.rejects(env.kernel.conversations.submitInput(conv.id, 'heavy', { replaceFromEntryId: 999999 }), isHelmxErr('not_found', 404))
  await assert.rejects(env.kernel.conversations.submitInput(conv.id, 'heavy', { replaceFromEntryId: -1 }), isHelmxErr('validation_error', 400))

  const firstId = await findInputId(conv.id, 'old one round issue')
  await env.kernel.conversations.submitInput(conv.id, 'all new one round issue', { replaceFromEntryId: firstId })
  await env.kernel.conversations.waitForIdle(conv.id)

  const ctx = await sdkContext(env.kernel, conv.id)
  const texts = messageTextsOf(ctx.messages)
  assert.ok((ctx.messages[0] as { role: string }).role === 'system' && !texts.some((t) => t.includes('old one round')) && texts.some((t) => t.includes('all new one round issue')) && texts.some((t) => t.includes('all new one round answer')))

  await assert.rejects(env.kernel.conversations.submitInput(conv.id, 'again', { replaceFromEntryId: firstId }), isHelmxErr('entry_already_rewound', 409))

  const activeId = await findInputId(conv.id, 'all new one round issue')
  env.faux.setResponses([fauxAssistantMessage('reset after answer')])
  await env.kernel.conversations.resetConversation(conv.id, { handoff: 'reset handover' })
  await env.kernel.conversations.waitForIdle(conv.id)
  await assert.rejects(env.kernel.conversations.submitInput(conv.id, 'out of bounds', { replaceFromEntryId: activeId }), isHelmxErr('entry_before_context_head', 409))

  // 并发双改同一条目
  env.faux.setResponses([fauxAssistantMessage('old'), fauxAssistantMessage('new A'), fauxAssistantMessage('new B')])
  const raceConv = await env.kernel.conversations.createConversation({ title: 'concurrency heavy' })
  await runTurn(env, raceConv.id, 'concurrency old issue')
  const targetId = await findInputId(raceConv.id, 'concurrency old issue')
  const settled = await Promise.allSettled([
    env.kernel.conversations.submitInput(raceConv.id, 'new A', { replaceFromEntryId: targetId }),
    env.kernel.conversations.submitInput(raceConv.id, 'new B', { replaceFromEntryId: targetId }),
  ])
  const rejected = settled.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
  assert.ok(settled.some((r) => r.status === 'fulfilled') && rejected.length >= 1)
  for (const r of rejected) assert.ok(r.reason instanceof HelmxError && (r.reason.status === 409 || r.reason.status === 404))
  await env.kernel.conversations.waitForIdle(raceConv.id).catch(() => {})
  const rewinds = (await sdkEntrySummaries(env.kernel, raceConv.id)).filter((e) => e.kind === 'helmx.rewind')
  assert.ok(rewinds.length <= 2 && rewinds.every((m) => { const d = m.data as { fromEntryId: number; throughEntryId: number }; return Number.isSafeInteger(d.throughEntryId) && d.throughEntryId >= d.fromEntryId }))
})

test('迟到编辑 hook 竞态拒绝 409、hook handled 零 rewind 副作用与非 human/非 input 目标拒绝', async () => {
  // 1. 迟到 stale 编辑竞态
  let releaseHook!: () => void, enteredHook!: () => void, releaseModel!: () => void, startedModel!: () => void
  const hookGate = new Promise<void>((r) => { releaseHook = r })
  const hookEntered = new Promise<void>((r) => { enteredHook = r })
  const modelGate = new Promise<void>((r) => { releaseModel = r })
  const modelStarted = new Promise<void>((r) => { startedModel = r })
  await env.kernel.plugins.register({
    id: 'test:delayed-edit',
    definePlugin(ctx) { ctx.hook.onInput(async (p) => { if (p.input.text === 'stale edit') { enteredHook(); await hookGate } }) },
  }, { enabled: true })
  try {
    env.faux.setResponses([fauxAssistantMessage('old'), async () => { startedModel(); await modelGate; return fauxAssistantMessage('succeeded edit answer') }])
    const conv = await env.kernel.conversations.createConversation({ title: 'latency race' })
    await runTurn(env, conv.id, 'old issue')
    const targetId = await findInputId(conv.id, 'old issue')
    const stale = env.kernel.conversations.submitInput(conv.id, 'stale edit', { replaceFromEntryId: targetId }).then(() => undefined, (e: unknown) => e)
    await hookEntered
    const accepted = await env.kernel.conversations.submitInput(conv.id, 'succeeded edit', { replaceFromEntryId: targetId })
    assert.equal(accepted.status, 'accepted')
    await modelStarted
    releaseHook()
    const err = await stale
    assert.ok(err instanceof HelmxError && err.status === 409 && env.kernel.conversations.getConversation(conv.id).status === 'working')
    releaseModel()
    await env.kernel.conversations.waitForIdle(conv.id)
    assert.equal((await env.kernel.conversations.waitForInput(conv.id, accepted.submissionId)).text, 'succeeded edit answer')
  } finally { releaseHook(); releaseModel(); await env.kernel.plugins.disable('test:delayed-edit') }

  // 2. input hook handled 无 rewind 副作用
  let armed = true
  await env.kernel.plugins.register({
    id: 'test:input-block',
    definePlugin(ctx) { ctx.hook.onInput((p: { input: { text: string } }) => (armed && p.input.text === 'blocked edit' ? { action: 'handled', result: 'ok' } : undefined)) },
  })
  try {
    const conv = await env.kernel.conversations.createConversation({ title: 'hook block' })
    await runTurn(env, conv.id, 'before issue', [fauxAssistantMessage('before answer')])
    const targetId = await findInputId(conv.id, 'before issue')
    assert.deepEqual(await env.kernel.conversations.submitInput(conv.id, 'blocked edit', { replaceFromEntryId: targetId }), { status: 'handled' })
    assert.equal((await sdkEntrySummaries(env.kernel, conv.id)).some((e) => e.kind === 'helmx.rewind'), false)

    armed = false
    env.faux.setResponses([fauxAssistantMessage('after answer')])
    await env.kernel.conversations.submitInput(conv.id, 'after edit', { replaceFromEntryId: targetId })
    await env.kernel.conversations.waitForIdle(conv.id)
    const texts = await contextTextsOf(conv.id)
    assert.ok(texts.some((t) => t.includes('after edit')) && !texts.some((t) => t.includes('before answer')))
  } finally { await env.kernel.plugins.disable('test:input-block') }

  // 3. 非 human / 非 helmx.input 目标拒绝
  env.faux.setResponses([fauxAssistantMessage('a1'), fauxAssistantMessage('a2'), fauxAssistantMessage('a3')])
  const guardConv = await env.kernel.conversations.createConversation({ title: 'target guard' })
  await env.kernel.conversations.submitInput(guardConv.id, 'agent issue', { origin: 'agent' }); await env.kernel.conversations.waitForIdle(guardConv.id)
  await env.kernel.conversations.submitInput(guardConv.id, 'trigger issue', { origin: 'trigger' }); await env.kernel.conversations.waitForIdle(guardConv.id)
  await runTurn(env, guardConv.id, 'human issue')
  const entries = await sdkEntrySummaries(env.kernel, guardConv.id)
  await assert.rejects(env.kernel.conversations.submitInput(guardConv.id, 'x', { replaceFromEntryId: entries.find((e) => e.kind === 'pi.assistant')!.id }), isHelmxErr('entry_not_editable', 400))
  await assert.rejects(env.kernel.conversations.submitInput(guardConv.id, 'x', { replaceFromEntryId: entries.find((e) => e.text === 'agent issue')!.id }), isHelmxErr('entry_not_editable', 409))
  await assert.rejects(env.kernel.conversations.submitInput(guardConv.id, 'x', { replaceFromEntryId: entries.find((e) => e.text === 'trigger issue')!.id }), isHelmxErr('entry_not_editable', 409))
})

test('小分页投影、FTS 索引重建与新回合失败缓存失效', async () => {
  env.faux.setResponses([fauxAssistantMessage('ftsa one'), fauxAssistantMessage('ftsb old'), fauxAssistantMessage('ftsc new'), fauxAssistantMessage('ftsd cont')])
  const conv = await env.kernel.conversations.createConversation({ title: 'page and FTS' })
  await runTurn(env, conv.id, 'ftsq1 one')
  await runTurn(env, conv.id, 'ftsq2 old')
  const secondId = await findInputId(conv.id, 'ftsq2 old')
  const latest = await env.kernel.conversations.getConversationDetail(conv.id, { view: 'outline', turns: 1 })
  assert.equal(latest.outline![0]!.entryId, secondId)
  await env.kernel.conversations.submitInput(conv.id, 'ftsq3 new', { replaceFromEntryId: secondId })
  await env.kernel.conversations.waitForIdle(conv.id)
  await runTurn(env, conv.id, 'ftsq4 cont')
  const updated = await env.kernel.conversations.getConversationDetail(conv.id, { view: 'outline' })
  assert.deepEqual(updated.outline?.map(row => row.question), ['ftsq1 one', 'ftsq3 new', 'ftsq4 cont'])
  for (const view of ['outline', 'dialogue', 'process'] as const) {
    await assert.rejects(env.kernel.conversations.getConversationDetail(conv.id, view === 'process'
      ? { view, fromEntryId: secondId, throughEntryId: secondId } : { view, aroundEntryId: secondId }), isHelmxErr('not_found', 404))
  }

  const seenBlobs: string[] = []
  let pages = 0
  for (let cursor: string | undefined = undefined; ;) {
    const page = await env.kernel.conversations.getConversationDetail(conv.id, { limit: 2, ...(cursor ? { cursor } : {}) })
    pages += 1
    seenBlobs.push(JSON.stringify(page.entries))
    if (!page.nextCursor) break
    cursor = page.nextCursor
    assert.ok(pages < 50)
  }
  const allPaged = seenBlobs.join('\n')
  assert.ok(pages >= 2 && !allPaged.includes('ftsq2 old') && !allPaged.includes('ftsb old') && allPaged.includes('ftsq1') && allPaged.includes('ftsq3') && allPaged.includes('ftsq4'))

  const hitCount = async (q: string) => (await env.kernel.conversations.search(q)).hits.filter((h) => h.conversationId === conv.id).length
  assert.ok((await hitCount('ftsq3')) > 0 && (await hitCount('ftsq2')) === 0 && (await hitCount('ftsb')) === 0)
  await env.kernel.conversations.rebuildFts()
  assert.ok((await hitCount('ftsb')) === 0 && (await hitCount('ftsq3')) > 0 && (await hitCount('ftsc')) > 0)

  // 新回答失败不返回旧缓存答案
  env.faux.setResponses([fauxAssistantMessage('before one'), fauxAssistantMessage('overridden old answer')])
  const failConv = await env.kernel.conversations.createConversation({ title: 'failed cache' })
  await runTurn(env, failConv.id, 'before q')
  await runTurn(env, failConv.id, 'override q')
  assert.equal(await env.kernel.conversations.getLastAssistantText(failConv.id), 'overridden old answer')
  const failId = await findInputId(failConv.id, 'override q')
  env.faux.setResponses([(async () => { throw new Error('faux fail') }) as never])
  await env.kernel.conversations.submitInput(failConv.id, 'failed edit', { replaceFromEntryId: failId })
  await env.kernel.conversations.waitForIdle(failConv.id).catch(() => {})
  assert.notEqual(await env.kernel.conversations.getLastAssistantText(failConv.id), 'overridden old answer')
})
