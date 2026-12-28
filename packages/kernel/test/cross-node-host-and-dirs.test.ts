import { isHelmxError } from './helpers/errors.js'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError, type HelmxHostCoreApi, type ModelTiersCapability, type NodeDirectoryListing } from '@helmx/protocol'
import { handleApi } from '@helmx/hub-http'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { makeFauxModels, useTempDir } from './helpers.js'
import { captureHostApi, makeTestPlugin } from './helpers/plugin-fixture.js'
import { openTestRuntime } from './helpers/runtime-fixture.js'

test('core:nodes.dirs: unrestricted Agent has full parity, while Profile.restrictToCwd enforces same-node & lexical/canonical cwd containment', async (t) => {
  const base = useTempDir(t, 'helmx-core-nodes-dirs-')
  const dataDir = path.join(base, 'data')
  const workspace = path.join(base, 'workspace')
  const subDir = path.join(workspace, 'sub')
  const outsideDir = path.join(base, 'outside')
  await Promise.all([mkdir(dataDir, { recursive: true }), mkdir(subDir, { recursive: true }), mkdir(outsideDir, { recursive: true })])
  await writeFile(path.join(subDir, 'hello.txt'), 'hi', 'utf8')
  await symlink(outsideDir, path.join(workspace, 'escape-link'))

  const runtime = await openTestRuntime(t, { dir: dataDir, cwd: workspace, useFaux: false, buildProvider: createPluginBuildProvider() })
  await runtime.profiles.save({ id: 'restricted-role', name: 'Restricted Role', restrictToCwd: true, cwd: workspace })
  await runtime.profiles.save({ id: 'open-role', name: 'Open Role', restrictToCwd: false, cwd: workspace })
  const restrictedConv = await runtime.conversations.createConversation({ profileId: 'restricted-role', cwd: workspace, nodeId: 'local' })
  const openConv = await runtime.conversations.createConversation({ profileId: 'open-role', cwd: workspace, nodeId: 'local' })

  // 1 & 2. Human & unrestricted conversation browse outsideDir freely
  const humanListing = (await runtime.plugins.invokeAction('core:nodes', 'dirs', { id: 'local', path: outsideDir })) as NodeDirectoryListing
  assert.equal(humanListing.nodeId, 'local')
  assert.equal(humanListing.path, outsideDir)
  assert.equal(((await runtime.plugins.invokeAction('core:nodes', 'dirs', { id: 'local', path: outsideDir }, { conversationId: openConv.id })) as NodeDirectoryListing).path, outsideDir)

  // 3. Restricted conversation allowed inside cwd & cwd/sub
  assert.equal(((await runtime.plugins.invokeAction('core:nodes', 'dirs', { id: 'local', path: workspace }, { conversationId: restrictedConv.id })) as NodeDirectoryListing).path, workspace)
  const insideSub = (await runtime.plugins.invokeAction('core:nodes', 'dirs', { id: 'local', path: subDir, includeFiles: true }, { conversationId: restrictedConv.id })) as NodeDirectoryListing
  assert.equal(insideSub.path, subDir)
  assert.ok(insideSub.entries.some((e) => e.name === 'hello.txt' && e.kind === 'file'))

  // 4. Restricted conversation blocked on outside/parent/root/home/symlink-escape/cross-node
  for (const blockedInput of [
    { id: 'local', path: outsideDir }, { id: 'local', path: base }, { id: 'local', path: path.parse(workspace).root },
    { id: 'local' }, { id: 'local', path: path.join(workspace, 'escape-link') }, { id: 'remote-node', path: workspace },
  ]) {
    await assert.rejects(
      () => runtime.plugins.invokeAction('core:nodes', 'dirs', blockedInput, { conversationId: restrictedConv.id }),
      isHelmxError('path_outside_workspace', 403),
    )
  }

  await writeFile(path.join(outsideDir, 'private.md'), 'outside')
  await runtime.profiles.save({ id: 'shared', resources: [
    { kind: 'file', nodeId: 'local', id: 'link', name: 'Linked', path: path.join(workspace, 'escape-link', 'private.md') },
  ] })
  await assert.rejects(runtime.plugins.invokeAction('core:profiles', 'read_resource', { id: 'shared', resourceId: 'link' }, {
    conversationId: restrictedConv.id,
  }), isHelmxError('path_escape', 403))

  // 5. HTTP route with process token scoped to restricted conversation still browses outsideDir
  const scopedHttp = await handleApi(
    new Request(`http://hub/api/nodes/local/dirs?path=${encodeURIComponent(outsideDir)}`),
    runtime, undefined, { authKind: 'process', processScope: { nodeId: 'local', conversationId: restrictedConv.id } },
  )
  assert.equal(scopedHttp.status, 200)
  assert.equal(((await scopedHttp.json()) as NodeDirectoryListing).path, outsideDir)
})

