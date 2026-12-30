import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID, HELMX_SEARCH_CAPABILITY_ID,
  workspaceFileRef, type ComposerCompletionResult, type ExternalAgentContextCapability, type PluginContextResolver, type PluginSearchProvider, type ResourceRef,
} from '@helmx/protocol'
import { test, vi, type TestContext } from 'vitest'
import { createNotesPlugin } from '../src/notes.js'
import { NOTES_PLUGIN_ID, type NotesVaultInfo } from '../src/notes/contracts.js'
import { noteResourceChain } from '../src/notes/resources.js'
import { createProjectsPlugin, PROJECTS_PLUGIN_ID as projects } from '../src/projects.js'
import { DEFAULT_PROJECT_ID, type Project } from '../src/projects/contracts.js'
import { createWorkflowPlugin, WORKFLOW_PLUGIN_ID as workflows } from '../src/workflow.js'
import { workflowReference } from '../src/workflow/reference-model.js'
import { assertRejectsCode, deferred, openMinimalRuntime } from './helpers/plugin-test-env.js'

const project = (id: string) => ({ provider: projects, kind: 'project', id })
const definition = (id: string) => ({ provider: workflows, kind: 'definition', id })
const signal = new AbortController().signal

async function fixture(t: TestContext) {
  const { kernel, dataDir } = await openMinimalRuntime([createProjectsPlugin(), createWorkflowPlugin()], { t })
  const { plugins, conversations } = kernel
  const privateProject = await plugins.invokeAction(projects, 'create', { name: 'RestrictedProject', description: 'ConfidentialBrief' }) as Project
  const projectReference = { ...project(privateProject.id), label: privateProject.name }
  const secret = workflowReference('restricted-flow')
  for (const name of [secret.id, 'visible-flow']) {
    await plugins.invokeAction(workflows, 'save', { script: `export const meta = { name: "${name}", description: "${name} details" }\nreturn 1` })
  }
  await plugins.invokeAction(workflows, 'preset_save', { id: 'shortcut', name: 'ConfidentialPreset', workflowName: secret.id })
  const source = await plugins.invokeAction(projects, 'create', { name: 'PublicProject', instructions: 'Local instructions', resources: [
    { id: 'private', name: 'ConfidentialAlias', kind: 'reference', reference: projectReference },
    { id: 'workflow', name: 'SecretAlias', kind: 'reference', reference: secret },
    { id: 'file', name: 'HiddenFile', kind: 'file', nodeId: 'local', path: join(dataDir, 'private.txt') },
    { id: 'visible', name: 'VisibleAlias', kind: 'reference', reference: workflowReference('visible-flow') },
  ] }) as Project
  const home = await conversations.createConversation({ title: 'Home' })
  const conversation = await conversations.createConversation({ scope: { pluginId: projects, id: source.id } })
  const conversationId = conversation.id
  const dir = join(dataDir, 'resource-access')
  function grant(...scopes: ResourceRef[]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'policy.json'), JSON.stringify({ version: 1, groups: [], subjects: [home, conversation].map(({ id }) => ({
      id: `agent:${id}`, groups: [], grants: scopes.map(scope => ({ scope, role: 'Viewer' })),
    })) }))
  }
  const complete = async (provider: string, id: string) =>
    (await plugins.invokeAction(provider, id, {}, { conversationId }) as ComposerCompletionResult).items.map(item => item.id)
  const search = (provider: string) => plugins.consumeCapability<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID).find(p => p.pluginId === provider)!.impl
  const resolver = (provider: string) => plugins.consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID).find(p => p.pluginId === provider)!.impl
  const read = (resourceId: string, id = conversationId) => plugins.invokeAction(projects, 'read_resource',
    { projectId: source.id, resourceId, conversationId }, { conversationId: id })
  return { source, projectReference, secret, home, conversation, conversationId, grant, complete, search, resolver, read, plugins, dataDir }
}

