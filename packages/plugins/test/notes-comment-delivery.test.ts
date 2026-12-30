import assert from 'node:assert/strict'
import { join } from 'node:path'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { createHubHandler } from '@helmx/hub-http'
import {
  createCoreRpcClient, selectionReference, type ConversationInput, type ConversationSummary,
} from '@helmx/protocol'
import { test, type TestContext } from 'vitest'
import type { NoteReadResult } from '../src/notes/contracts.js'
import { sendNoteComments } from '../src/notes/client/comment-send.ts'
import { createCommentAnchor } from '../src/notes/client/comment-anchor.ts'
import { buildNoteTarget, NOTES_PLUGIN_ID, NOTES_PROFILE_ID } from '../src/notes/navigation.js'
import { createSimulatedRemoteFabricFactory, notesInvoker, openNotesTestDir, openNotesTestVault, openSimulatedRemoteKernel } from './helpers/notes-test-harness.js'
import { fauxToolMsg } from './helpers/plugin-test-env.js'

const path = 'topics/发布计划 #2.md'
const first = '周一开始灰度。', second = '周五全量发布。'
const original = `# 发布计划\n内部代号青禾。${first}值班人小陈。\n检查日志。\n保留中间段落。\n${second}\n`
const userVersion = original + '用户补充了回滚条件。\n'
const text = '笔记批注\n\n1 · L2\n改到周二。\n\n2 · L5\n改到周六。\n\n其余内容不变。'

async function fixture(t: TestContext) {
  const { kernel, faux } = await openNotesTestVault(t, { files: { [path]: original } })
  const handle = createHubHandler(kernel)
  const { token } = await kernel.auth.setup('notes-comments-test-passphrase')
  const rpc = createCoreRpcClient({
    baseUrl: 'http://localhost', getToken: () => token, fetch: (url, init) => handle(new Request(url, init)),
  })
  await rpc.listActions()
  const { id } = await rpc.invokeAction<ConversationSummary>('core:conversations', 'create', { profileId: NOTES_PROFILE_ID })
  const read = () => rpc.invokeAction<NoteReadResult>(NOTES_PLUGIN_ID, 'read_text', { path }, undefined, { intent: 'query' })
  const note = await read()
  const { content, sha256, title } = note
  assert.equal(content, original)
  const source = (line: number, label: string) => ({
    provider: NOTES_PLUGIN_ID, kind: 'note', id: JSON.stringify([note.nodeId, note.vault, note.bindingId, path]), label, icon: 'file-text',
    range: { startLine: line, endLine: line }, expectedRevision: sha256,
    target: `${buildNoteTarget(path, undefined, `L${line}`, sha256)}&binding=${note.bindingId}`,
  })
  // Frozen selections never read the file. One live range checks the full note's SHA at admission.
  const range = source(2, title)
  const references = [
    { ...range, target: `${range.target}&context=location` },
    selectionReference(first, source(2, '1 · L2')), selectionReference(second, source(5, '2 · L5')),
  ]
  const anchor = (quote: string) => ({ quote, prefix: '', suffix: '', repeated: false })
  const send = (destination: { requestId?: string; conversationId?: number; onCreated?: (id: number) => void } = { conversationId: id }, reviewed = note) => sendNoteComments({
    locale: 'zh-CN',
    callAction: (action, input, opts) => rpc.invokeAction(opts?.pluginId ?? NOTES_PLUGIN_ID, action, input, opts?.conversationId),
  }, {
    ...destination, note: reviewed, vault: note.vault, path, summary: '其余内容不变。',
    comments: [{ anchor: anchor(first), comment: '改到周二。' }, { anchor: anchor(second), comment: '改到周六。' }],
  })
  const inputs = async () => (await kernel.conversations.getConversationDetail(id)).entries
    .filter(e => e.kind === 'helmx.input').map(e => e.data as ConversationInput)
  const save = () => rpc.invokeAction(NOTES_PLUGIN_ID, 'save', { path, content: userVersion, expectedSha256: sha256 })
  const edit = (secondMatch = second) => fauxToolMsg('run_action', {
    actionId: 'builtin:notes.edit', input: { path, expectedSha256: sha256, edits: [
      { oldText: first, newText: '周二开始灰度。' }, { oldText: secondMatch, newText: '周六全量发布。' },
    ] },
  })
  return { kernel, id, faux, read, save, edit, send, inputs, references, sha256, idle: () => kernel.conversations.waitForIdle(id) }
}