test('ctx.host cross-node FS, tree scan, target lock, and readOnlyGitHistory work end-to-end and enforce plugin epoch', async (t) => {
  const base = useTempDir(t, 'helmx-host-cross-node-')
  const dataDir = path.join(base, 'data')
  const repoDir = path.join(base, 'repo')
  await Promise.all([mkdir(dataDir, { recursive: true }), mkdir(repoDir, { recursive: true })])

  const runtime = await openTestRuntime(t, { dir: dataDir, cwd: repoDir, useFaux: false, buildProvider: createPluginBuildProvider() })
  const host = await captureHostApi(runtime.plugins, 'test:cross-node-fs')

  const fs = host.scopedFs({ nodeId: 'local', rootPath: repoDir })
  const created = await fs.createExclusive('notes/demo.md', '# v1\n', { mkdirParents: true })
  assert.equal(created.sha256.length, 64)

  // updateTextCas tracks live tasks (blocks disable 409)
  let enter!: () => void
  const entered = new Promise<void>((r) => { enter = r })
  let release!: () => void
  const gate = new Promise<void>((r) => { release = r })
  const inFlight = fs.updateTextCas('notes/demo.md', async ({ content }) => { enter(); await gate; return `${content}line-2\n` }, { expectedSha256: created.sha256 })
  await entered
  await assert.rejects(() => runtime.plugins.disable('test:cross-node-fs'), isHelmxError('plugin_has_live_tasks', 409))
  release()
  const updated = await inFlight
  assert.equal(updated.changed, true)
  assert.equal(updated.content, '# v1\nline-2\n')

  const edited = await fs.editText('notes/demo.md', [{ oldText: 'line-2', newText: 'line-2-edited' }], { expectedSha256: updated.sha256 })
  assert.equal(edited.changed, true)
  assert.equal(edited.totalReplacements, 1)
  assert.equal(edited.content, '# v1\nline-2-edited\n')

  assert.deepEqual((await host.scanNodeTree('local', repoDir, { extensions: ['.md'] })).entries.map((e) => e.relPath), ['notes/demo.md'])
  assert.equal(await host.withTargetLock({ nodeId: 'local', path: repoDir }, async () => 'locked-ok'), 'locked-ok')

  assert.equal((await host.readOnlyGitHistory.initRepo('local', repoDir)).initialized, true)
  execFileSync('git', ['add', 'notes/demo.md'], { cwd: repoDir })
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-m', 'init demo'], { cwd: repoDir })
  const [commit] = (await host.readOnlyGitHistory.listFileHistory('local', repoDir, 'notes/demo.md')).entries
  assert.ok(commit)
  assert.equal((await host.readOnlyGitHistory.readFileRevision('local', repoDir, 'notes/demo.md', commit.rev)).content, '# v1\nline-2-edited\n')

  // Disabling plugin invalidates stale handles (epoch guard)
  await runtime.plugins.disable('test:cross-node-fs')
  for (const op of [
    () => fs.readText('notes/demo.md'),
    () => fs.updateTextCas('notes/demo.md', ({ content }) => content),
    () => fs.editText('notes/demo.md', [{ oldText: '# v1', newText: '# v2' }]),
    () => host.scanNodeTree('local', repoDir),
    () => host.readOnlyGitHistory.detectRepo('local', repoDir),
  ]) {
    await assert.rejects(async () => op(), (e: unknown) => e instanceof HelmxError && e.status === 409)
  }
})

