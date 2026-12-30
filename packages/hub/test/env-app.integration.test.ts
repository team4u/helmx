/**
 * 跨节点真实守护进程（createNodeDaemon + startHub + assembleHub）端到端集成测试。
 */
import { fauxToolMsg as tc } from '@helmx/kernel/testing'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { createProjectsPlugin, PROJECTS_PLUGIN_ID } from '@helmx/plugins/projects'
import { createWorkflowPlugin } from '@helmx/plugins/workflow'
import { createWorktreePlugin } from '@helmx/plugins/worktree'
import { initGitRepo } from '@helmx/test-kit/git'
import { PROCESS_SCAN_SUPPORTED, cleanupAllowingUnverifiedUsage } from '@helmx/test-kit/node'
import assert from 'node:assert/strict'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import { afterAll, beforeAll, test } from 'vitest'
import { runCli } from '../../cli/src/index.js'
import { createNodeDaemon, readNodeIdentity, runNodeCli, type NodeDaemon } from '../../node/src/index.js'
import { cleanupDir, makeTempDir, openHubTestEnv, runTurn, waitFor } from './helpers/hub-test-env.js'

const eventually = (check: () => Promise<boolean> | boolean, message: string) => waitFor(check, { timeoutMs: 5_000, intervalMs: 20, message })

let env: Awaited<ReturnType<typeof openNodeTestEnv>>

async function openNodeTestEnv() {
  const root = await makeTempDir('helmx-node-app-')
  const [hubDir, nodeDir, remoteCwd] = [join(root, 'hub'), join(root, 'node'), join(root, 'remote-workspace')]
  await Promise.all([mkdir(hubDir, { recursive: true }), mkdir(nodeDir, { recursive: true }), mkdir(remoteCwd, { recursive: true })])

  const hubEnv = await openHubTestEnv({
    transport: 'http', dataDir: hubDir, cwd: hubDir, swallowCloseError: true,
    builtinFactories: [createProjectsPlugin, createWorkflowPlugin, createWorktreePlugin],
  })
  const cliEnv = { HELMX_HUB_URL: hubEnv.hubUrl, HELMX_TOKEN: hubEnv.token, HELMX_DATA_DIR: join(root, 'client') }
  const cli = async (args: string[]) => {
    let out = '', err = ''
    const code = await runCli(args, { env: cliEnv, stdout: (t) => { out += t }, stderr: (t) => { err += t } })
    return { code, out, err }
  }

  const issued = await cli(['nodes', 'issue', 'integration-node', '--json'])
  assert.equal(issued.code, 0, issued.err)
  const { token: nodeToken } = JSON.parse(issued.out) as { token: string }
  assert.ok(nodeToken.startsWith('integration-node:'))

  let daemon: NodeDaemon | undefined
  const connect = async () => {
    daemon = await createNodeDaemon({
      hubUrl: hubEnv.hubUrl, identity: { nodeId: 'integration-node', token: nodeToken }, dataDir: nodeDir,
      envServer: { shellEnv: { HELMX_NODE_TEST_ORIGIN: 'remote-executor', PATH: `${join(hubDir, 'bin')}${delimiter}${process.env.PATH ?? ''}` } },
      reconnectBaseDelayMs: 50, log: () => undefined,
    })
    assert.equal(await daemon.waitUntilRegistered(5_000), true)
    return daemon
  }
  await connect()

  return {
    hubDir, nodeDir, remoteCwd, hubEnv, nodeToken,
    get daemon() { return daemon! }, connect, cli,
    exec: (body: unknown, signal?: AbortSignal) => hubEnv.request('POST', '/api/env/exec', body, { signal }),
    async close() { try { await daemon?.close() } finally { try { await hubEnv.close() } finally { await cleanupDir(root) } } },
  }
}

beforeAll(async () => { env = await openNodeTestEnv() })
afterAll(async () => { await env?.close() })

