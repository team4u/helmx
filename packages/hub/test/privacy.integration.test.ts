import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { fauxToolMsg, makeFauxProvider } from '@helmx/kernel/testing'
import { createPrivacyPlugin, PRIVACY_PLUGIN_ID as plugin } from '@helmx/plugins/privacy'
import { contentReferences } from '@helmx/protocol'
import { captureTurn, openHubTestEnv, runTurn, sqliteTablesContaining, useTempDir, waitFor, type HubTestEnv } from './helpers/hub-test-env.js'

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
  assert.equal(ask.humanDecisionRequired, true)
  assert.ok(!JSON.stringify(ask).includes(sample))
  const response = { decision, answers: {}, expectedStateSeq: ask.expectedStateSeq }
  await assert.rejects(env.kernel.asks.answerAsk(ask.id, response, 'automation'), { code: 'ask_human_decision_required' })
  await env.kernel.asks.answerAsk(ask.id, response, 'human')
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

test('策略在真实请求生效，提醒与指定供应商发送原值，拦截时零调用，预览隔离，重启只恢复规则', async t => {
  const dir = useTempDir(t, 'helmx-privacy-settings-')
  const env = await open(dir)
  let reference = ''
  try {
    const { kernel } = env
    await kernel.plugins.enable(plugin)
    const policy = { ...config, actions: { PASSWORD: 'warn' } }
    const read = () => action(env, 'get', {}) as Promise<{ revision: string }>
    const initial = await read()
    await action(env, 'save', { ...initial, config: policy })
    await assert.rejects(action(env, 'save', initial), { code: 'privacy_policy_changed' })
    await assert.rejects(kernel.plugins.invokeAction(plugin, 'get', {}, {}, { surface: 'run_action' }), { code: 'privacy_settings_forbidden' })
    await assert.rejects(kernel.plugins.invokeAction(plugin, 'preview', { text: line }, {}, { surface: 'run_action' }), { code: 'privacy_settings_forbidden' })
    const turn = await captureTurn(env, 1, line, [], `received ${sample}`)
    assert.ok(turn.userTexts.at(-1)?.includes(sample))
    reference = contentReferences(await kernel.conversations.getLastAssistantText(1))[0]!
    assert.ok(reference)
    const preview = await action(env, 'preview', { config, text: line }) as { text: string }
    assert.ok(!preview.text.includes(sample) && !preview.text.includes(reference))
    await action(env, 'save', { ...await read(), config: { ...config, skipProviders: ['faux'] } })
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
    await assert.rejects(protection.authorize({ conversationId: 1, nodeId: 'local', target: { kind: 'file', path: join(dir, 'new') } }, [reference]), { code: 'privacy_reference_expired' })
  } finally { await restarted.close() }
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
    assert.equal((await protection.authorize(use, [ref])).get(ref), sample)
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
