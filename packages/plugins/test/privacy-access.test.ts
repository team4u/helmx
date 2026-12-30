import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { atomicWriteFileSync } from '@helmx/env-io'
import type { ResourceAccessPolicy } from '@helmx/platform'
import { conversationResource, type ContentUse, type ResourceRef } from '@helmx/protocol'
import { test, type TestContext } from 'vitest'
import { createPrivacyPlugin, PRIVACY_PLUGIN_ID as plugin } from '../src/privacy.js'
import { defaults } from '../src/privacy/contracts.js'
import { createProjectsPlugin, PROJECTS_PLUGIN_ID } from '../src/projects.js'
import { openMinimalRuntime, waitFor } from './helpers/plugin-test-env.js'

const sample = 'test-privacy-protected-value'
const denied = { code: 'resource_forbidden' }
const rules = { provider: plugin, kind: 'rules', id: 'all' }
const node = { provider: 'core:nodes', kind: 'node', id: 'local' }
const provider = { provider: 'core:models', kind: 'provider', id: 'external' }
type Grant = [ResourceRef, ResourceAccessPolicy['subjects'][number]['grants'][number]['role']]

async function fixture(t: TestContext) {
  const { kernel, dataDir } = await openMinimalRuntime([createProjectsPlugin(), createPrivacyPlugin()], { t })
  const { plugins, conversations, asks } = kernel
  await plugins.enable(plugin)
  const { id } = await conversations.createConversation()
  const guard = plugins.contentProtection()!
  const subject = `agent:${id}`
  const grant = (...grants: Grant[]) => atomicWriteFileSync(join(dataDir, 'resource-access', 'policy.json'), JSON.stringify({
    version: 1, groups: [], subjects: [{ id: subject, groups: [], grants: grants.map(([scope, role]) => ({ scope, role })) }],
  }))
  const invoke = (action: string, input: object = {}) => plugins.invokeAction(plugin, action, input, { conversationId: id }, { surface: 'run_action' })
  const ask = async () => {
    await waitFor(() => asks.listPendingByConversation(id).length === 1)
    const pending = asks.listPendingByConversation(id)[0]!
    assert.ok(!JSON.stringify(pending).includes(sample))
    return () => asks.answerAsk(pending.id, { decision: 'session', answers: {}, expectedStateSeq: pending.expectedStateSeq })
  }
  const use: ContentUse = { conversationId: id, nodeId: 'local', target: { kind: 'file', path: join(dataDir, 'config') } }
  const conversation = conversationResource(id)
  const ref = guard.capture(id, sample, 'password')
  assert.notEqual(ref, sample)
  return { kernel, plugins, guard, id, conversation, grant, invoke, use, ref, ask }
}

test('规则预览、保存、历史按实际主体和会话分别授权，无权限时仍执行默认掩码', async t => {
  const { guard, id, conversation, grant, invoke, ref, kernel } = await fixture(t)
  grant()
  assert.equal(guard.capture(id, sample), ref)
  const request = guard.request({ conversationId: id, taskId: 18, provider: 'external' })
  assert.equal(request.project(sample), ref)
  request.finish()
  await assert.rejects(invoke('history'), denied)
  await assert.rejects(invoke('get'), denied)
  await assert.rejects(invoke('preview', { text: sample }), denied)
  grant([conversation, 'Viewer'])
  const history = await invoke('history')
  assert.match(JSON.stringify(history), /PASSWORD/)
  assert.ok(!JSON.stringify(history).includes(sample))
  const other = await kernel.conversations.createConversation()
  await assert.rejects(invoke('history', { conversationId: other.id }), denied)
  grant([conversation, 'Viewer'], [{ provider: PROJECTS_PLUGIN_ID, kind: 'project', id: 'personal' }, 'None'])
  await assert.rejects(invoke('history'), denied)
  grant([rules, 'Viewer'])
  const settings = await invoke('get') as { revision: string }
  await assert.rejects(invoke('save', settings), denied)
  const preview = await invoke('preview', { text: `password=${sample}` })
  assert.ok(!JSON.stringify(preview).includes(sample))
})

test('提醒及本地跳过只向有权接收的供应商释放原值，发送前再次检查', async t => {
  const { guard, id, conversation, grant, invoke, ref } = await fixture(t)
  const scope = { conversationId: id, provider: provider.id }
  const { revision } = await invoke('get') as { revision: string }
  await invoke('save', { revision, config: { ...defaults(), actions: { PASSWORD: 'warn' } } })
  grant([conversation, 'Participant'])
  assert.throws(() => guard.request(scope).project(ref), denied)
  assert.throws(() => guard.request({ ...scope, provider: 'ollama', baseUrl: 'http://localhost:11434' }).project(ref), denied)
  grant([conversation, 'Participant'], [provider, 'Participant'])
  const projected = guard.request(scope)
  assert.equal(projected.project(ref), sample)
  grant([conversation, 'Participant'], [provider, 'Participant'], [{ provider: plugin, kind: 'values', id: String(id) }, 'None'])
  assert.throws(() => projected.finish(), denied)
  assert.throws(() => guard.request(scope).project(ref), denied)
  assert.equal(guard.capture(id, sample), ref)
})

test('复用审批绑定主体、节点和目标，等待中撤权、精确拒绝、移出再移回都拦截', async t => {
  const { plugins, kernel, guard, id, conversation, grant, use, ref, ask } = await fixture(t)
  const authorize = () => guard.authorize(use, [ref])
  grant([conversation, 'Participant'], [node, 'Participant'])
  await assert.rejects(authorize(), denied)
  const shell = { kind: 'shell', cwd: '/work', command: `print "${ref}"` } as const
  const operation = { provider: plugin, kind: 'shell', id: createHash('sha256').update(JSON.stringify([use.nodeId, shell.cwd, shell.command])).digest('hex') }
  grant([conversation, 'Participant'], [node, 'Editor'], [operation, 'None'])
  await assert.rejects(guard.authorize({ ...use, target: shell }, [ref]), denied)
  assert.deepEqual(kernel.asks.listPendingByConversation(id), [])
  const pending = assert.rejects(authorize(), denied)
  const approve = await ask()
  grant([conversation, 'Participant'])
  await approve()
  await pending
  grant([conversation, 'Participant'], [node, 'Editor'])
  const allowed = authorize()
  await (await ask())()
  const once = await allowed
  assert.equal(once.values.get(ref), sample)
  const reuse = await authorize()
  assert.equal(reuse.values.get(ref), sample)
  const otherSubject = plugins.withInvocation({ surface: 'http', authKind: 'user' }, undefined, authorize)
  await (await ask())()
  assert.equal((await otherSubject).values.get(ref), sample)
  grant([conversation, 'Participant'], [node, 'Viewer'])
  assert.throws(() => once.assertCurrent(), denied)
  assert.throws(() => reuse.assertCurrent(), denied)
  await assert.rejects(authorize(), denied)
  grant([conversation, 'Participant'], [node, 'Editor'])
  const other = await plugins.invokeAction(PROJECTS_PLUGIN_ID, 'create', { name: 'Moved' }) as { id: string }
  const move = (fromProjectId: string, projectId: string) => plugins.invokeAction(PROJECTS_PLUGIN_ID, 'move', { conversationId: id, fromProjectId, projectId })
  await move('personal', other.id)
  await move(other.id, 'personal')
  await assert.rejects(authorize(), { code: 'project_membership_conflict' })
})