test('设备准备身份后通过会话 Action 入网，重试不轮换令牌或断开已连接的节点', async () => {
  const { kernel, hubUrl } = env.hubEnv
  const device = join(env.nodeDir, 'prepared')
  const nodeId = 'prepared-device'
  const prepare = async (target = nodeId, url = hubUrl) => {
    let out = '', err = ''
    const code = await runNodeCli(['prepare', target, '--hub', url, '--data-dir', device, '--json'], {
      out: text => { out += text }, err: text => { err += text },
    })
    if (code !== 0) throw new Error(err)
    return JSON.parse(out) as { nodeId: string; tokenDigest: string }
  }
  const input = await prepare()
  assert.deepEqual(Object.keys(input).sort(), ['nodeId', 'tokenDigest'])
  await assert.rejects(prepare('other-device'), /already bound/)
  await assert.rejects(prepare(nodeId, 'https://different.invalid'), /different Hub/)
  assert.deepEqual(await prepare(), input)
  const identity = await readNodeIdentity(device)
  assert.ok(identity && identity.hubUrl === hubUrl && !JSON.stringify(input).includes(identity.token))
  const issue = () => kernel.plugins.invokeAction('core:nodes', 'issue', input, { conversationId: 1 }, { surface: 'run_action' })
  assert.deepEqual(await issue(), { nodeId, changed: true })
  const daemon = await createNodeDaemon({ hubUrl, identity, dataDir: device, log: () => undefined })
  try {
    assert.ok(await daemon.waitUntilRegistered(5000))
    assert.deepEqual(await issue(), { nodeId, changed: false })
    assert.ok(kernel.envFabric.isOnline(nodeId))
    assert.ok(!(await readFile(join(env.hubDir, 'config.json'), 'utf8')).includes(identity.token))
  } finally {
    await daemon.close()
    await kernel.nodes.removeNode(nodeId)
  }
})

test('角色从本地会话按需读取远端文件，节点断开后同一路径明确失败', async () => {
  const id = 'linked-reader'
  const nodeId = 'integration-node'
  const path = join(env.remoteCwd, 'linked.md')
  await writeFile(path, 'Remote guide\nSecond line')
  const resources = [
    { id: 'guide', name: 'Guide', kind: 'file', nodeId, path },
  ]
  const created = await env.cli(['profiles', 'create', id, '--resources', JSON.stringify(resources), '--json'])
  assert.equal(created.code, 0, created.err)
  const { kernel } = env.hubEnv
  const conversation = await kernel.conversations.createConversation({ profileId: id })
  const read = () => env.cli(['profiles', 'read-resource', id, 'guide', '--conversation', String(conversation.id), '--limit', '1', '--json'])
  const first = await read()
  assert.equal(first.code, 0, first.err)
  assert.deepEqual(JSON.parse(first.out), { content: 'Remote guide', nextOffset: 2, totalLines: 2, truncated: true })
  await env.daemon.close()
  try {
    await eventually(() => !kernel.envFabric.isOnline(nodeId), 'remote disconnect')
    const disconnected = await read()
    assert.notEqual(disconnected.code, 0)
    assert.equal(JSON.parse(disconnected.err).error.code, 'node_offline')
  } finally { await env.connect() }
  const after = kernel.conversations.getConversation(conversation.id)
  assert.deepEqual([after.nodeId, after.cwd], ['local', env.hubDir])
})