test('项目、工作流补全和搜索先过滤，拒绝通过资料别名和预设命中，Viewer 不显示运行入口', async t => {
  const { source, secret, complete, conversationId, grant, search, read, plugins } = await fixture(t)
  const run = await plugins.invokeAction(workflows, 'run', { preset: 'shortcut', wait: true }) as { run: { id: string } }
  grant(project(source.id), definition('visible-flow'), { provider: workflows, kind: 'preset', id: 'shortcut' }, { provider: workflows, kind: 'run', id: run.run.id })
  assert.deepEqual(await complete(projects, 'complete_projects'), [source.id])
  assert.deepEqual(await complete(workflows, 'complete_workflows'), ['visible-flow'])
  const call = (id: string, input = {}) => plugins.invokeAction(workflows, id, input, { conversationId })
  const listed = await call('list') as { workflows: { name: string }[] }
  assert.deepEqual(listed.workflows.map(item => item.name), ['visible-flow'])
  assert.deepEqual(await call('preset_list'), { presets: [] })
  await assertRejectsCode(() => call('get', { name: secret.id }), 'resource_forbidden', 403)
  await assertRejectsCode(() => call('delete', { name: 'visible-flow' }), 'resource_forbidden', 403)
  await assertRejectsCode(() => call('preset_delete', { id: 'shortcut' }), 'resource_forbidden', 403)
  await assertRejectsCode(() => call('save', { script: 'export const meta = { name: "visible-flow", description: "changed" }\nreturn 2', overwrite: true }), 'resource_forbidden', 403)
  const find = (provider: string, query: string) => search(provider).search({ query, limit: 1, conversationId }, signal)
  for (const query of ['ConfidentialBrief', 'ConfidentialAlias', 'SecretAlias', 'HiddenFile']) assert.deepEqual(await find(projects, query), [])
  assert.equal((await find(projects, 'VisibleAlias'))[0]?.id, source.id)
  for (const query of [secret.id, 'ConfidentialPreset', run.run.id]) assert.deepEqual(await find(workflows, query), [])
  const suggested = await search(workflows).suggest!({ conversationId, limit: 10,
    surface: { kind: 'screen', pluginId: workflows, screenId: 'library', params: { tab: 'runs' } } }, signal)
  assert.deepEqual(suggested.map(i => [i.id, i.secondaryAction]), [['workflow:visible-flow', undefined]])
  assert.equal((await find(workflows, 'visible-flow'))[0]?.secondaryAction, undefined)
  for (const id of ['private', 'workflow', 'file']) await assertRejectsCode(() => read(id), 'resource_forbidden', 403)
  await assertRejectsCode(() => plugins.invokeAction(projects, 'file_conversation', { projectId: source.id, resourceId: 'file' }, { conversationId }), 'resource_forbidden', 403)
  assert.match(JSON.stringify(await read('visible')), /visible-flow details/)
})

test('授权撤销后项目与工作流引用均拒绝提交和重读，解析会话不能借用另一项目的默认值', async t => {
  const { source, projectReference, secret, home, conversation, conversationId, grant, resolver, read } = await fixture(t)
  grant(project(DEFAULT_PROJECT_ID), project(source.id), project(projectReference.id), definition(secret.id))
  assert.match(JSON.stringify(await read('private')), /ConfidentialBrief/)
  assert.match(JSON.stringify(await read('workflow')), /restricted-flow details/)
  await assertRejectsCode(() => read('workflow', home.id), 'resource_forbidden', 403)
  for (const reference of [projectReference, secret]) {
    const provider = resolver(reference.provider)
    const resolve = () => provider.resolve({ reference, conversation, maxBytes: 2048, purpose: 'input' })
    const commit = () => provider.assertBeforeCommit!({ reference, conversationId })
    grant(project(source.id), project(projectReference.id), definition(secret.id))
    const resolved = await resolve()
    assert.doesNotMatch(resolved.contextHint!, /builtin:workflow.run/)
    commit()
    for (const invalid of [{ ...reference, kind: 'other' }, { ...reference, range: { startLine: 1 } }]) {
      assert.throws(() => provider.assertBeforeCommit!({ reference: invalid, conversationId }), { code: 'validation_error' })
      await assertRejectsCode(() => provider.resolve({ reference: invalid, conversation, maxBytes: 2048, purpose: 'input' }), 'validation_error')
    }
    grant(project(source.id))
    assert.throws(commit, { code: 'resource_forbidden' })
    await assertRejectsCode(resolve, 'resource_forbidden', 403)
    await assertRejectsCode(() => read(reference === secret ? 'workflow' : 'private'), 'resource_forbidden', 403)
  }
})

