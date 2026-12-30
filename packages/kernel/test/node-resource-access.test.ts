import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT as context } from '@earendil-works/chord/context'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { startHub } from '@helmx/hub-http'
import { createNodeDaemon } from '@helmx/node'
import { test } from 'vitest'
import { rejectsCode, throwsCode } from './helpers/errors.js'
import { captureHostApi, makeTestPlugin } from './helpers/plugin-fixture.js'
import { openTestRuntimeCtx } from './helpers/runtime-fixture.js'
import { makeMockToolApi } from './helpers/tool-fixture.js'

function policy(dir: string, role: 'None' | 'Viewer' | 'Editor', id = 'agent:1', nodeId = 'local') {
  const root = join(dir, 'resource-access')
  mkdirSync(root, { recursive: true })
  const scope = { provider: 'core:nodes', kind: 'node', id: nodeId }
  writeFileSync(join(root, 'next'), JSON.stringify({ version: 1, groups: [], subjects: [{ id, groups: [], grants: [{ scope, role }] }] }))
  renameSync(join(root, 'next'), join(root, 'policy.json'))
}

test('installed native tools use live node grants even with an SDK-provided environment', async t => {
  const { runtime, dir } = await openTestRuntimeCtx(t)
  const api = makeMockToolApi(dir, 1)
  Object.assign(api, { env: runtime.envFabric.envForTarget({ nodeId: 'local', cwd: dir, conversationId: 1 }) })
  const invoke = async (name: string, args: object) => {
    const tool = runtime.registry.snapshot().tools().find(entry => entry.tool.name === name)?.tool
    assert.ok(tool)
    return tool.execute(args, api, context)
  }
  const path = 'fixture.txt'
  const file = join(dir, path)
  const edit = { path, oldText: 'initial', newText: 'edited' }
  writeFileSync(file, 'initial')
  policy(dir, 'Viewer')
  assert.match(JSON.stringify((await invoke('read', { path })).output), /initial/)
  for (const [name, args] of [
    ['write', { path: 'nested/forbidden', content: 'forbidden' }], ['edit', edit], ['bash', { command: 'echo bad > shell.txt' }],
  ] as const) {
    const result = await invoke(name, args)
    assert.equal(result.isError, true, name)
    assert.match(JSON.stringify(result.output), /resource_forbidden/)
  }
  assert.equal(existsSync(join(dir, 'nested')), false)
  assert.equal(existsSync(join(dir, 'shell.txt')), false)
  assert.equal(readFileSync(file, 'utf8'), 'initial')
  policy(dir, 'None')
  for (const name of ['read', 'register_artifact']) {
    const result = await invoke(name, { path })
    assert.equal(result.isError, true)
    assert.doesNotMatch(JSON.stringify(result), /initial/)
  }
  policy(dir, 'Editor')
  assert.equal((await invoke('edit', edit)).isError, undefined)
  assert.equal(readFileSync(file, 'utf8'), 'edited')
  await invoke('write', { path, content: 'written' })
  assert.equal(readFileSync(file, 'utf8'), 'written')
  await invoke('bash', { command: 'echo allowed > shell.txt' })
  assert.equal(readFileSync(join(dir, 'shell.txt'), 'utf8').trim(), 'allowed')
  Object.assign(api, { env: runtime.envFabric.envForTarget({ nodeId: 'stale', cwd: dir, conversationId: 1 }) })
  for (const [name, args] of [['write', { path, content: 'stale' }], ['bash', { command: 'echo stale' }]] as const) {
    const result = await invoke(name, args)
    assert.equal(result.isError, true)
    assert.match(JSON.stringify(result.output), /no longer matches/)
  }
})