test('跨节点后台原生 subagent：真实 WS 节点分配 worktree、执行远端 gate、CLI 清理受管 worktree', async () => {
  const repoDir = join(env.remoteCwd, 'wt-repo')
  await mkdir(repoDir, { recursive: true })
  initGitRepo(repoDir, { 'base.txt': 'base' })

  const { kernel } = env.hubEnv
  const parent = await kernel.conversations.createConversation({ nodeId: 'integration-node', cwd: repoDir })
  await runTurn(env.hubEnv, parent.id, 'dispatch bg isolated subagent', [
    tc('subagent', { prompt: 'remote verify', background: true, isolation: 'worktree', gate: 'test "$HELMX_NODE_TEST_ORIGIN" = remote-executor && printf "$HELMX_NODE_TEST_ORIGIN" > remote-proof.txt' }),
    ...Array.from({ length: 4 }, () => fauxAssistantMessage('remote task result')),
  ])
  const detail = await kernel.conversations.getConversationDetail(parent.id, { limit: 50 })
  const runId = /runId\\?":\\?"(wf_[0-9a-f]+)/.exec(JSON.stringify(detail))![1]!
  const child = kernel.conversations.listConversations().find((c) => c.parentConversationId === parent.id)!
  assert.equal(child.nodeId, 'integration-node')

  const inspectRun = () => kernel.plugins.invokeAction('builtin:workflow', 'inspect', { runId }) as Promise<{ run: { status: string } }>
  await waitFor(async () => (await inspectRun()).run.status !== 'running', { timeoutMs: 10_000, intervalMs: 20 })
  assert.equal((await inspectRun()).run.status, 'completed')

  const subMsg = detail.entries
    .filter((e) => e.kind === 'pi.tool-result').flatMap((e) => (Array.isArray(e.model) ? e.model : []) as Array<{ toolName?: string; content?: Array<{ text?: string }>; details?: { execution?: { worktree?: { id?: string } } } }>)
    .find((m) => m.toolName === 'subagent')!
  const wtId = (JSON.parse(subMsg.content?.[0]?.text ?? '{}') as { execution?: { worktree?: { id?: string } } }).execution?.worktree?.id!
  assert.ok(wtId.startsWith('integration-node:') && subMsg.details?.execution?.worktree?.id === wtId)
  const wtPath = wtId.slice('integration-node:'.length)
  assert.equal(child.cwd, wtPath)
  assert.equal(await readFile(join(wtPath, 'remote-proof.txt'), 'utf8'), 'remote-executor')

  const dirty = await env.cli(['worktrees', 'cleanup', '--worktree-id', wtId, '--json'])
  assert.ok(dirty.code !== 0 && JSON.parse(dirty.err).error.code === 'worktree_dirty')

  const forceArgs = ['worktrees', 'cleanup', '--worktree-id', wtId, '--force', '--json']
  if (!PROCESS_SCAN_SUPPORTED) {
    const fc = await env.cli(forceArgs)
    const err = JSON.parse(fc.err).error as { code: string; details?: { nodeId?: string; platform?: string } }
    assert.deepEqual([fc.code !== 0, err.code, err.details?.nodeId, err.details?.platform], [true, 'worktree_usage_unverifiable', 'integration-node', process.platform])
  }
  const cleaned = await env.cli(PROCESS_SCAN_SUPPORTED ? forceArgs : [...forceArgs, '--allow-unverified-usage'])
  assert.equal(cleaned.code, 0, cleaned.err)
  const out = JSON.parse(cleaned.out)
  assert.deepEqual([out.nodeId, out.removed, out.processUsage], ['integration-node', true, PROCESS_SCAN_SUPPORTED ? 'verified' : 'unverified'])
  await assert.rejects(access(wtPath), { code: 'ENOENT' })
})

test('HTTP /api/env/exec 参数边界校验与本机受管 Shell helmx 包装器入口', async () => {
  for (const body of [{ command: [] }, { command: '   ' }, { command: 'true', nodeId: '--bad' }, { command: 'true', timeoutMs: 1_800_001 }, { command: 'true', env: { 'BAD-NAME': 'v' } }]) {
    const res = await env.exec(body)
    assert.deepEqual([res.status, ((await res.json()) as { error: { code: string } }).error.code], [400, 'validation_error'])
  }
  assert.match(await readFile(join(env.hubDir, 'bin', 'helmx'), 'utf8'), /packages[\\/]cli[\\/]src[\\/]index\.ts/)
  assert.equal(env.hubEnv.kernel.nodes.cliBinDir, join(env.hubDir, 'bin'))
  const res = await env.exec({ nodeId: 'local', cwd: env.hubDir, conversationId: 1, command: 'helmx status --json' })
  assert.equal(res.status, 200)
  const body = (await res.json()) as { ok: boolean; output: string }
  assert.ok(body.ok && JSON.parse(body.output).authenticated === true)
})