test('回执丢失后重复提交同一批次只生成一条会话输入', async t => {
  const h = await fixture(t)
  h.faux.setResponses([fauxAssistantMessage('已收到')])
  const request = { conversationId: h.id, requestId: crypto.randomUUID() }
  await h.send(request)
  await h.idle()
  assert.equal(await h.send(request), h.id)
  await h.idle()
  assert.equal(h.faux.state.callCount, 1)
  assert.equal((await h.inputs()).length, 1)
})

test('远端库的批注使用原节点和路径，同名本地文件不会被引用', async t => {
  const root = await openNotesTestDir(t, 'notes-comments-remote-', { [`remote/${path}`]: original, [`data/notes/${path}`]: 'LOCAL ONLY' })
  const nodeId = 'win-box', vault = 'remote-docs'
  const sim = createSimulatedRemoteFabricFactory([{ nodeId, platform: 'win32', online: true,
    pathMap: [{ virtualRoot: 'D:\\Docs', backingDir: join(root, 'remote') }] }])
  const { kernel, faux } = await openSimulatedRemoteKernel({ dataDir: join(root, 'data'), simFactory: sim.factory, nodeIds: [nodeId] })
  try {
    const invoke = notesInvoker(kernel)
    await invoke('add_vault', { nodeId, path: 'D:\\Docs', id: vault })
    const note = await invoke('read_text', { vault, path })
    let prompt = ''
    faux.setResponses([({ messages }) => { prompt = JSON.stringify(messages); return fauxAssistantMessage('Understood') }])
    const id = await sendNoteComments({ locale: 'en', callAction: (action, input, opts) =>
      kernel.plugins.invokeAction(opts!.pluginId!, action, input) }, {
      note, vault, path, comments: [{ anchor: { quote: first, prefix: '', suffix: '', repeated: false }, comment: 'Why?' }],
    })
    await kernel.conversations.waitForIdle(id)
    assert.ok(prompt.includes(vault) && prompt.includes(path) && prompt.includes(first))
    assert.ok(!prompt.includes(note.bindingId))
    assert.doesNotMatch(prompt, /LOCAL ONLY|值班人小陈/)
  } finally { await kernel.close() }
})

test('新会话创建后笔记库改绑时拒绝发送，重新读取后可以沿用该会话', async t => {
  const h = await fixture(t)
  const { conversations, plugins } = h.kernel
  const before = conversations.listConversations().length
  await plugins.setConfig(NOTES_PLUGIN_ID, { vaultNodeId: 'offline-node', vaultDir: '/srv/remote-notes' })
  let target: number | undefined
  await assert.rejects(h.send({ onCreated: id => { target = id } }), { status: 409, code: 'resource_changed' })
  assert.ok(target && target !== h.id)
  assert.equal(h.faux.state.callCount, 0)
  await plugins.setConfig(NOTES_PLUGIN_ID, { vaultNodeId: 'local', vaultDir: null })
  h.faux.setResponses([fauxAssistantMessage('已收到')])
  await assert.rejects(h.send({ conversationId: target }), { status: 409, code: 'resource_changed' })
  assert.equal(await h.send({ conversationId: target }, await h.read()), target)
  await conversations.waitForIdle(target)
  assert.equal(conversations.listConversations().length, before + 1)
  assert.equal(h.faux.state.callCount, 1)
})

test('定位引用缺少版本或目标不匹配时不会改发整行正文', async t => {
  const h = await fixture(t)
  const source = h.references[0]!
  for (const target of [buildNoteTarget(path, 'default', 'L2'), buildNoteTarget('other.md', 'default', 'L2', h.sha256)]) {
    await assert.rejects(h.kernel.conversations.submitInput(h.id, text, {
      references: [{ ...source, target: `${target}&context=location` }],
    }), { code: 'validation_error' })
  }
  assert.equal(h.faux.state.callCount, 0)
  assert.deepEqual(await h.inputs(), [])
})

test('同一行两次出现的词在投递时仍分别对应各自的意见', async t => {
  const h = await fixture(t)
  const content = '甲组周一，乙组周一'
  await h.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'save', { path, content, expectedSha256: h.sha256 })
  const note = await h.read()
  h.faux.setResponses([fauxAssistantMessage('已收到')])
  await sendNoteComments({ locale: 'zh-CN', callAction: (action, input, opts) =>
    h.kernel.plugins.invokeAction(opts!.pluginId!, action, input) }, {
    conversationId: h.id, note, vault: note.vault, path,
    comments: [
      { anchor: createCommentAnchor(content, 2, 4)!, comment: '改到周二' },
      { anchor: createCommentAnchor(content, 7, 9)!, comment: '改到周三' },
    ],
  })
  await h.idle()
  const [message] = await h.inputs()
  assert.deepEqual(message?.references?.slice(1).map(r => [r.label, r.quote?.text, r.quote?.column]), [
    ['1 · L1 · 可见文本第 3 列', '周一', 3], ['2 · L1 · 可见文本第 8 列', '周一', 8],
  ])
})

