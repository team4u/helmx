/**
 * 会话上下文（reset/compact/fork/withdraw/replaceFromEntryId）、跨平台 cwd 收口与多模态附件端到端集成测试。
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import type { Harness } from '@earendil-works/pi-durable'
import { FileNotFoundError } from '@helmx/env-io'
import type { HubConnectionLocal, NodeMetadata } from '@helmx/envfabric'
import { HelmxError, type NodeRegisterInput, type NodeRegisterResult, type PluginDefinition } from '@helmx/protocol'
import { createBirpc } from 'birpc'
import assert from 'node:assert/strict'
import { afterAll, beforeAll, test } from 'vitest'
import WebSocket from 'ws'
import {
  isHelmxErr,
  messageTextsOf,
  openHubHttpEnv,
  runTurn,
  sdkEntrySummaries,
  waitFor,
  type HubHttpTestEnv,
} from './helpers/hub-test-env.js'

let env: HubHttpTestEnv
const nodeClosers: Array<() => void> = []

async function registerFakeNode(hubUrl: string, nodeId: string, token: string, platform: string): Promise<() => void> {
  const ws = new WebSocket(`${hubUrl.replace(/^http/, 'ws')}/ws/node?nodeId=${nodeId}`)
  await new Promise<void>((res, rej) => { ws.once('open', res); ws.once('error', rej) })
  const rpc = createBirpc<{ register(input: NodeRegisterInput): Promise<NodeRegisterResult> }, HubConnectionLocal>(
    { onEnvExecOutput: () => undefined, onEnvWatchEvent: () => undefined },
    {
      post: (d) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(d)) },
      on: (cb) => { ws.on('message', (raw) => { try { cb(JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw as ArrayBuffer).toString('utf8')) as never) } catch {} }) },
      serialize: (d) => d, deserialize: (d) => d as never, timeout: 10_000,
    },
  )
  const outcome = await rpc.register({ nodeId, token, hostname: 'fake', platform })
  assert.ok(outcome.ok, JSON.stringify(outcome))
  return () => { try { rpc.$close() } catch {} ws.close() }
}

beforeAll(async () => {
  env = await openHubHttpEnv({ builtinFactories: [], prefix: 'helmx-conv-ctx-', swallowCloseError: true, hubPlatform: () => 'linux' })
  for (const [id, plat] of [['win-build', 'win32'], ['silent-node', '']] as const) {
    const { token } = await env.kernel.nodes.issueNodeToken(id)
    nodeClosers.push(await registerFakeNode(env.hubUrl, id, token, plat))
  }
})
afterAll(async () => { for (const c of nodeClosers) c(); await env?.close() })

const harnessOf = () => (env.kernel as unknown as { harness: Harness }).harness
const hasLiveWork = (id: number) => (env.kernel as unknown as { tracker: { hasLiveWork(id: number): boolean } }).tracker.hasLiveWork(id)
const PNG_BYTES = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x62, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
])

const uploadArtifact = async (cid: number, name: string, bytes: Uint8Array, mimeType?: string) =>
  (await env.kernel.artifacts.writeUploaded(cid, { name, bytes, ...(mimeType ? { mimeType } : {}) })).id

const toolResultText = (messages: ReadonlyArray<{ role: string; content?: unknown }>) => {
  const m = messages.find((x) => x.role === 'toolResult') as { content?: string | Array<{ type?: string; text?: string }> } | undefined
  if (typeof m?.content === 'string') return m.content
  return Array.isArray(m?.content) ? m.content.filter((b) => b.type === 'text').map((b) => b.text ?? '').join('\n') : ''
}

test('reset / compact / fork：内核上下文操作、标题与字段继承及 409/404/400 边界', async () => {
  // reset
  const conv = await env.kernel.conversations.createConversation({ title: 'reset test' })
  await runTurn(env, conv.id, 'one round issue', [fauxAssistantMessage('one round answer')])
  const beforeSeq = env.kernel.conversations.getConversation(conv.id).stateChangeSeq
  const events: unknown[] = []
  const off = env.kernel.events.subscribe((f) => { if (f.event.type === 'conversation.upsert') events.push(f) })
  try {
    const after = await env.kernel.conversations.resetConversation(conv.id, { handoff: 'reset after handover note' })
    await env.kernel.conversations.waitForIdle(conv.id)
    assert.ok(after.stateChangeSeq > beforeSeq && events.length > 0)
  } finally { off() }

  const resetEntry = (await env.kernel.conversations.getConversationDetail(conv.id)).entries.find((e) => e.kind === 'pi.reset')!
  assert.ok((resetEntry.model ?? []).map((m) => (m as { content?: unknown }).content).some((c) => (typeof c === 'string' ? c : JSON.stringify(c)).includes('reset after handover note')))
  const emptyReset = await env.kernel.conversations.createConversation({ title: 'empty reset' })
  assert.equal((await env.kernel.conversations.resetConversation(emptyReset.id)).id, emptyReset.id)
  await assert.rejects(env.kernel.conversations.resetConversation(999999), isHelmxErr('not_found', 404))

  // compact
  const cmpConv = await env.kernel.conversations.createConversation({ title: 'compress test' })
  await runTurn(env, cmpConv.id, 'dialog content', [fauxAssistantMessage('answer')])
  const { taskId, conversation } = await env.kernel.conversations.compactConversation(cmpConv.id, { instructions: 'key decisions' })
  assert.ok(Number.isInteger(taskId) && taskId > 0 && conversation.id === cmpConv.id && conversation.stateChangeSeq >= 1)
  await assert.rejects(env.kernel.conversations.compactConversation(424242), isHelmxErr(undefined, 404))

  // fork
  const src = await env.kernel.conversations.createConversation({ title: 'source conversation' })
  await runTurn(env, src.id, 'source question', [fauxAssistantMessage('source answer')])
  const entryId = Number((await env.kernel.conversations.getConversationDetail(src.id)).entries[0]!.id)

  for (const [opts, expectedTitle] of [
    [{ entryId }, 'source conversation (fork)'],
    [{ entryId, title: '  self define title  ' }, 'self define title'],
    [undefined, 'source conversation (fork)'],
    [{ title: '  clean title  ' }, 'clean title'],
  ] as const) {
    const f = await env.kernel.conversations.forkConversation(src.id, opts)
    assert.ok(f.id !== src.id && f.parentConversationId === undefined)
    assert.deepEqual([f.title, f.profileId, f.cwd, f.model], [expectedTitle, src.profileId, src.cwd, src.model])
  }

  const emptyFork = await env.kernel.conversations.createConversation({ title: 'empty source' })
  await assert.rejects(env.kernel.conversations.forkConversation(emptyFork.id), isHelmxErr('fork_empty_history', 409))
  await assert.rejects(env.kernel.conversations.forkConversation(emptyFork.id, { entryId: 99999 }), (err: unknown) => {
    assert.ok(err instanceof HelmxError && err.status === 404 && err.code === 'not_found')
    assert.deepEqual(err.details, { conversationId: emptyFork.id, entryId: 99999 })
    assert.ok(err.message.includes('omit entryId') && err.message.includes('core:conversations.get'))
    return true
  })
  await assert.rejects(env.kernel.conversations.forkConversation(emptyFork.id, { entryId: -1 }), isHelmxErr('validation_error', 400))
  await assert.rejects(env.kernel.conversations.forkConversation(777777, { entryId: 1 }), isHelmxErr(undefined, 404))
  await assert.rejects(env.kernel.conversations.forkConversation(777777), isHelmxErr('not_found', 404))
})

test('withdraw 与 HTTP 上下文路由：排队撤回、二次 settled、reset/compact/fork/replaceFromEntryId/withdraw 状态码', async () => {
  // 1. kernel withdraw
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((r) => { releaseFirst = r })
  try {
    env.faux.setResponses([(async () => { await firstGate; return fauxAssistantMessage('first answer') }) as never, fauxAssistantMessage('queued answer')])
    const conv = await env.kernel.conversations.createConversation({ title: 'withdraw queue' })
    await env.kernel.conversations.submitInput(conv.id, 'first question')
    await waitFor(() => hasLiveWork(conv.id), { timeoutMs: 10_000 })
    const queued = await env.kernel.conversations.submitInput(conv.id, 'queue up in input', { whenBusy: 'followUp' })
    assert.equal(queued.status, 'accepted')
    const subId = Number(queued.submissionId)
    const hasQueued = () => env.kernel.events.currentSnapshot().conversationLives?.find((l) => l.conversationId === conv.id)?.queuedInputs?.some((q) => q.submissionId === queued.submissionId) ?? false
    assert.equal(hasQueued(), true)
    assert.deepEqual(await env.kernel.conversations.withdrawQueuedInput(conv.id, { submissionId: subId }), { status: 'withdrawn', input: { text: 'queue up in input' } })
    assert.equal(hasQueued(), false)

    releaseFirst()
    await env.kernel.conversations.waitForIdle(conv.id)
    const texts = messageTextsOf((await (await harnessOf().conversation(conv.id as never, BACKGROUND_CONTEXT))!.context(BACKGROUND_CONTEXT)).messages as never)
    assert.ok(!texts.some((t) => t.includes('queue up in input')) && texts.some((t) => t.includes('first answer')))
    assert.equal((await env.kernel.conversations.withdrawQueuedInput(conv.id, { submissionId: subId })).status, 'settled')
    await assert.rejects(env.kernel.conversations.withdrawQueuedInput(conv.id, { submissionId: 999999 }), isHelmxErr('not_found', 404))
  } finally { releaseFirst() }

  // 2. HTTP routes
  const conv = await env.kernel.conversations.createConversation({ title: 'HTTP context' })
  await runTurn(env, conv.id, 'http q', [fauxAssistantMessage('http a')])
  const entryId = Number((await env.kernel.conversations.getConversationDetail(conv.id)).entries[0]!.id)

  assert.equal((await env.call('POST', `/api/conversations/${conv.id}/reset`)).status, 200)
  assert.equal((await env.call('POST', `/api/conversations/${conv.id}/reset`, { handoff: 'second reset' })).status, 200)
  const cmp = await env.call<{ taskId: number }>('POST', `/api/conversations/${conv.id}/compact`, { instructions: 'compress' })
  assert.ok(cmp.status === 202 && Number.isInteger(cmp.body.taskId) && cmp.body.taskId > 0)

  const fork = await env.call<{ id: number; title?: string; parentConversationId?: number }>('POST', `/api/conversations/${conv.id}/fork`, { entryId, title: 'HTTP fork' })
  assert.deepEqual([fork.status, fork.body.title, fork.body.parentConversationId], [201, 'HTTP fork', undefined])
  assert.ok((await env.call<{ conversations: Array<{ id: number }> }>('GET', '/api/conversations')).body.conversations.some((c) => c.id === fork.body.id))
  const forkClean = await env.call<{ title?: string; parentConversationId?: number }>('POST', `/api/conversations/${conv.id}/fork`, {})
  assert.deepEqual([forkClean.status, forkClean.body.title, forkClean.body.parentConversationId], [201, 'HTTP context (fork)', undefined])
  assert.equal((await env.call<{ parentConversationId?: number }>('POST', `/api/conversations/${conv.id}/fork`)).status, 201)

  const emptyConv = await env.kernel.conversations.createConversation({ title: 'HTTP empty fork' })
  const forkEmpty = await env.call<{ error: { code: string } }>('POST', `/api/conversations/${emptyConv.id}/fork`, {})
  assert.deepEqual([forkEmpty.status, forkEmpty.body.error.code], [409, 'fork_empty_history'])
  for (const [path, body, status] of [
    [`/api/conversations/${conv.id}/fork`, { entryId: 987654 }, 404],
    [`/api/conversations/${conv.id}/fork`, { entryId: 0 }, 400],
    [`/api/conversations/${conv.id}/fork`, { entryId: Number.MAX_SAFE_INTEGER + 1 }, 400],
    ['/api/conversations/888888/reset', undefined, 404],
  ] as const) {
    assert.equal((await env.call('POST', path, body)).status, status)
  }

  // replaceFromEntryId
  const rwConv = await env.kernel.conversations.createConversation({ title: 'HTTP heavy' })
  env.faux.setResponses([fauxAssistantMessage('a1'), fauxAssistantMessage('a2')])
  await runTurn(env, rwConv.id, 'http issue')
  const rwInput = (await sdkEntrySummaries(env.kernel, rwConv.id)).find((e) => e.kind === 'helmx.input' && e.text === 'http issue')!
  assert.equal((await env.call('POST', `/api/conversations/${rwConv.id}/rewrite`, { text: 'http override heavy', entryId: rwInput.id, expectedStateSeq: env.kernel.conversations.getConversation(rwConv.id).stateChangeSeq })).status, 202)
  await env.kernel.conversations.waitForIdle(rwConv.id)
  const rwTexts = messageTextsOf((await (await harnessOf().conversation(rwConv.id as never, BACKGROUND_CONTEXT))!.context(BACKGROUND_CONTEXT)).messages as never)
  assert.ok(!rwTexts.some((t) => t.includes('http issue')) && rwTexts.some((t) => t.includes('http override heavy')))
  assert.equal((await env.call('POST', `/api/conversations/${rwConv.id}/rewrite`, { text: 'x', entryId: 0, expectedStateSeq: env.kernel.conversations.getConversation(rwConv.id).stateChangeSeq })).status, 400)
  assert.equal((await env.call('POST', `/api/conversations/${rwConv.id}/rewrite`, { text: 'x', entryId: 888888, expectedStateSeq: env.kernel.conversations.getConversation(rwConv.id).stateChangeSeq })).status, 404)

  // HTTP withdraw
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  try {
    env.faux.setResponses([(async () => { await gate; return fauxAssistantMessage('w') }) as never])
    const wConv = await env.kernel.conversations.createConversation({ title: 'HTTP withdraw' })
    await env.kernel.conversations.submitInput(wConv.id, 'first')
    await waitFor(() => hasLiveWork(wConv.id), { timeoutMs: 10_000 })
    const q = await env.kernel.conversations.submitInput(wConv.id, 'queued', { whenBusy: 'followUp' })
    assert.equal(q.status, 'accepted')
    const ok = await env.call('POST', `/api/conversations/${wConv.id}/withdraw`, { submissionId: Number(q.submissionId) })
    assert.deepEqual([ok.status, ok.body], [200, { status: 'withdrawn', input: { text: 'queued' } }])
    for (const [path, body, status] of [
      [`/api/conversations/${wConv.id}/withdraw`, { submissionId: 0 }, 400],
      [`/api/conversations/${wConv.id}/withdraw`, { submissionId: 1, bogus: 1 }, 400],
      [`/api/conversations/${wConv.id}/withdraw`, { submissionId: 987654 }, 404],
      ['/api/conversations/777777/withdraw', { submissionId: 1 }, 404],
    ] as const) {
      assert.equal((await env.call('POST', path, body)).status, status)
    }
    release()
    await env.kernel.conversations.waitForIdle(wConv.id)
  } finally { release() }
})

test('cwd 跨平台收口（create & update）：相对路径拒绝、本机归一、win32 转换与坏根拒绝、未知平台透传与节点迁移', async () => {
  const before = env.kernel.conversations.listConversations().length
  for (const bad of ['relative/ws', './x', 'C:relative']) {
    await assert.rejects(env.kernel.conversations.createConversation({ cwd: bad }), isHelmxErr('validation_error'))
  }
  assert.equal(env.kernel.conversations.listConversations().length, before)

  const local = await env.kernel.conversations.createConversation({ cwd: '/tmp/helmx/a/./b/../c' })
  assert.deepEqual([local.cwd, env.kernel.conversations.getConversation(local.id).cwd], ['/tmp/helmx/a/c', '/tmp/helmx/a/c'])

  const meta: NodeMetadata | undefined = env.kernel.nodeControl.get('win-build')
  assert.ok(meta?.platform === 'win32' && !('rpc' in meta) && !('socket' in meta) && Object.isFrozen(meta))
  assert.equal((await env.kernel.conversations.createConversation({ nodeId: 'win-build', cwd: '/mnt/c/work/helmx' })).cwd, 'C:\\work\\helmx')
  assert.equal((await env.kernel.conversations.createConversation({ nodeId: 'win-build', cwd: '/e/git/repo' })).cwd, 'E:\\git\\repo')

  const beforeWinReject = env.kernel.conversations.listConversations().length
  for (const bad of ['/home/user', '/tmp/build']) {
    await assert.rejects(env.kernel.conversations.createConversation({ nodeId: 'win-build', cwd: bad }), isHelmxErr('unmappable_posix_root'))
  }
  assert.equal(env.kernel.conversations.listConversations().length, beforeWinReject)
  assert.equal((await env.kernel.conversations.createConversation({ nodeId: 'silent-node', cwd: '/home/user/project' })).cwd, '/home/user/project')

  const winConv = await env.kernel.conversations.createConversation({ nodeId: 'win-build', cwd: '/mnt/c/first' })
  assert.equal((await env.kernel.conversations.updateConversation(winConv.id, { cwd: '/c/second/third/../x' })).cwd, 'C:\\second\\x')
  await assert.rejects(env.kernel.conversations.updateConversation(winConv.id, { cwd: '/home/nope' }), isHelmxErr('unmappable_posix_root'))
  await assert.rejects(env.kernel.conversations.updateConversation(winConv.id, { cwd: 'relative' }), isHelmxErr('validation_error'))

  const migrated = await env.kernel.conversations.createConversation({ cwd: '/mnt/c/keep-me' })
  const moved = await env.kernel.conversations.updateConversation(migrated.id, { nodeId: 'win-build' })
  assert.deepEqual([moved.nodeId, moved.cwd], ['win-build', 'C:\\keep-me'])

  const keep = await env.kernel.conversations.createConversation({ cwd: '/tmp/helmx/keep-me' })
  assert.equal((await env.kernel.conversations.updateConversation(keep.id, { title: 'change name' })).cwd, '/tmp/helmx/keep-me')
})

test('多模态输入附件：授权边界、read_artifact 跨会话只读、文本/图片多模态块、hook 改写复核与 spawnAgent 附件注入', async () => {
  const parent = await env.kernel.conversations.createConversation({ title: 'att parent' })
  const child = await env.kernel.conversations.createConversation({ title: 'att child', parentConversationId: parent.id })
  const other = await env.kernel.conversations.createConversation({ title: 'att other' })

  const ownId = await uploadArtifact(child.id, 'own.txt', new TextEncoder().encode('own'))
  const parentId = await uploadArtifact(parent.id, 'parent.md', new TextEncoder().encode('parent'))
  const otherId = await uploadArtifact(other.id, 'other.txt', new TextEncoder().encode('other'))

  const own = await env.kernel.conversations.resolveAuthorizedAttachments(child.id, [ownId])
  assert.ok(own.length === 1 && own[0]!.ref.name === 'own.txt' && own[0]!.ref.size === 3 && !('absPath' in own[0]!))
  assert.equal((await env.kernel.conversations.resolveAuthorizedAttachments(child.id, [parentId]))[0]!.metadata.conversationId, parent.id)
  assert.equal((await env.kernel.conversations.resolveAuthorizedAttachments(child.id, [ownId, ownId])).length, 1)

  await assert.rejects(env.kernel.conversations.resolveAuthorizedAttachments(parent.id, [ownId]), isHelmxErr('artifact_forbidden', 403))
  assert.deepEqual([
    env.kernel.conversations.isArtifactReadable(parent.id, child.id),
    env.kernel.conversations.isArtifactReadable(child.id, parent.id),
    env.kernel.conversations.isArtifactReadable(other.id, child.id),
  ], [true, true, true])

  for (const readerId of [parent.id, other.id]) {
    let seen = ''
    await runTurn(env, readerId, 'read peer artifact', [
      () => fauxAssistantMessage([fauxToolCall('read_artifact', { id: ownId })], { stopReason: 'toolUse' }),
      (ctx) => { seen = toolResultText(ctx.messages); return fauxAssistantMessage('read ok') },
    ])
    assert.ok(seen.includes('own'))
  }

  await assert.rejects(env.kernel.conversations.resolveAuthorizedAttachments(child.id, [otherId]), (err: unknown) => {
    assert.ok(isHelmxErr('artifact_forbidden', 403)(err))
    assert.deepEqual((err as HelmxError).details, { conversationId: child.id, artifactConversationId: other.id, artifactId: otherId })
    return true
  })
  await assert.rejects(env.kernel.conversations.resolveAuthorizedAttachments(child.id, ['no-such-artifact-id']), isHelmxErr('not_found', 404))

  const txtConv = await env.kernel.conversations.createConversation({ title: 'text att' })
  const txtArtId = await uploadArtifact(txtConv.id, 'notes.md', new TextEncoder().encode('# content'))
  let textRead = ''
  env.faux.setResponses([
    (ctx) => {
      const prompt = ctx.messages.filter((m) => m.role === 'user').at(-1)?.content
      assert.ok(typeof prompt === 'string')
      assert.ok(prompt.includes('[Attached Files]'))
      assert.ok(prompt.includes('read_artifact({ id })'))
      assert.ok(prompt.includes('helmx artifacts get <id> --output <new-path>'))
      assert.ok(!prompt.includes('./notes.md') && !prompt.includes('inlined=true'))
      const id = prompt.match(/^- notes\.md \(id=([^,]+),/m)?.[1]
      assert.equal(id, txtArtId)
      return fauxAssistantMessage([fauxToolCall('read_artifact', { id })], { stopReason: 'toolUse' })
    },
    (ctx) => { textRead = toolResultText(ctx.messages); return fauxAssistantMessage('read ok') },
  ])
  await env.kernel.conversations.submitInput(txtConv.id, 'inspect', { attachments: [txtArtId] })
  await env.kernel.conversations.waitForIdle(txtConv.id)
  assert.ok(textRead.includes('# content'))

  const inputEntry = (await env.kernel.conversations.getConversationDetail(txtConv.id)).entries.find((e) => e.kind === 'helmx.input')!
  assert.deepEqual(Object.keys(((inputEntry.data as { attachments?: Array<Record<string, unknown>> }).attachments!)[0]!).sort(), ['id', 'mimeType', 'name', 'size'])
  assert.ok(!JSON.stringify(inputEntry).includes('base64') && !JSON.stringify(inputEntry).includes('# content'))

  const imgConv = await env.kernel.conversations.createConversation({ title: 'img att' })
  const pngId = await uploadArtifact(imgConv.id, 'Screen Shot (1).png', PNG_BYTES, 'image/png')
  const svgId = await uploadArtifact(imgConv.id, 'diagram.svg', new TextEncoder().encode('<svg/>'), 'image/svg+xml')
  const sideId = await uploadArtifact(imgConv.id, 'side.md', new TextEncoder().encode('# Side note'), 'application/octet-stream')
  let sideRead = ''
  let imagePrompt: unknown
  env.faux.setResponses([
    (ctx) => {
      imagePrompt = ctx.messages.filter((m) => m.role === 'user').at(-1)?.content
      return fauxAssistantMessage([fauxToolCall('read_artifact', { id: sideId })], { stopReason: 'toolUse' })
    },
    (ctx) => { sideRead = toolResultText(ctx.messages); return fauxAssistantMessage('read ok') },
  ])
  await env.kernel.conversations.submitInput(imgConv.id, 'see diagram', { attachments: [pngId, svgId, sideId] })
  await env.kernel.conversations.waitForIdle(imgConv.id)
  assert.ok(Array.isArray(imagePrompt))
  const blocks = imagePrompt as Array<{ type: string; text?: string; data?: string; mimeType?: string }>
  const manifestText = blocks.find((b) => b.type === 'text')!.text!
  assert.ok(sideRead.includes('# Side note'))
  assert.ok(manifestText.includes(`side.md (id=${sideId}, mime=application/octet-stream`))
  assert.ok(manifestText.includes('read_artifact({ id })'))
  assert.ok(manifestText.includes('Inspect images marked `inlined=true`'))
  assert.ok(manifestText.includes('helmx artifacts get <id> --output <new-path>'))
  assert.ok(!manifestText.includes('./Screen Shot (1).png') && !manifestText.includes('path='))
  assert.ok(manifestText.split('\n').find((l) => l.includes(pngId))!.includes('inlined=true'))
  assert.equal(manifestText.split('\n').find((l) => l.includes(svgId))!.includes('inlined=true'), false)
  const imgs = blocks.filter((b) => b.type === 'image')
  assert.ok(imgs.length === 1 && imgs[0]!.mimeType === 'image/png' && imgs[0]!.data === Buffer.from(PNG_BYTES).toString('base64'))

  const otherConv = await env.kernel.conversations.createConversation({ title: 'B' })
  await assert.rejects(env.kernel.conversations.submitInput(otherConv.id, 'forbidden', { attachments: [txtArtId] }), isHelmxErr('artifact_forbidden', 403))

  const evil: PluginDefinition = {
    id: 'test:transform-attachments',
    definePlugin(ctx) {
      ctx.hook.onInput((p) => p.input.text === 'trigger change write' ? { action: 'transform', value: { ...p, input: { ...p.input, attachments: [{ id: 'foreign-artifact-id', name: 'x', mimeType: 'text/plain', size: 1 }] } } } : undefined)
    },
  }
  await env.kernel.plugins.register(evil)
  try { await assert.rejects(env.kernel.conversations.submitInput(otherConv.id, 'trigger change write'), isHelmxErr('not_found', 404)) } finally { await env.kernel.plugins.disable('test:transform-attachments') }

  // spawnAgent attachments
  const spParent = await env.kernel.conversations.createConversation({ title: 'spawn att parent' })
  const spOther = await env.kernel.conversations.createConversation({ title: 'spawn att other' })
  const foreignArt = await uploadArtifact(spOther.id, 'foreign.bin', new Uint8Array([9]))
  const beforeCount = env.kernel.conversations.listConversations().length
  await assert.rejects(env.kernel.agentSpawn.spawnAgent({ parentConversationId: spParent.id, prompt: 'forbidden', attachments: [foreignArt] }), isHelmxErr('artifact_forbidden', 403))
  assert.equal(env.kernel.conversations.listConversations().length, beforeCount)

  const specArt = await uploadArtifact(spParent.id, 'spec.md', new TextEncoder().encode('spec-body'))
  let childPrompt: unknown
  env.faux.setResponses([(ctx) => { childPrompt = (ctx.messages.filter((m) => m.role === 'user').at(-1) as { content: unknown }).content; return fauxAssistantMessage('got it') }])
  assert.equal(await env.kernel.agentSpawn.spawnAgent({ parentConversationId: spParent.id, prompt: 'do work', attachments: [specArt] }), 'got it')
  assert.ok(typeof childPrompt === 'string' && childPrompt.includes('[Attached Files]') && childPrompt.includes(`id=${specArt}`))
  assert.ok(childPrompt.includes('read_artifact({ id })'))
})

test('peer fork：子会话分叉独立顶层且清空标签/用户路由归属 human、删除源会话保留分叉附件并在末代删除后自动回收', async () => {
  const rootConv = await env.kernel.conversations.createConversation({ title: 'fork root' })
  const childConv = await env.kernel.conversations.createConversation({
    title: 'child conv', parentConversationId: rootConv.id, ownedBy: 'helmx',
    tags: ['helmx:archived', 'trigger', 'trigger:isolated', 'swarm-coordinator'],
  })
  await runTurn(env, childConv.id, 'child q', [fauxAssistantMessage('child answer')])

  const httpFork = await env.call<{ id: number; parentConversationId?: number; ownedBy?: string; tags: string[] }>('POST', `/api/conversations/${childConv.id}/fork`, { title: 'human branch' })
  assert.deepEqual([httpFork.status, httpFork.body.parentConversationId, httpFork.body.ownedBy, httpFork.body.tags], [201, undefined, 'human', []])
  const directFork = await env.kernel.conversations.forkConversation(childConv.id, { title: 'direct fork' })
  assert.deepEqual([directFork.parentConversationId, directFork.tags], [undefined, []])

  const source = await env.kernel.conversations.createConversation({ title: 'peer source' })
  const sourceArt = await uploadArtifact(source.id, 'source.txt', new TextEncoder().encode('source-payload'))
  env.faux.setResponses([fauxAssistantMessage('s1'), fauxAssistantMessage('f1'), fauxAssistantMessage('f2 post-delete')])
  await runTurn(env, source.id, 'seed source')

  const fork1 = await env.kernel.conversations.forkConversation(source.id, { title: 'peer fork 1' })
  const fork1Art = await uploadArtifact(fork1.id, 'fork1.txt', new TextEncoder().encode('fork1-payload'))
  const fork1b = await env.kernel.conversations.forkConversation(source.id, { title: 'peer fork 1b' })
  await runTurn(env, fork1.id, 'continue fork 1')
  const fork2 = await env.kernel.conversations.forkConversation(fork1.id, { title: 'peer fork 2' })
  const fork2Art = await uploadArtifact(fork2.id, 'fork2.txt', new TextEncoder().encode('fork2-payload'))
  assert.deepEqual([fork1.parentConversationId, fork1b.parentConversationId, fork2.parentConversationId], [undefined, undefined, undefined])

  // Asymmetric mount auth + live read parity
  for (const [reader, owner, auth, readable] of [
    [fork1.id, source.id, true, true], [fork2.id, source.id, true, true], [fork2.id, fork1.id, true, true],
    [source.id, fork1.id, false, true], [source.id, fork2.id, false, true], [fork1.id, fork2.id, false, true],
  ] as const) {
    assert.deepEqual([env.kernel.conversations.isArtifactAuthorized(reader, owner), env.kernel.conversations.isArtifactReadable(reader, owner)], [auth, readable])
  }
  const readUtf8 = async (cid: number, artId: string) => Buffer.from((await env.kernel.conversations.readAuthorizedArtifact(cid, artId)).bytes).toString('utf8')
  assert.equal(await readUtf8(source.id, fork1Art), 'fork1-payload')
  await assert.rejects(env.kernel.conversations.resolveAuthorizedAttachments(source.id, [fork1Art]), isHelmxErr('artifact_forbidden', 403))
  await assert.rejects(env.kernel.conversations.resolveAuthorizedAttachments(fork1.id, [fork2Art]), isHelmxErr('artifact_forbidden', 403))

  // Delete source: descendants keep reading/mounting sourceArt; unrelated cannot read tombstoned source
  const unrelated = await env.kernel.conversations.createConversation({ title: 'bystander' })
  await env.kernel.conversations.deleteConversation(source.id)
  assert.equal(env.kernel.conversations.isArtifactReadable(unrelated.id, source.id), false)
  await assert.rejects(env.kernel.conversations.readAuthorizedArtifact(unrelated.id, sourceArt), isHelmxErr('artifact_forbidden', 403))
  assert.deepEqual([await readUtf8(fork1.id, sourceArt), await readUtf8(fork2.id, sourceArt)], ['source-payload', 'source-payload'])
  assert.equal((await env.kernel.conversations.resolveAuthorizedAttachments(fork2.id, [sourceArt, fork1Art])).length, 2)
  const contentAfter = await env.call('GET', `/api/artifacts/${sourceArt}/content`)
  assert.deepEqual([contentAfter.status, contentAfter.raw], [200, 'source-payload'])
  assert.equal(await runTurn(env, fork2.id, 'after source deleted'), 'f2 post-delete')

  // Delete fork1 & fork1b: fork2 still keeps sourceArt & fork1Art alive
  await env.kernel.conversations.deleteConversation(fork1.id)
  assert.deepEqual([await readUtf8(fork2.id, sourceArt), await readUtf8(fork2.id, fork1Art), await readUtf8(fork1b.id, sourceArt)], ['source-payload', 'fork1-payload', 'source-payload'])
  await env.kernel.conversations.deleteConversation(fork1b.id)
  assert.deepEqual([await readUtf8(fork2.id, sourceArt), await readUtf8(fork2.id, fork1Art)], ['source-payload', 'fork1-payload'])

  // Delete fork2 (last live descendant): all 3 artifacts reclaimed
  await env.kernel.conversations.deleteConversation(fork2.id)
  assert.equal((await env.call('GET', `/api/artifacts/${sourceArt}/content`)).status, 404)
  for (const id of [sourceArt, fork1Art, fork2Art]) await assert.rejects(env.kernel.artifacts.get(id), (e: unknown) => e instanceof FileNotFoundError)
  for (const cid of [source.id, fork1.id, fork2.id]) assert.deepEqual(await env.kernel.artifacts.listFiles(cid), [])
})
