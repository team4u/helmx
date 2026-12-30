import assert from 'node:assert/strict'
import { access, copyFile, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { fauxToolMsg, makeFauxProvider } from '@helmx/kernel/testing'
import { createPrivacyPlugin, PRIVACY_PLUGIN_ID as plugin } from '@helmx/plugins/privacy'
import { ARCHIVED_TAG, contentReferences } from '@helmx/protocol'
import { captureTurn, heldResponse, openHubTestEnv, runTurn, sqliteTablesContaining, useTempDir, waitFor, type HubTestEnv } from './helpers/hub-test-env.js'

const sample = 'violet-river-412709'
const line = `password=${sample}`
const config = { actions: {}, words: [], prefixes: [], patterns: [], allow: [], skipProviders: [], maskProviders: [] }
const user = { surface: 'http', authKind: 'user' } as const
const open = async (dataDir?: string) => {
  const faux = makeFauxProvider()
  const provider = { ...faux.provider, baseUrl: faux.provider.getModels()[0]!.baseUrl }
  return { ...await openHubTestEnv({ builtinFactories: [createPrivacyPlugin], dataDir, providers: [provider] }), faux }
}
const action = (env: HubTestEnv, name: string, input: unknown) => env.kernel.plugins.invokeAction(plugin, name, input, {}, user)

async function decide(env: HubTestEnv, conversationId: number, decision: string) {
  const pending = () => env.kernel.asks.listPendingByConversation(conversationId)[0]
  await waitFor(() => pending() !== undefined)
  const ask = pending()!
  assert.equal(ask.ownerPluginId, plugin)
  assert.ok(!JSON.stringify(ask).includes(sample))
  const response = { decision, answers: {}, expectedStateSeq: ask.expectedStateSeq }
  await env.kernel.asks.answerAsk(ask.id, response)
}

test('隐私插件默认停用，热启用后跨轮引用稳定，SQLite、文本产物及回执不保存原值，停用撤销贡献', async () => {
  const env = await open()
  const { kernel, dataDir } = env
  const host = kernel.plugins
  try {
    assert.equal(host.contentProtection(), undefined)
    assert.equal(host.get(plugin)?.enabled, false)
    const ordinary = await captureTurn(env, 1, 'curl --header X-Trace:build-42 https://example.test')
    assert.ok(ordinary.userTexts.some(text => text.includes('X-Trace:build-42')))
    await host.enable(plugin)
    assert.equal(host.get(plugin)?.protectsContent, true)
    const { id } = await kernel.conversations.createConversation()
    const first = await captureTurn(env, id, line, [], `echo ${sample}`)
    const [ref] = contentReferences(first.userTexts.join('\n'))
    assert.ok(ref && !JSON.stringify(first.messages).includes(sample))
    assert.equal(await kernel.conversations.getLastAssistantText(id), `echo ${ref}`)
    const second = await captureTurn(env, id, `second ${sample}`)
    assert.ok(second.userTexts.at(-1)?.includes(ref))
    const history = await action(env, 'history', { conversationId: id }) as { records: { hits: unknown[] }[] }
    assert.equal(history.records.length, 2)
    assert.deepEqual(history.records[0]!.hits, [{ kind: 'PASSWORD', action: 'mask', count: 1 }])
    const file = await kernel.conversations.createArtifact(id, { name: 'sample.txt', bytes: Buffer.from(line), mimeType: 'text/plain' })
    assert.equal(await kernel.artifacts.readContent(file.id), `password=${ref}`)
    assert.deepEqual(sqliteTablesContaining(join(dataDir, 'state.sqlite'), sample), [])
    await host.disable(plugin)
    assert.equal(host.contentProtection(), undefined)
    assert.ok(!host.listUi().some(item => item.pluginId === plugin) && !host.listActions().some(item => item.pluginId === plugin))
    const after = await captureTurn(env, id, line)
    assert.ok(after.userTexts.at(-1)?.includes(sample))
  } finally { await env.close() }
})

test('策略在真实请求生效，提醒与指定供应商发送原值，拦截时零调用，预览隔离，重启保留拦截策略', async t => {
  const dir = useTempDir(t, 'helmx-privacy-settings-')
  const env = await open(dir)
  let reference = ''
  try {
    const { kernel } = env
    await kernel.plugins.enable(plugin)
    const policy = { ...config, actions: { PASSWORD: 'warn' } }
    const read = () => action(env, 'get', {}) as Promise<{ revision: string }>
    const initial = await read()
    await assert.rejects(kernel.plugins.invokeAction(plugin, 'get', {}, {}, { surface: 'run_action' }), { code: 'resource_forbidden' })
    const agent = (name: string, input: unknown) => kernel.plugins.invokeAction(plugin, name, input, { conversationId: 1 }, { surface: 'run_action' })
    assert.deepEqual(await agent('get', {}), initial)
    const saved = await agent('save', { ...initial, config: policy })
    assert.deepEqual(await read(), saved)
    await assert.rejects(action(env, 'save', initial), { code: 'privacy_policy_changed' })
    assert.deepEqual(await agent('preview', { text: line }), await action(env, 'preview', { text: line }))
    const turn = await captureTurn(env, 1, line, [], `received ${sample}`)
    assert.ok(turn.userTexts.at(-1)?.includes(sample))
    reference = contentReferences(await kernel.conversations.getLastAssistantText(1))[0]!
    assert.ok(reference)
    const preview = await action(env, 'preview', { config, text: line }) as { text: string }
    assert.ok(!preview.text.includes(sample) && !preview.text.includes(reference))
    await agent('save', { ...await read(), config: { ...config, skipProviders: ['faux'] } })
    assert.ok((await captureTurn(env, 1, line)).userTexts.at(-1)?.includes(sample))
    await action(env, 'save', { ...await read(), config: { ...config, actions: { PASSWORD: 'block' } } })
    let calls = 0
    await runTurn(env, 1, line, [() => { calls++; return fauxAssistantMessage('unexpected') }])
    assert.equal(calls, 0)
    assert.match(JSON.stringify(await action(env, 'history', { conversationId: 1 })), /"action":"block"/)
    assert.deepEqual(sqliteTablesContaining(join(dir, 'state.sqlite'), sample), [])
  } finally { await env.close() }
  const restarted = await open(dir)
  try {
    assert.deepEqual((await action(restarted, 'get', {}) as { config: unknown }).config, { ...config, actions: { PASSWORD: 'block' } })
    const protection = restarted.kernel.plugins.contentProtection()!
    await assert.rejects(protection.authorize({ conversationId: 1, nodeId: 'local', target: { kind: 'file', path: join(dir, 'new') } }, [reference]), { code: 'privacy_blocked' })
  } finally { await restarted.close() }
})

test('加密映射跨重启、归档和插件重启保留，使用原值始终需要重新授权', async t => {
  const dataDir = useTempDir(t, 'helmx-privacy-restart-')
  const first = await open(dataDir)
  const use = { conversationId: 1, nodeId: 'local', target: { kind: 'file', path: join(dataDir, 'receiver') } } as const
  let ref: string
  try {
    await first.kernel.plugins.enable(plugin)
    const turn = await captureTurn(first, 1, line)
    const [found] = contentReferences(turn.userTexts.join('\n'))
    assert.ok(found)
    ref = found
    const protection = first.kernel.plugins.contentProtection()!
    const [allowed] = await Promise.all([protection.authorize(use, [ref]), decide(first, 1, 'session')])
    assert.equal(allowed.values.get(ref), sample)
    await first.kernel.conversations.updateConversation(1, { tags: [ARCHIVED_TAG] })
    const denied = assert.rejects(protection.authorize(use, [ref]), { code: 'privacy_use_denied' })
    await Promise.all([denied, decide(first, 1, 'deny')])
    await first.kernel.conversations.updateConversation(1, { tags: [] })
    await first.kernel.plugins.disable(plugin)
    assert.equal(first.kernel.plugins.contentProtection(), undefined)
    await first.kernel.plugins.enable(plugin)
    const reopened = first.kernel.plugins.contentProtection()!
    const [again] = await Promise.all([reopened.authorize(use, [ref]), decide(first, 1, 'session')])
    assert.equal(again.values.get(ref), sample)
    assert.deepEqual(sqliteTablesContaining(join(dataDir, 'state.sqlite'), sample), [])
  } finally { await first.close() }

  const restarted = await open(dataDir)
  try {
    const protection = restarted.kernel.plugins.contentProtection()!
    const next = await captureTurn(restarted, 1, line)
    assert.ok(next.userTexts.at(-1)?.includes(ref))
    const [allowed] = await Promise.all([protection.authorize(use, [ref]), decide(restarted, 1, 'once')])
    assert.equal(allowed.values.get(ref), sample)
    const fork = await restarted.kernel.conversations.forkConversation(1)
    await assert.rejects(protection.authorize({ ...use, conversationId: fork.id }, [ref]), { code: 'privacy_reference_expired' })
    assert.notEqual(protection.capture(fork.id, line), `password=${ref}`)
  } finally { await restarted.close() }
})

const storedDocName = '$encrypted:values'
const readStoredValues = (db: DatabaseSync, id: number) => db.prepare(
  'SELECT value, updated_at FROM helmx_plugin_session_docs WHERE plugin_id = ? AND name = ? AND conversation_id = ?',
).get(plugin, storedDocName, id) as { value: string; updated_at: number } | undefined

test('会话重置和删除撤销密文，启动清理提交重置后残留的旧映射', async t => {
  const dataDir = useTempDir(t, 'helmx-privacy-reset-')
  const dbPath = join(dataDir, 'state.sqlite')
  const first = await open(dataDir)
  let stale: { value: string; updated_at: number }
  let ref: string
  const handoffValue = 'simulated-handoff-value'
  let handoff!: { id: number; ref: string }
  try {
    const { kernel } = first
    await kernel.plugins.enable(plugin)
    const turn = await captureTurn(first, 1, line)
    const [found] = contentReferences(turn.userTexts.join('\n'))
    assert.ok(found)
    ref = found
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const row = readStoredValues(db, 1)
      assert.ok(row)
      stale = row
      assert.ok(stale.value && !stale.value.includes(sample) && !stale.value.includes(ref))
    } finally { db.close() }
    await kernel.plugins.disable(plugin)
    await kernel.conversations.resetConversation(1)
    await kernel.sessionDocStore.flush()
    const afterReset = new DatabaseSync(dbPath, { readOnly: true })
    try { assert.equal(readStoredValues(afterReset, 1), undefined) }
    finally { afterReset.close() }
    await kernel.plugins.enable(plugin)
    const protection = kernel.plugins.contentProtection()!
    await assert.rejects(protection.authorize({ conversationId: 1, nodeId: 'local', target: { kind: 'file', path: join(dataDir, 'target') } }, [ref]), { code: 'privacy_reference_expired' })
    const conv = await kernel.conversations.createConversation()
    await captureTurn(first, conv.id, `password=${handoffValue}`)
    await kernel.conversations.resetConversation(conv.id, { handoff: `Continue with ${handoffValue}` })
    const next = await captureTurn(first, conv.id, 'continue the handoff')
    const [keep] = contentReferences(next.userTexts.join('\n'))
    assert.ok(keep && !next.userTexts.join('\n').includes(handoffValue))
    handoff = { id: conv.id, ref: keep }
    await kernel.plugins.disable(plugin)
  } finally { await first.close() }

  // Restore the mirror state from before the SDK's committed resets were observed.
  const saved = new DatabaseSync(dbPath)
  try {
    const insert = saved.prepare('INSERT INTO helmx_plugin_session_docs VALUES (?, ?, ?, ?, ?)')
    insert.run(plugin, storedDocName, 1, stale.value, stale.updated_at)
    const active = readStoredValues(saved, handoff.id)
    assert.ok(active)
    const { applied, ...staged } = JSON.parse(active.value)
    assert.equal(typeof applied, 'number')
    assert.equal(typeof staged.handoff, 'string')
    saved.prepare('DELETE FROM helmx_plugin_session_docs WHERE plugin_id = ? AND name = ? AND conversation_id = ?').run(plugin, storedDocName, handoff.id)
    insert.run(plugin, `$reset:${staged.handoff}:values`, handoff.id, JSON.stringify(staged), active.updated_at)
  } finally { saved.close() }
  assert.deepEqual(sqliteTablesContaining(dbPath, handoffValue), [])
  const restarted = await open(dataDir)
  try {
    await restarted.kernel.plugins.enable(plugin)
    const protection = restarted.kernel.plugins.contentProtection()!
    const use = { nodeId: 'local', target: { kind: 'file', path: join(dataDir, 'target') } } as const
    await assert.rejects(protection.authorize({ ...use, conversationId: 1 }, [ref]), { code: 'privacy_reference_expired' })
    const [allowed] = await Promise.all([
      protection.authorize({ ...use, conversationId: handoff.id }, [handoff.ref]), decide(restarted, handoff.id, 'once'),
    ])
    assert.equal(allowed.values.get(handoff.ref), handoffValue)
    await restarted.kernel.plugins.disable(plugin)
    await restarted.kernel.conversations.deleteConversation(handoff.id)
    await restarted.kernel.sessionDocStore.flush()
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(readStoredValues(db, 1), undefined)
      assert.equal(readStoredValues(db, handoff.id), undefined)
    } finally { db.close() }
  } finally { await restarted.close() }
})