test('节点全链路贯通：CLI、真实模型工具、Gate 与 Profile 子代理均在绑定节点执行', async () => {
  const wsDir = join(env.remoteCwd, 'tools-ws')
  await mkdir(wsDir, { recursive: true })
  const { kernel } = env.hubEnv

  const listed = await env.cli(['nodes', 'list', '--json'])
  assert.ok(listed.code === 0 && JSON.parse(listed.out).some((n: { id: string; online: boolean }) => n.id === 'integration-node' && n.online))

  const snap = kernel.events.currentSnapshot()
  assert.ok(snap.nodes?.some((n) => n.id === 'integration-node' && n.online) && !JSON.stringify(snap).includes(env.nodeToken))

  const nodeFrames: unknown[] = []
  const off = kernel.events.subscribe((f) => { if (f.event.type === 'node.changed') nodeFrames.push(f) })
  await env.daemon.close()
  await eventually(() => nodeFrames.length > 0, 'disconnect node.changed')
  await env.connect()
  await eventually(() => nodeFrames.length >= 2, 'reconnect node.changed')
  off()
  assert.equal(JSON.stringify(nodeFrames).includes(env.nodeToken), false)

  const conv = await kernel.conversations.createConversation({ nodeId: 'integration-node', cwd: wsDir })
  await runTurn(env.hubEnv, conv.id, 'edit and query hub', [
    tc('write', { path: 'proof.txt', content: 'first' }),
    tc('edit', { path: 'proof.txt', oldText: 'first', newText: 'second' }),
    tc('read', { path: 'proof.txt' }),
    tc('bash', { command: 'helmx status --json' }),
    fauxAssistantMessage('done'),
  ])
  assert.equal(await readFile(join(wsDir, 'proof.txt'), 'utf8'), 'second')
  const detail = await kernel.conversations.getConversationDetail(conv.id)
  assert.equal(JSON.stringify(detail).includes(env.nodeToken), false)
  const toolRes = JSON.stringify(detail.entries.filter((e) => e.kind === 'pi.tool-result'))
  assert.doesNotMatch(toolRes, /"isError":true/)
  assert.match(toolRes, /authenticated/)

  assert.equal((await kernel.agentSpawn.runGate('test "$HELMX_NODE_TEST_ORIGIN" = remote-executor', { conversationId: conv.id, cwd: wsDir })).ok, true)

  const execRes = await env.cli(['env', 'exec', '--node', 'integration-node', '--cwd', wsDir, '--json', '--', process.execPath, '-e', 'process.stdout.write(JSON.stringify({origin:process.env.HELMX_NODE_TEST_ORIGIN,dataDir:process.env.HELMX_DATA_DIR,hubUrl:process.env.HELMX_HUB_URL}))'])
  assert.equal(execRes.code, 0, execRes.err)
  assert.deepEqual(JSON.parse(JSON.parse(execRes.out).output), { origin: 'remote-executor', dataDir: env.nodeDir, hubUrl: env.hubEnv.hubUrl })

  await kernel.profiles.save({ id: 'node-expert' })
  const project = await kernel.plugins.invokeAction(PROJECTS_PLUGIN_ID, 'create', {
    name: 'Node workspace', defaultProfileId: 'node-expert', defaultWorkspaceId: 'remote',
    resources: [{ id: 'remote', name: 'Remote', kind: 'workspace', nodeId: 'integration-node', cwd: wsDir }],
  }) as { id: string }
  const created = await env.cli(['conversations', 'create', '--project', project.id, '--json'])
  assert.equal(created.code, 0, created.err)
  const profConv = kernel.conversations.getConversation(JSON.parse(created.out).id)
  assert.deepEqual([profConv.profileId, profConv.nodeId, profConv.cwd], ['node-expert', 'integration-node', wsDir])

  env.hubEnv.faux.setResponses([fauxAssistantMessage('done')])
  let childId: number | undefined
  await kernel.agentSpawn.spawnAgent({
    parentConversationId: profConv.id, agentType: 'assistant', prompt: 'node task',
    gate: 'test "$HELMX_NODE_TEST_ORIGIN" = remote-executor && printf gate >> native-gate',
    onResolved: (i) => { childId = i.conversationId },
  })
  assert.equal(kernel.conversations.getConversation(childId!).nodeId, 'integration-node')
  assert.equal(await readFile(join(wsDir, 'native-gate'), 'utf8'), 'gate')
})

