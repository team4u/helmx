import assert from 'node:assert/strict'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import {
  ARCHIVED_TAG, HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, parsePluginUiContribution,
  type ComposerCompletionResult, type ContextReference, type ExternalAgentContextCapability, type PluginContextResolver,
} from '@helmx/protocol'
import { test, type TestContext } from 'vitest'
import { createCollaborationPlugin, COLLABORATION_PLUGIN_ID } from '../src/collaboration.js'
import { createMentionsPlugin, MENTIONS_PLUGIN_ID } from '../src/mentions.js'
import { createMemoryPlugin } from '../src/memory.js'
import { createProjectsPlugin, PROJECTS_PLUGIN_ID as provider } from '../src/projects.js'
import type { Project } from '../src/projects/contracts.js'
import { assertRejectsCode, openMinimalRuntime } from './helpers/plugin-test-env.js'

async function fixture(t: TestContext) {
  const { kernel, faux } = await openMinimalRuntime([createProjectsPlugin(), createCollaborationPlugin(), createMemoryPlugin(), createMentionsPlugin()], { t })
  const { plugins, conversations, uiPreferences } = kernel
  const action = (id: string, input: object) => plugins.invokeAction(provider, id, input)
  const complete = async (query = '') => ((await action('complete_projects', { query })) as ComposerCompletionResult).items
  const { id } = await conversations.createConversation({ title: 'Independent' })
  const { id: main } = await conversations.createConversation({ title: 'Private conversation title' })
  const project = await action('create', {
    name: 'assistant', description: 'Design\nbrief <alpha>', instructions: 'Private instructions',
    resources: [{ kind: 'file', name: 'Private file', id: 'file', nodeId: 'local', path: '/private/file' }],
  }) as Project
  const projectId = project.id
  await action('attach', { projectId, conversationId: main })
  await action('set_main', { projectId, conversationId: main })
  await plugins.invokeAction('builtin:memory', 'set', { projectId, text: 'Private memory' })
  const send = async (conversationId: number, text: string, references?: ContextReference[]) => {
    let prompt = ''
    faux.setResponses([({ messages }) => { prompt = JSON.stringify(messages); return fauxAssistantMessage('OK') }])
    await conversations.submitInput(conversationId, text, { references })
    await conversations.waitForIdle(conversationId)
    return prompt
  }
  return { plugins, profiles: kernel.profiles, conversations, uiPreferences, action, complete, id, main, projectId, send }
}

test('项目与同名角色分组，手选多个项目按 ID 解析最新摘要，不附加项目归属、资料、历史或记忆', async t => {
  const { plugins, profiles, action, complete, id, main, projectId, send } = await fixture(t)
  await profiles.save({ id: 'designer', name: 'assistant' })
  const roles = await plugins.invokeAction(MENTIONS_PLUGIN_ID, 'list_mentionable', { query: 'assistant', conversationId: id }) as ComposerCompletionResult
  assert.ok(roles.items.some(item => item.reference?.provider === MENTIONS_PLUGIN_ID && item.reference.id === 'profile:designer'))
  const ui = plugins.listUi().map(parsePluginUiContribution).find(u => u?.pluginId === provider && u.surface === 'composer.completer')
  assert.ok(ui?.surface === 'composer.completer')
  assert.equal(ui.spec.trigger, '@')
  assert.deepEqual(ui.spec.source, { kind: 'action', actionId: 'complete_projects' })
  const manifest = plugins.listActions().find(a => a.pluginId === provider && a.id === 'complete_projects')
  assert.ok(manifest?.readOnly && manifest.idempotent && manifest.visibility === 'public')
  await send(main, 'Private history')
  const beta = await action('create', { name: 'Beta', description: 'Research' }) as Project
  const [first] = await complete('ASSISTANT brief')
  const [second] = await complete(beta.id)
  assert.ok(first?.reference && second?.reference)
  assert.deepEqual(first.reference, {
    provider, id: projectId, label: 'assistant', icon: 'folder',
    target: `screen:builtin:projects/projects?projectId=${projectId}&tab=home`,
  })
  assert.equal(first.insertText, '')
  assert.match(first.hint!, new RegExp(`主会话 #${main}.*Design brief.*进展.*委派`))
  assert.match(second.hint!, /未指定主会话/)
  assert.doesNotMatch(JSON.stringify([first, second]), /Private/)
  assert.doesNotMatch(await send(id, '@assistant @Beta'), /referenced_context|Design brief|Research/)
  await action('update', { projectId, description: 'New <description>' })
  const prompt = await send(id, '', [first.reference, second.reference])
  for (const value of [projectId, beta.id, 'New &lt;description&gt;', 'Research', 'mainConversationId', 'Read-only project metadata']) {
    assert.ok(prompt.includes(value), value)
  }
  assert.doesNotMatch(prompt, /Private|<description>|projects\.directory/)
  assert.deepEqual(await action('current', { conversationId: id }), { project: null, membership: null })
})