test('只恢复含密文的会话数据库时要求原密钥', async t => {
  const original = await open(useTempDir(t, 'helmx-privacy-original-'))
  try {
    await original.kernel.plugins.enable(plugin)
    await captureTurn(original, 1, line)
  } finally { await original.close() }
  const dataDir = useTempDir(t, 'helmx-privacy-restored-')
  await copyFile(join(original.dataDir, 'state.sqlite'), join(dataDir, 'state.sqlite'))
  await assert.rejects(open(dataDir), { code: 'encryption_key_missing' })
  await assert.rejects(access(join(dataDir, 'keys', 'master.key')), { code: 'ENOENT' })
})

test('忙时排队的重置在下一轮开始前启用交接映射', async () => {
  const env = await open()
  const { kernel, dataDir, faux } = env
  let entered = false
  const held = heldResponse(() => { entered = true })
  try {
    await kernel.plugins.enable(plugin)
    const previous = await captureTurn(env, 1, line)
    const [oldRef] = contentReferences(previous.userTexts.join('\n'))
    assert.ok(oldRef)
    const path = join(dataDir, 'handoff.txt')
    faux.setResponses([held.step, ({ messages }) => {
      const userText = messages.filter(m => m.role === 'user').map(m => m.content).join('\n')
      const [newRef] = contentReferences(userText)
      assert.ok(newRef && newRef !== oldRef && !userText.includes(sample))
      return fauxToolMsg('write', { path, content: newRef })
    }, fauxAssistantMessage('done')])
    await kernel.conversations.submitInput(1, 'Hold this turn')
    await waitFor(() => entered)
    await kernel.conversations.resetConversation(1, { handoff: `Continue with ${sample}` })
    await kernel.conversations.submitInput(1, 'Use the handoff', { whenBusy: 'followUp' })
    const approval = decide(env, 1, 'once')
    held.release(fauxAssistantMessage('settled before handoff'))
    await approval
    await kernel.conversations.waitForIdle(1)
    assert.equal(await readFile(path, 'utf8'), sample)
    assert.deepEqual(sqliteTablesContaining(join(dataDir, 'state.sqlite'), sample), [])
  } finally {
    held.release(fauxAssistantMessage('release on cleanup'))
    await env.close()
  }
})