test('ctx.host.completeText: stateless completion (explicit model, global defaultModel, and 409 when unconfigured)', async (t) => {
  const { models, faux } = makeFauxModels()
  const runtime = await openTestRuntime(t, { prefix: 'helmx-stateless-complete-', models, buildProvider: createPluginBuildProvider() })
  const hostApi = await captureHostApi(runtime.plugins, 'test:stateless-complete')

  await assert.rejects(
    () => hostApi.completeText({ systemPrompt: 'Rewrite cleanly.', text: 'draft text' }),
    isHelmxError('model_not_configured', 409),
  )

  faux.setResponses([fauxAssistantMessage('rewritten via explicit model')])
  assert.equal(await hostApi.completeText({ model: 'faux/faux-1', systemPrompt: 'Rewrite cleanly.', text: 'draft text' }), 'rewritten via explicit model')

  await runtime.models.setDefaultModel('faux/faux-1')
  faux.setResponses([fauxAssistantMessage('rewritten via defaultModel')])
  assert.equal(await hostApi.completeText({ systemPrompt: 'Rewrite cleanly.', text: 'draft text' }), 'rewritten via defaultModel')
})

test('ctx.host.completeText resolves requested thinking effort before calling the provider', async (t) => {
  const { models, faux } = makeFauxModels({ models: [{ id: 'faux-1', reasoning: true }, { id: 'plain' }] })
  const runtime = await openTestRuntime(t, { models, model: 'faux/faux-1' })
  const hostApi = await captureHostApi(runtime.plugins, 'test:completion-thinking')
  await runtime.plugins.register(makeTestPlugin('test:completion-tiers', (ctx) => {
    ctx.provide<ModelTiersCapability>('helmx.model-tiers', {
      getTiers: () => ({ completion: { model: 'faux/faux-1', thinkingLevel: 'medium' } }),
    })
  }))
  const profile = await runtime.profiles.get('assistant')
  assert.ok(profile)
  await runtime.profiles.save({ ...profile, model: 'tier/completion', thinkingLevel: 'minimal' })
  const conversation = await runtime.conversations.createConversation()

  type Completion = Parameters<HelmxHostCoreApi['completeText']>[0]
  const complete = async (options: Partial<Completion>, expected: string | undefined) => {
    const seen: Array<string | undefined> = []
    faux.setResponses([(_context, request) => {
      seen.push(request?.reasoning)
      return fauxAssistantMessage('Completed')
    }])
    assert.equal(await hostApi.completeText({ systemPrompt: 'Rewrite cleanly.', text: 'draft text', ...options }), 'Completed')
    assert.deepEqual(seen, [expected])
  }

  await complete({ thinkingLevel: 'default' }, undefined)
  await runtime.models.setDefaultModel(undefined, 'low')
  await complete({ thinkingLevel: 'default' }, 'low')
  await complete({ thinkingLevel: 'default', conversationId: conversation.id, model: 'faux/faux-1' }, 'minimal')
  await runtime.models.setModelThinkingDefault('faux/faux-1', 'high')
  await complete({ thinkingLevel: 'default' }, 'high')
  await complete({ thinkingLevel: 'default', model: 'tier/completion' }, 'medium')
  await complete({ thinkingLevel: 'default', conversationId: conversation.id }, 'medium')
  await complete({ thinkingLevel: 'low', model: 'tier/completion' }, 'low')
  await complete({ thinkingLevel: 'max', model: 'tier/completion' }, 'high')
  await complete({ thinkingLevel: 'off', model: 'tier/completion' }, undefined)
  await complete({ thinkingLevel: 'high', model: 'faux/plain' }, undefined)
  await complete({ conversationId: conversation.id }, undefined)
  await complete({ model: 'tier/completion' }, undefined)
})