test('主会话归档后取消可用标记，项目归档、删除、停用与提交前变化均显式拒绝', async t => {
  const { plugins, conversations, action, complete, id, main, projectId } = await fixture(t)
  const reference = (await complete())[0]!.reference!
  const submit = () => conversations.submitInput(id, 'compare', { references: [reference] })
  const resolver = plugins.consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID).find(p => p.pluginId === provider)!.impl
  const resolve = (maxBytes: number) => resolver.resolve({ reference, conversation: conversations.getConversation(id), maxBytes })
  assert.doesNotMatch(JSON.stringify(await resolve(2000)), /targetScope|builtin:collaboration|builtin:projects.activity/)
  const tiny = await resolve(25)
  assert.ok(Buffer.byteLength(tiny.content) <= 25 && tiny.totalBytes! > 25)
  assert.match(tiny.readMoreHint!, /Read-only/)
  await conversations.updateConversation(main, { tags: [ARCHIVED_TAG] })
  assert.match((await complete())[0]!.hint!, /主会话已归档/)
  assert.doesNotMatch((await resolve(2000)).content, /mainConversationId/)
  await plugins.disable(COLLABORATION_PLUGIN_ID)
  assert.doesNotMatch((await complete())[0]!.hint!, /委派|咨询/)
  assert.doesNotMatch((await resolve(2000)).contextHint!, /targetScope|collaboration/)
  await action('archive', { projectId })
  assert.deepEqual(await complete(), [])
  assert.throws(() => resolver.assertBeforeCommit!({ reference, conversationId: id }), { code: 'project_archived' })
  await assertRejectsCode(submit, 'project_archived', 409)
  await action('delete', { projectId })
  await assertRejectsCode(submit, 'project_not_found', 404)
  await plugins.disable(provider)
  assert.ok(!plugins.listUi().some(u => u.pluginId === provider))
  await assertRejectsCode(submit, 'reference_provider_unavailable')
})