test('工具交接只让新上下文中的引用生效', async () => {
  const env = await open()
  const { kernel, dataDir } = env
  try {
    await kernel.plugins.enable(plugin)
    await kernel.plugins.register({
      id: 'test:privacy-handoff', name: 'Privacy handoff fixture', version: '1.0.0',
      definePlugin(ctx) {
        ctx.tool({
          name: 'privacy_handoff', description: 'Hand off the current conversation', inputSchema: { type: 'object' },
          execute: () => ({ output: 'continuing', control: { handoff: `Continue with ${sample}` } }),
        })
      },
    })
    kernel.refreshPluginTools()
    const previous = await captureTurn(env, 1, line)
    const [oldRef] = contentReferences(previous.userTexts.join('\n'))
    const next = await captureTurn(env, 1, 'Start the handoff', [fauxToolMsg('privacy_handoff', {})])
    const [newRef] = contentReferences(next.userTexts.join('\n'))
    assert.ok(oldRef && newRef && newRef !== oldRef)
    assert.deepEqual(sqliteTablesContaining(join(dataDir, 'state.sqlite'), sample), [])
    const use = { conversationId: 1, nodeId: 'local', target: { kind: 'file', path: join(dataDir, 'target') } } as const
    const protection = kernel.plugins.contentProtection()!
    await assert.rejects(protection.authorize(use, [oldRef]), { code: 'privacy_reference_expired' })
    const [allowed] = await Promise.all([protection.authorize(use, [newRef]), decide(env, 1, 'once')])
    assert.equal(allowed.values.get(newRef), sample)
  } finally { await env.close() }
})