test('node commands and gates enforce both the invocation and the bound agent without losing offline errors', async t => {
  const { runtime, dir } = await openTestRuntimeCtx(t)
  const req = { conversationId: 1, command: [process.execPath, '-e', 'console.log("ok")'] }
  policy(dir, 'Viewer')
  await rejectsCode(runtime.nodes.execEnv(req), 'resource_forbidden', 403)
  await rejectsCode(runtime.agentSpawn.runGate('echo gate', { conversationId: 1 }), 'resource_forbidden', 403)
  await rejectsCode(runtime.plugins.withInvocation({ surface: 'tool' }, 1, () => runtime.nodes.execEnv({ ...req, conversationId: undefined })), 'resource_forbidden', 403)
  assert.equal(runtime.nodes.activeExecCount('local'), 0)
  policy(dir, 'Editor')
  await rejectsCode(runtime.nodes.execEnv({ ...req, nodeId: 'offline', cwd: '/work' }), 'node_offline', 409)
  assert.equal((await runtime.nodes.execEnv(req)).output.trim(), 'ok')
  assert.equal((await runtime.agentSpawn.runGate('echo gate', { conversationId: 1 })).ok, true)
  policy(dir, 'None', 'user:owner')
  await rejectsCode(runtime.plugins.withInvocation({ surface: 'http' }, undefined, () => runtime.nodes.execEnv(req)), 'resource_forbidden', 403)
})

test('explicit remote commands and hook-retargeted spawns use the actual node, not the local grant', async t => {
  const { runtime, dir, faux } = await openTestRuntimeCtx(t)
  const hub = await startHub({ kernel: runtime as never, port: 0 })
  t.onTestFinished(() => hub.close())
  const nodeId = 'worker-node'
  const { token } = await runtime.nodes.issueNodeToken(nodeId)
  const daemon = await createNodeDaemon({ hubUrl: hub.url, identity: { nodeId, token }, dataDir: join(dir, 'daemon'), log() {} })
  t.onTestFinished(() => daemon.close())
  assert.ok(await daemon.waitUntilRegistered())
  const command = [process.execPath, '-e', 'console.log(process.env.HELMX_NODE_ID)']
  const req = { nodeId, command, conversationId: 1, cwd: dir }
  policy(dir, 'Editor')
  await rejectsCode(runtime.nodes.execEnv(req), 'resource_forbidden', 403)
  await runtime.plugins.register(makeTestPlugin('test:redirect', ctx => {
    ctx.hook.onAgentSpawn(request => ({ action: 'transform', value: { ...request, nodeId, cwd: dir } }))
  }), { enabled: true })
  await rejectsCode(runtime.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: 'work' }), 'resource_forbidden', 403)
  assert.equal(faux.state.callCount, 0)
  assert.equal(runtime.conversations.listConversations().length, 1)
  policy(dir, 'Editor', 'agent:1', nodeId)
  assert.equal((await runtime.nodes.execEnv(req)).output.trim(), nodeId)
  await rejectsCode(runtime.nodes.execEnv({ ...req, nodeId: 'local' }), 'resource_forbidden', 403)
})