test('个人助手按偏好切换和重新启用实时发现项目，原生目录只随请求发送并尊重剩余预算', async t => {
  const { plugins, conversations, uiPreferences, action, id, main, projectId, send } = await fixture(t)
  const { id: other } = await conversations.createConversation({ title: 'Independent' })
  const prefs = uiPreferences.getSnapshot()
  const select = (assistantConversationId: number) => uiPreferences.update({ ...prefs, assistantConversationId })
  const native = async (conversationId: number, prefix = '') => {
    const result = await plugins.runHook('before_turn', {
      conversation: conversations.getConversation(conversationId), messages: [], inputs: [], sections: [],
      tools: ['run_action', 'collaboration_dispatch'].map(name => ({ name, description: name, inputSchema: { type: 'object' }, execute: () => ({}) })),
      dynamicContext: [{ id: 'earlier', text: prefix }],
    })
    if (result.action !== 'transform') return
    assert.ok(!result.value.sections.some(s => s.id === 'projects.directory'))
    assert.equal(result.value.dynamicContext?.[0]?.text, prefix)
    return result.value.dynamicContext?.find(s => s.id === 'projects.directory')?.text
  }
  assert.equal(await native(id), undefined)
  await select(id)
  const text = await native(id)
  assert.ok(text?.includes(projectId))
  assert.match(text!, new RegExp(`"mainConversationId":${main}`))
  assert.match(text!, /complete_projects/)
  assert.match(text!, /collaboration_dispatch.*targetScope/)
  assert.ok(text!.includes(JSON.stringify({ pluginId: provider, id: projectId })))
  assert.doesNotMatch(text!, /Private|private\/file/)
  assert.equal(await native(id, 'x'.repeat(16380)), undefined)
  const prompt = await send(id, 'What projects exist?')
  assert.ok(prompt.includes('projects.directory') && prompt.includes(projectId))
  assert.doesNotMatch(JSON.stringify((await conversations.getConversationDetail(id)).entries), /projects\.directory|Design brief/)
  await select(other)
  assert.equal(await native(id), undefined)
  assert.doesNotMatch(await send(id, 'Now?'), /projects\.directory|Design brief/)
  await plugins.disable(provider)
  assert.equal(await native(other), undefined)
  await plugins.enable(provider)
  assert.ok((await native(other))?.includes(projectId))
  await action('archive', { projectId })
  assert.equal(await native(other), undefined)
  for (let n = 0; n < 11; n++) await action('create', { name: `Entry-${n}`, description: '测'.repeat(500) + 'excluded-tail' })
  const bounded = (await native(other))!
  assert.ok(Buffer.byteLength(bounded) <= 2048)
  assert.match(bounded, /11 total/)
  assert.doesNotMatch(bounded, /Design brief|excluded-tail/)
  const rows = bounded.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line))
  assert.ok(rows.length > 0 && rows.length <= 8)
  assert.ok(rows.every(row => row.projectId && row.description.endsWith('…')))
  await uiPreferences.update(prefs)
  assert.equal(await native(other), undefined)
})

test('ACP 仅向当前独立助手提供每轮目录，按 MCP 可见性和只读状态列出查询与协作工具', async t => {
  const { plugins, conversations, uiPreferences, action, id, projectId } = await fixture(t)
  const capability = plugins.consumeCapability<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID).find(p => p.pluginId === provider)!.impl
  const mcp = {
    connected: true,
    resolveActionTool: (key: string) => key === `${provider}.activity` ? { kind: 'direct' as const, toolName: 'read_progress' }
      : key === `${COLLABORATION_PLUGIN_ID}.dispatch` ? { kind: 'meta' as const, metaToolName: 'invoke', actionId: key } : undefined,
  }
  const base = { conversation: conversations.getConversation(id), nodeId: 'local', cwd: '/', isTopLevel: true, readOnly: false, mcp }
  assert.deepEqual(await capability.buildContext(base), [])
  await uiPreferences.update({ ...uiPreferences.getSnapshot(), assistantConversationId: id })
  const [directory] = await capability.buildContext(base)
  assert.equal(directory?.scope, 'turn_constraint')
  assert.ok(directory?.text.includes(projectId))
  assert.match(directory!.text, /read_progress.*invoke\(builtin:collaboration.dispatch\).*targetScope/)
  assert.doesNotMatch(directory!.text, /builtin:projects\.get|run_action|Private/)
  const [readOnly] = await capability.buildContext({ ...base, readOnly: true })
  assert.match(readOnly!.text, /read_progress/)
  assert.doesNotMatch(readOnly!.text, /invoke|targetScope/)
  const [offline] = await capability.buildContext({ ...base, mcp: { ...mcp, connected: false } })
  assert.doesNotMatch(offline!.text, /read_progress|invoke|targetScope/)
  assert.deepEqual(await capability.buildContext({ ...base, isTopLevel: false }), [])
  await action('attach', { projectId, conversationId: id })
  assert.deepEqual((await capability.buildContext(base)).map(s => s.id), ['projects.context'])
})