test('流式执行与跨节点取消：实时输出、跨 chunk 机密脱敏及 HTTP abort 终止远端子进程树', async () => {
  const streamDir = join(env.remoteCwd, 'stream-ws')
  await mkdir(streamDir, { recursive: true })
  const { kernel } = env.hubEnv

  const liveRes = await env.exec({ nodeId: 'integration-node', cwd: streamDir, stream: true, command: [process.execPath, '-e', 'process.stdout.write("progress\\n"); setTimeout(() => process.stdout.write("finished"), 5000)'] })
  const reader = liveRes.body!.getReader()
  const firstChunk = new TextDecoder().decode((await reader.read()).value)
  assert.match(firstChunk, /progress/)
  assert.doesNotMatch(firstChunk, /finished|"type":"exit"/)
  await reader.cancel()

  const conv = await kernel.conversations.createConversation({ nodeId: 'integration-node', cwd: streamDir })
  const secret = 'node-secret-across-chunks-7b0139'
  kernel.stash.addRedaction(secret)
  const redRes = await env.exec({
    conversationId: conv.id, stream: true,
    command: [process.execPath, '-e', `process.stdout.write(${JSON.stringify(secret.slice(0, 13))}); setTimeout(() => process.stdout.write(${JSON.stringify(secret.slice(13))}), 50)`],
  })
  assert.ok(redRes.status === 200 && /application\/x-ndjson/.test(redRes.headers.get('content-type') ?? ''))
  const frames = (await redRes.text()).trim().split('\n').map((l) => JSON.parse(l))
  assert.deepEqual([frames.at(-1).type, frames.at(-1).ok], ['exit', true])
  const text = frames.filter((f) => f.type === 'output').map((f) => f.text).join('')
  assert.ok(!text.includes(secret) && !text.includes(secret.slice(0, 13)) && /\[REDACTED\]/.test(text))

  const stored = await readFile(join(env.hubDir, 'state.sqlite'))
  assert.ok(!stored.includes(Buffer.from(secret)) && !stored.includes(Buffer.from(env.nodeToken)))

  const ac = new AbortController()
  const childProg = 'setInterval(() => require("node:fs").appendFileSync("child-heartbeat", "x"), 20)'
  const prog = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(childProg)}], { stdio: ['ignore', 'inherit', 'inherit'] }); setInterval(() => {}, 1000)`
  const completed = env.exec({ nodeId: 'integration-node', cwd: streamDir, command: [process.execPath, '-e', prog] }, ac.signal).then(() => 'completed', (e: unknown) => e)
  const hbPath = join(streamDir, 'child-heartbeat')
  await eventually(async () => readFile(hbPath, 'utf8').then((t) => t.length >= 3, () => false), 'child started')
  ac.abort()
  // Windows 上 undici 偶发在等待响应头期间中止 fetch 后不结算（CI 高负载下复现）；有界等待让这种挂起快速、明确地失败，而不是耗尽用例超时。
  const outcome = await Promise.race([completed, new Promise<'unsettled'>((resolve) => setTimeout(() => resolve('unsettled'), 15_000))])
  assert.ok(outcome instanceof Error && outcome.name === 'AbortError', `HTTP abort must reject with AbortError, got ${String(outcome)}`)
  await new Promise((r) => setTimeout(r, 150))
  const beforeLen = await readFile(hbPath, 'utf8')
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(await readFile(hbPath, 'utf8'), beforeLen)
})

test('Workflow + Worktree 动态远端 nodeId：本地父会话通过 subagent 与 DSL 分配远端工作树并清理', async () => {
  const dynRepoDir = join(env.remoteCwd, 'dyn-wt-repo')
  await mkdir(dynRepoDir, { recursive: true })
  const initRes = await env.cli(['env', 'exec', '--node', 'integration-node', '--cwd', dynRepoDir, '--json', '--', 'git init . && git config user.email test@helmx.local && git config user.name HelmxTest && printf dyn-base > base.txt && git add base.txt && git commit -m base'])
  assert.ok(initRes.code === 0 && JSON.parse(initRes.out).ok === true)

  const { kernel } = env.hubEnv
  const localParent = await kernel.conversations.createConversation({ title: 'Local Dynamic Node Parent', nodeId: 'local', cwd: env.hubDir })

  env.hubEnv.faux.setResponses([fauxAssistantMessage('subagent-remote-wt-done')])
  const subOut = (await kernel.plugins.executeTool('subagent', {
    prompt: 'remote isolated', nodeId: 'integration-node', cwd: dynRepoDir, isolation: 'worktree', background: false,
    gate: 'test "$HELMX_NODE_TEST_ORIGIN" = remote-executor && printf "subagent:%s" "$HELMX_NODE_TEST_ORIGIN" > subagent-gate.txt',
  }, { conversationId: localParent.id, callId: 'call-dyn-node-subagent' })) as { structuredOutput: { ok: boolean; result?: unknown; execution?: { conversationId?: number; nodeId?: string; worktree?: { id?: string; path?: string } } } }
  const subWt = subOut.structuredOutput.execution!.worktree!
  assert.deepEqual([subOut.structuredOutput.ok, subOut.structuredOutput.result, subOut.structuredOutput.execution?.nodeId, subWt.id], [true, 'subagent-remote-wt-done', 'integration-node', `integration-node:${subWt.path}`])
  const subChild = kernel.conversations.getConversation(subOut.structuredOutput.execution!.conversationId!)
  assert.deepEqual([subChild.nodeId, subChild.cwd, await readFile(join(subWt.path!, 'subagent-gate.txt'), 'utf8')], ['integration-node', subWt.path, 'subagent:remote-executor'])

  env.hubEnv.faux.setResponses([fauxAssistantMessage('dsl-remote-wt-done')])
  const { run: dslRun } = (await kernel.plugins.invokeAction('builtin:workflow', 'run', {
    conversationId: localParent.id, wait: true,
    script: `export const meta = { name: "dyn-node-wt-dsl", description: "dsl" }\nreturn await agent.withMeta("dsl isolated", { nodeId: "integration-node", cwd: ${JSON.stringify(dynRepoDir)}, isolation: "worktree", gate: 'test "$HELMX_NODE_TEST_ORIGIN" = remote-executor && printf "dsl:%s" "$HELMX_NODE_TEST_ORIGIN" > dsl-gate.txt' })`,
  })) as { run: { status: string; result?: { ok: boolean; output?: unknown; execution?: { conversationId?: number; nodeId?: string; worktree?: { id?: string; path?: string } } } } }
  const dslWt = dslRun.result!.execution!.worktree!
  assert.deepEqual([dslRun.status, dslRun.result?.ok, dslRun.result?.output, dslRun.result?.execution?.nodeId, dslWt.id], ['completed', true, 'dsl-remote-wt-done', 'integration-node', `integration-node:${dslWt.path}`])
  assert.notEqual(dslWt.path, subWt.path)
  const dslChild = kernel.conversations.getConversation(dslRun.result!.execution!.conversationId!)
  assert.deepEqual([dslChild.nodeId, dslChild.cwd, await readFile(join(dslWt.path!, 'dsl-gate.txt'), 'utf8')], ['integration-node', dslWt.path, 'dsl:remote-executor'])

  for (const [wtId, wtPath] of [[subWt.id!, subWt.path!], [dslWt.id!, dslWt.path!]] as const) {
    const input = { worktreeId: wtId, force: true, deleteBranch: true }
    if (!PROCESS_SCAN_SUPPORTED) {
      await assert.rejects(() => kernel.plugins.invokeAction('builtin:worktree', 'cleanup_worktree', input), (e: any) => e.code === 'worktree_usage_unverifiable' && e.status === 501 && e.details?.nodeId === 'integration-node')
    }
    const cleaned = (await kernel.plugins.invokeAction('builtin:worktree', 'cleanup_worktree', cleanupAllowingUnverifiedUsage(input))) as { removed: boolean; nodeId: string; branchDeleted: boolean; processUsage?: string }
    assert.deepEqual([cleaned.removed, cleaned.nodeId, cleaned.branchDeleted, cleaned.processUsage], [true, 'integration-node', true, PROCESS_SCAN_SUPPORTED ? 'verified' : 'unverified'])
    await assert.rejects(access(wtPath), { code: 'ENOENT' })
  }
})

test('节点断线与撤销：在途命令结果 unknown、重连绝不重放、移除后离线拒绝且不回落本机执行', async () => {
  const discDir = join(env.remoteCwd, 'disc-ws')
  await mkdir(discDir, { recursive: true })
  const countPath = join(discDir, 'executions.txt')

  const pending = env.exec({ nodeId: 'integration-node', cwd: discDir, command: [process.execPath, '-e', 'require("node:fs").appendFileSync("executions.txt", "once\\n"); setInterval(() => {}, 1000)'] })
  await eventually(async () => readFile(countPath, 'utf8').then((t) => t === 'once\n', () => false), 'remote started')
  await env.daemon.close()
  const body = (await (await pending).json()) as { ok?: boolean }
  assert.ok(body.ok !== true && /unknown/.test(JSON.stringify(body)))

  await env.connect()
  assert.equal(await readFile(countPath, 'utf8'), 'once\n')

  assert.equal((await env.cli(['nodes', 'remove', 'integration-node', '--json'])).code, 0)
  await eventually(() => !env.daemon.isConnected(), 'removed node disconnects')

  const offline = await env.exec({ nodeId: 'integration-node', cwd: env.hubDir, command: [process.execPath, '-e', 'require("node:fs").writeFileSync("must-not-run", "bad")'] })
  assert.ok(!offline.ok && /node_offline|node_not_found/.test(JSON.stringify(await offline.json())))
  await assert.rejects(readFile(join(env.hubDir, 'must-not-run')), { code: 'ENOENT' })
})