test('原生与外部上下文只统计可读项目与资料，归属项目撤权后不回退个人目录', async t => {
  const { plugins, source, home, conversation, grant } = await fixture(t)
  const cap = plugins.consumeCapability<ExternalAgentContextCapability>(HELMX_EXTERNAL_AGENT_CONTEXT_CAPABILITY_ID).find(p => p.pluginId === projects)!.impl
  async function contexts(c: typeof conversation) {
    const native = await plugins.runHook('before_turn', { conversation: c, messages: [], sections: [], inputs: [], tools: [] })
    const external = await cap.buildContext({ conversation: c, nodeId: 'local', cwd: '/', isTopLevel: true, readOnly: false,
      mcp: { connected: false, resolveActionTool: () => undefined } })
    return [native.action === 'transform' ? [...native.value.sections, ...(native.value.dynamicContext ?? [])] : [], external]
      .map(parts => parts.filter(p => p.id.startsWith('projects.')).map(p => p.text).join('\n'))
  }
  grant(project(DEFAULT_PROJECT_ID), project(source.id), definition('visible-flow'))
  for (const text of await contexts(home)) {
    assert.match(text, /Active projects \(1 total/)
    assert.match(text, /PublicProject/)
    assert.doesNotMatch(text, /RestrictedProject|Confidential/)
  }
  for (const text of await contexts(conversation)) {
    assert.match(text, /VisibleAlias/)
    assert.doesNotMatch(text, /Confidential|SecretAlias|HiddenFile|private.txt|more/)
  }
  grant(project(DEFAULT_PROJECT_ID))
  assert.deepEqual(await contexts(conversation), ['', ''])
})

test('文件授权同时绑定原始节点和所在目录，项目授权不继承到文件', async t => {
  const { dataDir, source, grant, read } = await fixture(t)
  writeFileSync(join(dataDir, 'private.txt'), 'FileBody')
  const node = { provider: 'core:nodes', kind: 'node', id: 'local' }
  for (const wrong of [{ nodeId: 'other', cwd: dataDir }, { nodeId: 'local', cwd: join(dataDir, 'other') }]) {
    grant(project(source.id), node, workspaceFileRef(wrong, 'private.txt'))
    await assertRejectsCode(() => read('file'), 'resource_forbidden', 403)
  }
  grant(project(source.id), node, workspaceFileRef({ nodeId: 'local', cwd: dataDir }, 'private.txt'))
  assert.match(JSON.stringify(await read('file')), /FileBody/)
})

test('项目资料等待引用解析期间撤权或移项往返均不交付旧结果', async t => {
  const { plugins, source, grant, resolver, conversationId, read } = await fixture(t)
  grant(project(source.id), definition('restricted-flow'))
  const provider = resolver(workflows)
  const original = provider.resolve.bind(provider)
  const resolve = vi.spyOn(provider, 'resolve')
  resolve.mockImplementationOnce(async input => {
    const result = await original(input)
    grant(project(source.id))
    return result
  })
  await assertRejectsCode(() => read('workflow'), 'resource_forbidden', 403)
  grant(project(source.id), definition('restricted-flow'))
  const entered = deferred(), release = deferred()
  resolve.mockImplementationOnce(async input => {
    const result = await original(input)
    entered.resolve()
    await release.promise
    return result
  })
  const pending = read('workflow')
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail('Missing resolver'))])
    for (const [fromProjectId, projectId] of [[source.id, DEFAULT_PROJECT_ID], [DEFAULT_PROJECT_ID, source.id]]) {
      await plugins.invokeAction(projects, 'move', { conversationId, fromProjectId, projectId })
    }
  } finally { release.resolve() }
  await assertRejectsCode(() => pending, 'resource_changed', 409)
})