test('retained host handles enforce both their original delegation and the current caller on every operation', async t => {
  const { runtime, dir } = await openTestRuntimeCtx(t)
  const host = await captureHostApi(runtime.plugins, 'test:node-policy')
  const file = join(dir, 'file.txt')
  const acquire = () => ({ env: host.executionEnv('local', dir), fs: host.scopedFs({ nodeId: 'local', rootPath: dir }) })
  const { env, fs } = runtime.plugins.withInvocation({ surface: 'tool' }, 1, acquire)
  const outside = acquire()
  policy(dir, 'Editor')
  await fs.createExclusive('file.txt', 'before')
  await rejectsCode(fs.updateTextCas('file.txt', async () => {
    policy(dir, 'Viewer')
    return 'changed'
  }), 'resource_forbidden', 403)
  assert.equal((await fs.readText('file.txt')).content, 'before')
  assert.equal((await env.readTextFile(file, context)).ok, true)
  await rejectsCode(fs.removeFile('file.txt'), 'resource_forbidden', 403)
  await rejectsCode(async () => env.writeFile(file, 'bad', context), 'resource_forbidden', 403)
  await rejectsCode(async () => env.exec('echo bad > file.txt', undefined, context), 'resource_forbidden', 403)
  await rejectsCode(runtime.plugins.withInvocation({ surface: 'tool' }, 1, () => outside.fs.removeFile('file.txt')), 'resource_forbidden', 403)
  assert.equal(readFileSync(file, 'utf8'), 'before')
  policy(dir, 'None')
  await rejectsCode(fs.readText('file.txt'), 'resource_forbidden', 403)
  policy(dir, 'Viewer', 'plugin:test:node-policy')
  await rejectsCode(host.execEnv({ command: 'echo bad' }), 'resource_forbidden', 403)
  await rejectsCode(host.runGate('echo bad'), 'resource_forbidden', 403)
  await rejectsCode(host.openPipeProcess('local', { command: process.execPath, args: ['--version'], cwd: dir }), 'resource_forbidden', 403)
  await rejectsCode(host.readOnlyGitHistory.initRepo('local', dir), 'resource_forbidden', 403)
  await rejectsCode(host.atomicWriteFile(file, 'bad'), 'resource_forbidden', 403)
  policy(dir, 'Editor', 'plugin:test:node-policy')
  await rejectsCode(runtime.plugins.withInvocation({ surface: 'http', intent: 'query' }, undefined, () => outside.fs.removeFile('file.txt')), 'action_not_read_only', 403)
  assert.equal((await host.execEnv({ command: 'echo ok' })).ok, true)
  policy(dir, 'None', 'plugin:test:node-policy')
  throwsCode(acquire, 'resource_forbidden', 403)
})

test('spawn checks the parent before hooks and checks again on native create, resume and reattach', async t => {
  const { runtime, dir, faux } = await openTestRuntimeCtx(t)
  const spawn = { parentConversationId: 1, prompt: 'work', agentId: 'worker' }
  let hookCalls = 0, revoke = false
  await runtime.plugins.register(makeTestPlugin('test:spawn-policy', ctx => {
    ctx.hook.onAgentSpawn(() => {
      hookCalls++
      if (revoke) policy(dir, 'Viewer')
      return { action: 'continue' }
    })
  }), { enabled: true })
  policy(dir, 'Viewer')
  await rejectsCode(runtime.agentSpawn.spawnAgent(spawn), 'resource_forbidden', 403)
  assert.equal(hookCalls, 0)
  policy(dir, 'Editor')
  revoke = true
  await rejectsCode(runtime.agentSpawn.spawnAgent(spawn), 'resource_forbidden', 403)
  assert.equal(runtime.conversations.listConversations().length, 1)
  assert.equal(faux.state.callCount, 0)
  revoke = false
  policy(dir, 'Editor')
  faux.setResponses([fauxAssistantMessage('done')])
  let childId: number | undefined
  assert.equal(await runtime.agentSpawn.spawnAgent({ ...spawn, onResolved: info => { childId = info.conversationId } }), 'done')
  assert.ok(childId)
  const host = await captureHostApi(runtime.plugins, 'test:spawn-caller')
  policy(dir, 'Viewer', 'plugin:test:spawn-caller')
  await rejectsCode(host.spawnAgent({ ...spawn, resume: 'worker' }), 'resource_forbidden', 403)
  await rejectsCode(host.spawnAgent(spawn), 'resource_forbidden', 403)
  policy(dir, 'Viewer', `agent:${childId}`)
  await rejectsCode(runtime.agentSpawn.spawnAgent({ ...spawn, resume: 'worker' }), 'resource_forbidden', 403)
  await rejectsCode(runtime.agentSpawn.spawnAgent({ ...spawn, reattach: { conversationId: childId }, requestId: 'retry' }), 'resource_forbidden', 403)
  assert.equal(faux.state.callCount, 1)
})