test('会话 CLI 复用隐私掩码的命令授权写入凭据，模型和历史不接收原值', async () => {
  const env = await openHubTestEnv({ transport: 'http', builtinFactories: [createPrivacyPlugin] })
  try {
    await env.kernel.plugins.enable(plugin)
    const first = await captureTurn(env, 1, line)
    const [ref] = contentReferences(first.userTexts.join('\n'))
    assert.ok(ref)
    const approval = decide(env, 1, 'once')
    const saved = await captureTurn(env, 1, 'save credential', [fauxToolMsg('bash', {
      command: `helmx credentials set masked-test --value "${ref}" --json`,
    })])
    await approval
    assert.ok(!saved.toolResults.at(-1)?.isError, JSON.stringify(saved.toolResults))
    assert.ok(await env.kernel.credentials.get('masked-test') === sample)
    assert.ok(!JSON.stringify(saved.messages).includes(sample))
    assert.deepEqual(sqliteTablesContaining(join(env.dataDir, 'state.sqlite'), sample), [])
  } finally { await env.close() }
})

test('授权绑定会话、节点和具体目标，文件与命令只在执行时使用原值', async () => {
  const env = await open()
  const { kernel, dataDir } = env
  try {
    await kernel.plugins.enable(plugin)
    const { id } = await kernel.conversations.createConversation()
    const first = await captureTurn(env, id, line)
    const [ref] = contentReferences(first.userTexts.join('\n'))
    assert.ok(ref)
    const path = join(dataDir, 'new.env')
    const use = { conversationId: id, nodeId: 'local', target: { kind: 'file', path } } as const
    const protection = kernel.plugins.contentProtection()!
    await assert.rejects(protection.authorize({ ...use, conversationId: 1 }, [ref]), { code: 'privacy_reference_expired' })
    const approval = decide(env, id, 'session')
    const written = await captureTurn(env, id, 'write the file', [fauxToolMsg('write', { path, content: `password=${ref}` })])
    await approval
    assert.ok(!written.toolResults.at(-1)?.isError, JSON.stringify(written.toolResults))
    assert.equal(await readFile(path, 'utf8'), line)
    assert.equal((await protection.authorize(use, [ref])).values.get(ref), sample)
    const denied = protection.authorize({ ...use, nodeId: 'different' }, [ref])
    const failed = assert.rejects(denied, { code: 'privacy_use_denied' })
    await decide(env, id, 'deny')
    await failed
    await writeFile(path, `${line}\nTIMEOUT=30\n`)
    const read = await captureTurn(env, id, 'review', [fauxToolMsg('read', { path, editable: true })])
    const view = read.toolResults.at(-1)!.text
    const revision = /Revision: ([a-f0-9]{64})/.exec(view)?.[1]
    assert.ok(view.includes(ref) && revision && !view.includes(sample), view)
    const edit = await captureTurn(env, id, 'change the timeout', [fauxToolMsg('edit', { path, revision, start: 2, end: 2, newText: 'TIMEOUT=60' })])
    assert.ok(!edit.toolResults.at(-1)!.isError, JSON.stringify(edit.toolResults))
    assert.equal(await readFile(path, 'utf8'), `${line}\nTIMEOUT=60\n`)
    const shellApproval = decide(env, id, 'once')
    const echo = await captureTurn(env, id, 'echo', [fauxToolMsg('bash', { command: `printf '%s' "${ref}"` })])
    await shellApproval
    assert.ok(echo.toolResults.at(-1)!.text.includes(ref) && !echo.toolResults.at(-1)!.isError, JSON.stringify(echo.toolResults))
    assert.deepEqual(sqliteTablesContaining(join(dataDir, 'state.sqlite'), sample), [])
  } finally { await env.close() }
})