async function noteFixture(t: TestContext) {
  const { kernel, dataDir } = await openMinimalRuntime([createProjectsPlugin(), createNotesPlugin()], { t })
  const { plugins, conversations } = kernel
  const notes = (id: string, input: object) => plugins.invokeAction(NOTES_PLUGIN_ID, id, input)
  await notes('create', { title: 'ConfidentialNote', folder: 'topics', content: 'HiddenBody' })
  const vault = (await notes('vaults', {}) as { vaults: NotesVaultInfo[] }).vaults[0]!
  const path = 'topics/ConfidentialNote.md'
  const [note, root] = noteResourceChain({ ...vault, vaultDir: vault.path }, path)
  const scope = { id: 'scope', kind: 'noteScope', name: 'ClassifiedScope', folder: 'topics', vault: vault.id, bindingId: vault.bindingId, nodeId: vault.nodeId, vaultPath: vault.path }
  const { id: projectId } = await plugins.invokeAction(projects, 'create', { name: 'Scoped', resources: [scope] }) as Project
  const conversation = await conversations.createConversation({ scope: { pluginId: projects, id: projectId } })
  const dir = join(dataDir, 'resource-access')
  function grant(...scopes: ResourceRef[]) {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'policy.json'), JSON.stringify({ version: 1, groups: [], subjects: [{
      id: `agent:${conversation.id}`, groups: [], grants: [project(projectId), { provider: 'core:nodes', kind: 'node', id: vault.nodeId },
        ...scopes].map(scope => ({ scope, role: 'Viewer' })),
    }] }))
  }
  const read = (resourceId: string, args = {}) => plugins.invokeAction(projects, 'read_resource', { projectId, resourceId, ...args }, { conversationId: conversation.id })
  const context = async () => JSON.stringify(await plugins.runHook('before_turn', { conversation, messages: [], sections: [], inputs: [], tools: [] }))
  const search = plugins.consumeCapability<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID).find(p => p.pluginId === projects)!.impl
  const find = (query: string) => search.search({ conversationId: conversation.id, query, limit: 1 }, signal)
  return { note, root, grant, find, read, context, projectId, path, notes, plugins }
}

test('单篇授权不会开放整库或目录，作用域搜索只向可见主体返回路径', async t => {
  const { note, root, grant, find, read, context, projectId, path } = await noteFixture(t)
  grant(note)
  assert.deepEqual(await find('ClassifiedScope'), [])
  assert.match(JSON.stringify(await read('scope', { path })), /HiddenBody/)
  await assertRejectsCode(() => read('scope'), 'resource_forbidden', 403)
  assert.doesNotMatch(await context(), /ClassifiedScope/)
  grant(root)
  assert.equal((await find('ClassifiedScope'))[0]?.id, projectId)
  assert.match(await context(), /ClassifiedScope/)
  assert.match(JSON.stringify(await read('scope', { query: 'HiddenBody' })), /ConfidentialNote.md/)
  grant()
  assert.doesNotMatch(await context(), /ClassifiedScope|topics/)
  await assertRejectsCode(() => read('scope', { path }), 'resource_forbidden', 403)
})

test('单篇笔记引用经 Notes 复核真实绑定，撤权后不再披露别名和正文', async t => {
  const { note, grant, find, read, context, projectId, notes, plugins } = await noteFixture(t)
  const { items } = await notes('complete_notes', { query: 'ConfidentialNote' }) as ComposerCompletionResult
  await plugins.invokeAction(projects, 'update', { projectId, resources: [
    { id: 'note', kind: 'reference', name: 'ClassifiedNote', reference: items[0]!.reference },
  ] })
  grant(note)
  assert.equal((await find('ClassifiedNote'))[0]?.id, projectId)
  assert.match(JSON.stringify(await read('note')), /HiddenBody/)
  assert.match(await context(), /ClassifiedNote/)
  grant()
  assert.deepEqual(await find('ClassifiedNote'), [])
  assert.doesNotMatch(await context(), /ClassifiedNote/)
  await assertRejectsCode(() => read('note'), 'resource_forbidden', 403)
})