test('选区耗尽上下文预算时不会跳过服务端版本检查或创建空会话', async t => {
  const h = await fixture(t)
  const note = await h.read()
  const comments = ['a', 'b', 'c', 'd'].map(char => ({
    anchor: { quote: char.repeat(16_384), prefix: '', suffix: '', repeated: false }, comment: '缩短',
  }))
  const content = comments.map(c => c.anchor.quote).join('\n')
  const calls: string[] = []
  await assert.rejects(sendNoteComments({ locale: 'zh-CN', callAction: async id => { calls.push(id) } }, {
    note: { ...note, content }, vault: note.vault, path, comments,
  }), /总长度超限/)
  assert.deepEqual(calls, [])
})

test('选区和引用行以外的修改也会使整条批注在发送时被拒绝', async t => {
  const h = await fixture(t)
  await h.save()
  await assert.rejects(h.send(), { status: 409, code: 'notes_stale_reference', details: { vault: 'default', path } })
  await h.idle()
  assert.equal(h.faux.state.callCount, 0)
  assert.deepEqual(await h.inputs(), [])
})

test('两处批注随同一条用户要求送达，批量编辑第二处失败时保留原文，修正后一次写入', async t => {
  const h = await fixture(t)
  let prompt = '', initialMessages = '', afterFailure = '', failure = ''
  let applied = false
  h.faux.setResponses([
    ({ messages }) => {
      initialMessages = JSON.stringify(messages)
      const body = messages.findLast(m => m.role === 'user')?.content
      prompt = typeof body === 'string' ? body : body?.map(part => part.type === 'text' ? part.text : '').join('') ?? ''
      return h.edit('不存在的原文')
    },
    async ({ messages }) => {
      const result = messages.at(-1)
      if (result?.role === 'toolResult' && result.isError) failure = JSON.stringify(result.content)
      afterFailure = (await h.read()).content
      return h.edit()
    },
    ({ messages }) => {
      const result = messages.at(-1)
      applied = result?.role === 'toolResult' && !result.isError
      return fauxAssistantMessage('已修改')
    },
  ])
  assert.equal(await h.send(), h.id)
  await h.idle()
  assert.deepEqual((await h.inputs()).map(i => [i.origin, i.text, i.references]), [['human', text, h.references]])
  assert.doesNotMatch(initialMessages, /内部代号青禾|值班人小陈|检查日志|保留中间段落/)
  const [context, request] = prompt.split('</referenced_context>')
  assert.equal(request?.trim(), text)
  assert.ok(context)
  assert.doesNotMatch(context, /改到周二|改到周六|其余内容不变/)
  assert.deepEqual(Array.from(context.matchAll(/<quoted_text[^>]*><!\[CDATA\[([\s\S]*?)\]\]><\/quoted_text>/g), m => m[1]),
    [first, second])
  const locations = context.matchAll(/<context_reference provider="builtin:notes"[^>]*>\n([^\n]+)/g)
  assert.deepEqual(Array.from(locations, m => JSON.parse(m[1]!)), [{ vault: 'default', path, sha256: h.sha256 }])
  assert.match(failure, /not found/)
  assert.equal(afterFailure, original)
  assert.ok(applied)
  assert.equal((await h.read()).content, original.replace('周一', '周二').replace('周五', '周六'))
})

test('模型收到批注后用户又保存，即使两处原文仍能匹配，旧批次也不能覆盖新版', async t => {
  const h = await fixture(t)
  let failure = ''
  h.faux.setResponses([
    async () => { await h.save(); return h.edit() },
    ({ messages }) => {
      const result = messages.at(-1)
      if (result?.role === 'toolResult' && result.isError) failure = JSON.stringify(result.content)
      return fauxAssistantMessage('请复核新版本')
    },
  ])
  assert.equal(await h.send(), h.id)
  await h.idle()
  assert.match(failure, /CAS mismatch/)
  assert.equal((await h.read()).content, userVersion)
})
