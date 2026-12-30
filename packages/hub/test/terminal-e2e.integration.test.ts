/**
 * Full-stack E2E integration tests for `builtin:terminal` (POSIX `tmux` + `recent_workspaces` + native Windows `psmux`).
 * Preserves 100% of local/remote daemon, WS Origin/ticket/tamper/binary I/O, send/read/wait/Hook/grep/pagination,
 * SecretStash redaction, private launch doc, Profile.restrictToCwd & Junction scope guards, governance (--force disable),
 * Hub/daemon restart reconcile, exit/restart/clear/close, resize, Ctrl+C, and multi-line UTF-8 paste checks.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, rmdir, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import WebSocket from 'ws'
import {
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
  HELMX_SEARCH_CAPABILITY_ID,
  type PluginChannelTicketResult,
  type PluginContextResolver,
  type PluginSearchProvider,
} from '@helmx/protocol'
import {
  createTerminalPlugin,
  TERMINAL_LAUNCH_DOC,
  TERMINAL_PLUGIN_ID,
  TERMINAL_PRESETS_DOC,
  TERMINAL_SESSIONS_DOC,
  TERMINAL_SUMMARY_DOC,
  type TerminalCompletionItem,
  type TerminalPresetModelsResult,
  type TerminalProbeNodeResult,
  type TerminalReadResult,
  type TerminalRecentWorkspacesResult,
  type TerminalSummaryDoc,
  type TerminalViewItem,
  type TerminalWaitResult,
  type TerminalWorkspaceFileItem,
} from '@helmx/plugins/terminal'
import { createNodeDaemon, type NodeDaemon } from '@helmx/node'
import { cleanupTestTmuxServers } from '@helmx/test-kit/node'
import {
  cleanupDir,
  isHelmxErr as isErr,
  makeConversationSummary,
  makeTempDir,
  openHubTestEnv,
  sleep,
  waitFor,
  type HubHttpTestEnv,
} from './helpers/hub-test-env.js'

const openTerminalHub = (dataDir: string, cwd: string) => openHubTestEnv({
  transport: 'http', dataDir, cwd, builtinFactories: [createTerminalPlugin], swallowCloseError: true,
})

const IS_WIN32_HOST = process.platform === 'win32'
const TMUX_AVAILABLE = spawnSync('tmux', ['-V'], { encoding: 'utf8' }).status === 0
const hasAgyCli = () => { const r = spawnSync('sh', ['-c', 'command -v agy'], { encoding: 'utf8' }); return r.status === 0 && r.stdout.trim().length > 0 }
const ownerSocketName = (ownerId: string) => `helmx-${ownerId}`
const tmuxSocketExists = (ownerId: string, name: string) =>
  spawnSync('tmux', ['-L', ownerSocketName(ownerId), 'has-session', '-t', name], { encoding: 'utf8' }).status === 0

const termAction = <T = unknown>(kernel: HubHttpTestEnv['kernel'], id: string, input: unknown, ctx?: Record<string, unknown>) =>
  kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, id, input, ctx as never) as Promise<T>

// Windows psmux helpers
function hasPsmuxOnPath(): boolean {
  const r = spawnSync('where.exe', ['psmux.exe'], { encoding: 'utf8' })
  return r.status === 0 && r.stdout.trim().length > 0
}
function resolveIsolatedPsmuxOverride(): string | undefined {
  if (process.env['HELMX_PSMUX_PATH']?.trim() || hasPsmuxOnPath()) return undefined
  const profile = process.env['USERPROFILE'] ?? homedir()
  if (!profile) return undefined
  try {
    return readdirSync(join(profile, '.helmx', 'terminal', 'bin'))
      .filter((e) => e.startsWith('psmux-'))
      .map((e) => join(profile, '.helmx', 'terminal', 'bin', e, 'psmux.exe'))
      .filter((p) => existsSync(p))
      .sort((a, b) => b.localeCompare(a))[0]
  } catch { return undefined }
}
function killPsmuxBestEffort(psmuxPath: string | undefined, ownerId: string, dataDir: string): void {
  if (!ownerId || !psmuxPath) return
  try { spawnSync(psmuxPath, ['-L', `helmx-${ownerId}`, '-f', 'NUL', 'kill-server'], { encoding: 'utf8', env: { ...process.env, PSMUX_DATA_DIR: dataDir, PSMUX_NO_WARM: '1' }, timeout: 10_000 }) } catch {}
}
function listPsmuxSessions(psmuxPath: string, ownerId: string, dataDir: string): Array<{ sessionName: string }> {
  const r = spawnSync(psmuxPath, ['-L', `helmx-${ownerId}`, '-f', 'NUL', 'list-sessions', '-F', '#{session_name}'], {
    encoding: 'utf8', env: { ...process.env, PSMUX_DATA_DIR: dataDir, PSMUX_NO_WARM: '1' }, timeout: 10_000,
  })
  return r.status === 0 ? r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((sessionName) => ({ sessionName })) : []
}
const removeJunction = async (p: string) => { try { await rmdir(p) } catch {} }
function createJunction(linkPath: string, targetDir: string): void {
  const r = spawnSync('cmd.exe', ['/c', 'mklink', '/J', linkPath, targetDir], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr || r.stdout)
  assert.ok(existsSync(linkPath))
}

// Shared WS + terminal polling helpers
type ConnectedWs = Awaited<ReturnType<typeof connectTerminalWs>>
const channelPath = `/plugins/${encodeURIComponent(TERMINAL_PLUGIN_ID)}`
const attachUrl = (hubUrl: string) => `${hubUrl.replace(/^http/, 'ws')}/ws${channelPath}/attach`

function expectWsUpgradeFailure(url: string, headers: Record<string, string>): Promise<{ statusCode: number }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers })
    let settled = false
    const done = (fn: () => void) => { if (!settled) { settled = true; clearTimeout(timer); fn() } }
    const timer = setTimeout(() => done(() => { ws.terminate(); reject(new Error(`WS upgrade timeout: ${url}`)) }), 5_000)
    timer.unref?.()
    ws.once('unexpected-response', (_r, res) => done(() => { ws.terminate(); resolve({ statusCode: res.statusCode ?? 0 }) }))
    ws.once('open', () => done(() => { ws.close(); reject(new Error(`Expected WS rejection: ${url}`)) }))
    ws.once('error', () => {})
  })
}

const requestTicket = (env: HubHttpTestEnv, scope: Record<string, unknown>) =>
  env.call<PluginChannelTicketResult>('POST', `/api${channelPath}/channels/attach/ticket`, scope)

async function connectTerminalWs(hubUrl: string, ticket: string, extraAuth?: Record<string, unknown>) {
  const ws = new WebSocket(attachUrl(hubUrl), { headers: { Origin: new URL(hubUrl).origin } })
  const controlFrames: Array<Record<string, unknown>> = []
  const binaryChunks: Buffer[] = []
  const closedPromise = new Promise<{ code: number; reason: string }>((r) => ws.once('close', (code, buf) => r({ code, reason: buf.toString('utf8') })))
  await new Promise<void>((res, rej) => ws.once('open', () => res()).once('error', rej))
  ws.on('message', (data, isBinary) => {
    if (isBinary) { binaryChunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)); return }
    try { controlFrames.push(JSON.parse(typeof data === 'string' ? data : Buffer.from(data as ArrayBuffer).toString('utf8'))) } catch {}
  })
  ws.send(JSON.stringify({ type: 'auth', ticket, ...(extraAuth ?? {}) }))
  return {
    ws, controlFrames, binaryChunks, closedPromise,
    sendJson: (p: Record<string, unknown>) => ws.send(JSON.stringify(p)),
    allOutputText: () => Buffer.concat(binaryChunks).toString('utf8'),
    close: () => { try { ws.close() } catch {} },
  }
}

const waitWsHydrated = (c: ConnectedWs, timeoutMs = 15_000) =>
  waitFor(() => c.controlFrames.some((f) => f['type'] === 'ok') && c.controlFrames.some((f) => f['type'] === 'reset'), { timeoutMs, intervalMs: 25, message: 'WS hydrate' })

async function openHydratedWs(env: HubHttpTestEnv, scope: Record<string, unknown>, bag: ConnectedWs[]): Promise<ConnectedWs> {
  const t = await requestTicket(env, scope)
  assert.equal(t.status, 200)
  const c = await connectTerminalWs(env.hubUrl, t.body.ticket)
  bag.push(c)
  await waitWsHydrated(c)
  return c
}

test('Terminal 的 HTTP 附件和 WS 从签票到连接、收发帧均按用户的当前资源授权检查', async t => {
  if (IS_WIN32_HOST || !TMUX_AVAILABLE) t.skip('requires POSIX tmux')
  const env = await openHubTestEnv({ transport: 'http', builtinFactories: [createTerminalPlugin] })
  const sockets: ConnectedWs[] = []
  const owners: string[] = []
  t.onTestFinished(async () => {
    for (const socket of sockets) socket.close()
    try { await env.close() } finally { await cleanupTestTmuxServers(owners) }
  })
  const { kernel, dataDir } = env
  const { item } = await termAction<{ item: TerminalViewItem }>(kernel, 'create', { nodeId: 'local', cwd: dataDir, command: '/bin/sh' })
  owners.push(ownerSocketName(item.ownerId))
  const scope = { terminalId: item.id }
  const dir = join(dataDir, 'resource-access')
  mkdirSync(dir)
  const policy = (role: string, denyNode = false) => writeFileSync(join(dir, 'policy.json'), JSON.stringify({
    version: 1, groups: [], subjects: [{ id: 'user:owner', groups: [], grants: [
      { scope: { provider: 'core:hub', kind: 'hub', id: 'local' }, role: 'Admin' },
      { scope: { provider: TERMINAL_PLUGIN_ID, kind: 'terminal', id: item.id }, role },
      ...(denyNode ? [{ scope: { provider: 'core:nodes', kind: 'node', id: 'local' }, role: 'None' }] : []),
    ] }],
  }))
  const upload = () => env.call('POST', `/api${channelPath}/routes/terminals/${item.id}/attachments?name=doc.txt`, undefined, { rawBody: 'example' })
  policy('Viewer')
  assert.equal((await requestTicket(env, scope)).status, 403)
  assert.equal((await upload()).status, 403)
  policy('Editor')
  assert.equal((await upload()).status, 201)
  const ticket = await requestTicket(env, scope)
  assert.equal(ticket.status, 200)
  policy('Editor', true)
  assert.equal((await upload()).status, 403)
  const stale = await connectTerminalWs(env.hubUrl, ticket.body.ticket)
  sockets.push(stale)
  assert.deepEqual(await stale.closedPromise, { code: 4003, reason: 'resource_forbidden' })
  assert.equal(stale.binaryChunks.length, 0)
  policy('Editor')
  const input = await openHydratedWs(env, scope, sockets)
  input.sendJson({ type: 'data', data: 'echo WS_ALLOWED\r' })
  await waitFor(() => input.allOutputText().includes('WS_ALLOWED'))
  policy('None')
  input.sendJson({ type: 'data', data: 'echo WS_REVOKED\r' })
  assert.equal((await input.closedPromise).code, 4003)
  policy('Editor')
  const output = await openHydratedWs(env, scope, sockets)
  policy('Editor', true)
  await kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'send', { id: item.id, text: 'echo WS_PRIVATE', enter: true }, {},
    { surface: 'plugin', callerPluginId: 'builtin:terminal' })
  assert.equal((await output.closedPromise).code, 4003)
  assert.doesNotMatch(output.allOutputText(), /WS_PRIVATE/)
  policy('Editor')
  assert.doesNotMatch((await termAction<TerminalReadResult>(kernel, 'read', { id: item.id })).content, /WS_REVOKED/)
  await termAction(kernel, 'close', { id: item.id })
})

async function waitTerminalItem(kernel: HubHttpTestEnv['kernel'], id: string, pred: (i: TerminalViewItem) => boolean, message: string, timeoutMs = 15_000): Promise<TerminalViewItem> {
  let found!: TerminalViewItem
  await waitFor(async () => {
    const item = (await termAction<{ items: TerminalViewItem[] }>(kernel, 'list', {})).items.find((i) => i.id === id)
    if (!item || !pred(item)) return false
    found = item
    return true
  }, { timeoutMs, intervalMs: 40, message })
  return found
}

async function waitReadContains(kernel: HubHttpTestEnv['kernel'], id: string, needle: string, timeoutMs = 10_000): Promise<TerminalReadResult> {
  let res!: TerminalReadResult
  await waitFor(async () => {
    res = await termAction<TerminalReadResult>(kernel, 'read', { id, lines: 200 })
    return res.source === 'live_tmux' && res.content.includes(needle)
  }, { timeoutMs, intervalMs: 50, message: `read contains '${needle}'` })
  return res
}

// eslint-disable-next-line no-control-regex
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
const extractPid = (s: string, label: string) => stripAnsi(s).match(new RegExp(`(?:^|[^A-Za-z0-9_])${label}=(\\d+)`))?.[1]

// ===========================================================================
// 1. POSIX `tmux` full-stack E2E
// ===========================================================================

test('builtin:terminal full-stack E2E (POSIX tmux): local+remote node, WS ticket/Origin, Hook wait, SecretStash, scope guard, --force disable & restart reconcile', async (t) => {
  if (IS_WIN32_HOST || !TMUX_AVAILABLE) t.skip(`requires POSIX with tmux >= 3.0 (platform=${process.platform}, tmux=${TMUX_AVAILABLE})`)

  const root = await makeTempDir('helmx-terminal-e2e-')
  const [hubDir, nodeDir, workDir] = [join(root, 'hub'), join(root, 'node'), join(root, 'work')]
  await Promise.all([mkdir(hubDir, { recursive: true }), mkdir(nodeDir, { recursive: true }), mkdir(join(workDir, 'src'), { recursive: true })])
  await Promise.all([writeFile(join(workDir, 'README.md'), '# Terminal E2E\n'), writeFile(join(workDir, 'src', 'actor.ts'), 'export const ok = true\n')])

  let hubEnv: HubHttpTestEnv | undefined
  let daemon: NodeDaemon | undefined
  const ownerIds = new Set<string>()
  const openWs: ConnectedWs[] = []
  t.onTestFinished(async () => {
    for (const c of openWs) c.close()
    await daemon?.close().catch(() => {})
    await hubEnv?.close().catch(() => {})
    try {
      // One failing owner must neither skip the other owners nor the temp dir cleanup; failures surface afterwards.
      await cleanupTestTmuxServers([...ownerIds].map(ownerSocketName))
    } finally {
      await cleanupDir(root)
    }
  })

  hubEnv = await openTerminalHub(hubDir, workDir)
  const { kernel, hubUrl } = hubEnv
  const wsAttachUrl = attachUrl(hubUrl)
  const SECRET = 'sk-helmx-term-e2e-secret-99887766'
  kernel.stash.addRedaction(SECRET)

  // 1. Local probe, agy CLI probe/models, shell/claude preset_models, shell+model 400
  const localProbe = await termAction<TerminalProbeNodeResult>(kernel, 'probe_node', { nodeId: 'local', refresh: true })
  assert.deepEqual([localProbe.nodeId, localProbe.online, localProbe.capabilities.supported, localProbe.capabilities.available], ['local', true, true, true])
  if (hasAgyCli()) {
    assert.equal(localProbe.capabilities.installedBinaries['agy'], true)
    assert.equal(localProbe.presets.find((p) => p.id === 'agy')?.available, true)
    const agyT = await termAction<{ item: TerminalViewItem }>(kernel, 'create', { nodeId: 'local', cwd: workDir, presetId: 'shell', title: 'Agy Probe', command: 'agy', args: ['--version'] })
    ownerIds.add(agyT.item.ownerId)
    assert.equal((await termAction<TerminalWaitResult>(kernel, 'wait', { id: agyT.item.id, targets: ['exited'], timeoutMs: 10_000 })).matchedTarget, 'exited')
    await termAction(kernel, 'close', { id: agyT.item.id })
    const agyModels = await termAction<TerminalPresetModelsResult>(kernel, 'preset_models', { presetId: 'agy', nodeId: 'local' })
    assert.ok(agyModels.supported && agyModels.modelFlag === '--model' && agyModels.items.length > 0 && (!agyModels.probed || agyModels.items.some((m) => m.source === 'cli')))
  }
  const shellModels = await termAction<TerminalPresetModelsResult>(kernel, 'preset_models', { presetId: 'shell' })
  assert.deepEqual([shellModels.supported, shellModels.items], [false, []])
  const claudeModels = await termAction<TerminalPresetModelsResult>(kernel, 'preset_models', { presetId: 'claude' })
  assert.ok(claudeModels.supported && !claudeModels.probed && claudeModels.items.length > 0 && claudeModels.items.every((m) => m.source === 'static'))
  await assert.rejects(termAction(kernel, 'create', { nodeId: 'local', cwd: workDir, presetId: 'shell', model: 'gemini-4-neon-high' }), isErr('validation_error', 400))

  // 2. Remote @helmx/node daemon + probe + create remote (with requestId dedup) & local
  const issued = await kernel.nodes.issueNodeToken('remote-e2e', { hubUrl })
  daemon = await createNodeDaemon({ hubUrl, identity: { nodeId: 'remote-e2e', token: issued.token }, dataDir: nodeDir, reconnectBaseDelayMs: 50, log: () => undefined })
  assert.equal(await daemon.waitUntilRegistered(10_000), true)
  await waitFor(() => kernel.nodes.listOnlineNodeIds().includes('remote-e2e'), { timeoutMs: 5_000, intervalMs: 25 })
  assert.equal((await termAction<TerminalProbeNodeResult>(kernel, 'probe_node', { nodeId: 'remote-e2e', refresh: true })).capabilities.available, true)

  const createRemote = () => termAction<{ item: TerminalViewItem; deduplicated: boolean }>(kernel, 'create', { nodeId: 'remote-e2e', cwd: workDir, presetId: 'shell', title: 'Remote E2E Shell', command: '/bin/sh', requestId: 'req-remote-1' })
  const cRemote = await createRemote()
  assert.equal(cRemote.deduplicated, false)
  const termRemote = cRemote.item; ownerIds.add(termRemote.ownerId)
  const cRemoteDup = await createRemote()
  assert.deepEqual([cRemoteDup.deduplicated, cRemoteDup.item.id], [true, termRemote.id])
  const termLocal = (await termAction<{ item: TerminalViewItem }>(kernel, 'create', { nodeId: 'local', cwd: workDir, presetId: 'shell', title: 'Local E2E Shell', command: '/bin/sh' })).item
  ownerIds.add(termLocal.ownerId)

  // 3. WS Origin 403 gate, missing ticket 404, first-frame tamper rejection, and live UTF-8 WS stream
  assert.equal((await expectWsUpgradeFailure(wsAttachUrl, { Origin: 'null' })).statusCode, 403)
  assert.equal((await expectWsUpgradeFailure(wsAttachUrl, { Origin: 'https://evil.example' })).statusCode, 403)
  assert.equal((await requestTicket(hubEnv, { terminalId: 'term_nonexistent' })).status, 404)

  const tamperT = await requestTicket(hubEnv, { terminalId: termRemote.id })
  const tamperWs = await connectTerminalWs(hubUrl, tamperT.body.ticket, { terminalId: termLocal.id })
  openWs.push(tamperWs)
  assert.notEqual((await tamperWs.closedPromise).code, 1000)

  const remoteWs = await openHydratedWs(hubEnv, { terminalId: termRemote.id }, openWs)
  remoteWs.sendJson({ type: 'data', data: 'printf "WS_REMOTE_你好_42\\n"\r' })
  await waitFor(() => remoteWs.allOutputText().includes('WS_REMOTE_你好_42'), { timeoutMs: 5_000, intervalMs: 30 })

  // 4. send (UTF-8, dedup, CAS 409, bad key 400) & read (live_tmux + SecretStash redaction)
  const send1 = await termAction<{ accepted: boolean; deduplicated: boolean }>(kernel, 'send', { id: termRemote.id, text: `printf "READ_OK_中文 SECRET=${SECRET}\\n"`, keys: ['Enter'], requestId: 'send-e2e-1', expectedGeneration: 1 })
  assert.deepEqual([send1.accepted, send1.deduplicated], [true, false])
  assert.equal((await termAction<{ deduplicated: boolean }>(kernel, 'send', { id: termRemote.id, text: 'dup', requestId: 'send-e2e-1' })).deduplicated, true)
  await assert.rejects(termAction(kernel, 'send', { id: termRemote.id, text: 'stale', expectedGeneration: 99 }), isErr('terminal_generation_conflict', 409))
  await assert.rejects(termAction(kernel, 'send', { id: termRemote.id, keys: ['Enter; kill-server'] }), isErr('validation_error', 400))

  const readRes = await waitReadContains(kernel, termRemote.id, 'READ_OK_中文')
  assert.ok(readRes.offset === 0 && !readRes.alternateScreen && readRes.totalLines >= readRes.lines && readRes.content.includes('[REDACTED]') && !readRes.content.includes(SECRET))

  const viewport = { id: termRemote.id, expectedGeneration: 1 }
  const geometry = { id: termRemote.id, generation: 1, cols: 132, rows: 37, alternateScreen: false }
  await assert.rejects(termAction(kernel, 'resize', { ...viewport, cols: 0, rows: 37 }), isErr('validation_error', 400))
  await assert.rejects(termAction(kernel, 'redraw', { id: termRemote.id, expectedGeneration: 2 }), isErr('terminal_generation_conflict', 409))
  assert.deepEqual(await termAction(kernel, 'resize', { ...viewport, cols: 132, rows: 37 }), geometry)
  assert.deepEqual(await termAction(kernel, 'redraw', viewport), geometry)
  const { content, ...observed } = await termAction<typeof geometry & { content: string }>(kernel, 'resync', viewport)
  assert.deepEqual(observed, geometry)
  assert.ok(content.includes('READ_OK_中文') && content.includes('[REDACTED]') && !content.includes(SECRET))

  // 5. wait (Hook @helmx_state wake + abort cancel) & summary doc badge
  const waitP = termAction<TerminalWaitResult>(kernel, 'wait', { id: termLocal.id, targets: ['needs_attention'], timeoutMs: 10_000 })
  assert.equal(spawnSync('tmux', ['-L', `helmx-${termLocal.ownerId}`, 'set-option', '-p', '-t', termLocal.tmuxSessionName, '@helmx_state', 'needs_attention:Approve production deploy'], { encoding: 'utf8' }).status, 0)
  const matched = await waitP
  assert.deepEqual([matched.status, matched.matchedTarget, matched.agentSignal.source, matched.agentSignal.summary], ['matched', 'needs_attention', 'hook', 'Approve production deploy'])
  const sum = kernel.plugins.getPublicDoc(TERMINAL_PLUGIN_ID, TERMINAL_SUMMARY_DOC).value as TerminalSummaryDoc
  assert.ok(sum.attentionCount >= 1 && sum.attentionTone === 'warn')

  const ab = new AbortController()
  const cancelP = termAction<TerminalWaitResult>(kernel, 'wait', { id: termRemote.id, targets: ['exited'], timeoutMs: 60_000 }, { signal: ab.signal })
  setTimeout(() => ab.abort(), 50)
  assert.equal((await cancelP).status, 'cancelled')

  // 6. Ecosystem surfaces: @ completer, workspace files, context resolver (redacted), Mod+K search, managed skill
  const comp = await termAction<{ items: TerminalCompletionItem[] }>(kernel, 'complete_terminals', { query: 'Remote' })
  assert.equal(comp.items.length, 1)
  assert.equal(comp.items[0]!.reference.id, termRemote.id)
  const wsFiles = await termAction<{ items: TerminalWorkspaceFileItem[] }>(kernel, 'list_workspace_files', { id: termLocal.id, query: 'actor', limit: 10 })
  assert.deepEqual(wsFiles.items, [{ path: 'src/actor.ts', name: 'actor.ts', dir: 'src', icon: 'file-code' }])
  await assert.rejects(termAction(kernel, 'list_workspace_files', { id: 'term_missing' }), isErr('not_found', 404))

  const termResolver = kernel.plugins.consumeCapability<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID).find((r) => r.pluginId === TERMINAL_PLUGIN_ID)!.impl
  const readContext = (maxBytes: number) => termResolver.resolve({ purpose: 'input', reference: comp.items[0]!.reference, conversation: makeConversationSummary({ id: 1, cwd: workDir }), maxBytes })
  const resolvedCtx = await readContext(16_384)
  assert.equal((await readContext(5)).content, '[Term')
  assert.ok(resolvedCtx.content.includes('READ_OK_中文') && !resolvedCtx.content.includes(SECRET))

  const termSearch = kernel.plugins.consumeCapability<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID).find((p) => p.pluginId === TERMINAL_PLUGIN_ID)!.impl
  assert.equal((await termSearch.suggest!({ surface: { kind: 'nodes' }, limit: 10 }, new AbortController().signal))[0]?.id, `terminal:${termLocal.id}`)
  assert.ok((await kernel.skills.list()).some((s) => s.id === 'terminal' && s.managedByPlugin === TERMINAL_PLUGIN_ID))

  // 7. Autonomy: >600-line read pagination, linear grep, multi-step send, wait(matchText) redaction, empty send rejections
  const mwP = termAction<TerminalWaitResult>(kernel, 'wait', { id: termRemote.id, matchText: 'E2E_AUTONOMY_DONE', timeoutMs: 10_000, includeTailLines: 5 })
  await termAction(kernel, 'send', {
    id: termRemote.id, bracketedPaste: 'auto',
    steps: [{ text: `i=1; while [ "$i" -le 650 ]; do printf "E2E_LINE_%04d\\n" "$i"; i=$((i+1)); done; printf "E2E_AUTONOMY_%s SECRET=${SECRET}\\n" "DONE"` }, { delayMs: 40 }, { key: 'Enter' }],
  })
  const mw = await mwP
  assert.ok(mw.status === 'matched' && mw.matchedTarget === 'match_text' && mw.matchedLine?.includes('E2E_AUTONOMY_DONE') && mw.matchedLine?.includes('[REDACTED]') && !mw.matchedLine?.includes(SECRET))
  const pageOld = await termAction<TerminalReadResult>(kernel, 'read', { id: termRemote.id, lines: 100, offset: 500 })
  assert.ok(pageOld.source === 'live_tmux' && pageOld.offset === 500 && pageOld.totalLines >= 650 && pageOld.hasMore && pageOld.content.includes('E2E_LINE_0100'))
  const grepRes = await termAction<TerminalReadResult>(kernel, 'read', { id: termRemote.id, grep: 'E2E_LINE_0100', contextLines: 1 })
  assert.ok(grepRes.matchCount === 1 && ['E2E_LINE_0099', 'E2E_LINE_0100', 'E2E_LINE_0101'].every((s) => grepRes.content.includes(s)))
  for (const badSend of [{ id: termRemote.id }, { id: termRemote.id, steps: [{}] }, { id: termRemote.id, steps: [{ text: '' }] }, { id: termRemote.id, keys: Array.from({ length: 33 }, () => 'Enter') }]) {
    await assert.rejects(termAction(kernel, 'send', badSend), isErr('validation_error', 400))
  }

  // 8. Private launch doc & fail-closed restrictToCwd guard (actions, resolver, search) + unrestricted parity
  const UNREG = 'unregistered-token-value-42'
  const envTerm = (await termAction<{ item: TerminalViewItem }>(kernel, 'create', { nodeId: 'local', cwd: workDir, presetId: 'shell', command: '/bin/sh', env: { UNREG }, title: 'Env Private' })).item
  ownerIds.add(envTerm.ownerId)
  const assertNoLaunch = (obj: Record<string, unknown>) => { for (const k of ['command', 'args', 'env']) assert.equal(k in obj, false) }
  assertNoLaunch(envTerm as unknown as Record<string, unknown>)
  const pubSessions = kernel.plugins.getPublicDoc(TERMINAL_PLUGIN_ID, TERMINAL_SESSIONS_DOC).value as { items: Array<Record<string, unknown>> }
  assert.equal(JSON.stringify(pubSessions).includes(UNREG), false)
  for (const item of [...pubSessions.items, ...(kernel.plugins.getPublicDoc(TERMINAL_PLUGIN_ID, TERMINAL_PRESETS_DOC).value as { items: Array<Record<string, unknown>> }).items, ...(await termAction<{ items: Array<Record<string, unknown>> }>(kernel, 'presets_list', {})).items]) {
    assertNoLaunch(item)
  }
  assert.throws(() => kernel.plugins.getPublicDoc(TERMINAL_PLUGIN_ID, TERMINAL_LAUNCH_DOC), isErr('plugin_doc_not_found', 404))
  const envRestart = (await termAction<{ item: TerminalViewItem }>(kernel, 'restart', { id: envTerm.id })).item
  assert.equal(envRestart.generation, 2); assertNoLaunch(envRestart as unknown as Record<string, unknown>)

  const scopeRefused = isErr('path_outside_workspace', 403)
  await kernel.profiles.save({ id: 'scoped-worker', name: 'Scoped', tags: [], skills: [], restrictToCwd: true })
  const scopedDir = join(workDir, 'scoped'); await mkdir(scopedDir, { recursive: true })
  const scopedConv = await kernel.conversations.createConversation({ title: 'scoped', profileId: 'scoped-worker', cwd: scopedDir })
  const presetsSnap = kernel.plugins.getPublicDoc(TERMINAL_PLUGIN_ID, TERMINAL_PRESETS_DOC).value
  for (const [act, inp, cid] of [
    ['preset_save', { id: 'rogue', name: 'Rogue' }, scopedConv.id],
    ['preset_delete', { id: 'shell' }, scopedConv.id],
    ['preferences_save', { upsertKeybindings: [{ id: 'kb-r', label: 'R', steps: [{ kind: 'text', value: 'echo r' }] }] }, scopedConv.id],
    ['complete_terminals', { conversationId: 999_999 }, undefined],
    ['list', {}, 999_999],
    ['resize', { id: termLocal.id, cols: 80, rows: 24 }, scopedConv.id],
    ['redraw', { id: termLocal.id }, scopedConv.id],
    ['resync', { id: termRemote.id }, scopedConv.id],
    ['upload_attachment', { id: termRemote.id, sourcePath: 'README.md' }, scopedConv.id],
    ['preset_save', { id: 'ghost', name: 'Ghost' }, 999_999],
    ['preferences_save', { removeKeybindingIds: ['kb-shift-tab'] }, 999_999],
  ] as const) {
    await assert.rejects(termAction(kernel, act, inp, cid !== undefined ? { conversationId: cid } : undefined), scopeRefused)
  }
  assert.deepEqual(kernel.plugins.getPublicDoc(TERMINAL_PLUGIN_ID, TERMINAL_PRESETS_DOC).value, presetsSnap)

  // Unrestricted conversation parity on presets & preferences
  await kernel.profiles.save({ id: 'open-assistant', name: 'Open', tags: [], skills: [] })
  const openConv = await kernel.conversations.createConversation({ title: 'open', profileId: 'open-assistant', cwd: workDir })
  assert.equal((await termAction<{ item: { id: string } }>(kernel, 'preset_save', { id: 'pi-cli', name: 'Pi CLI', command: 'pi', probeBinary: 'pi', statusStrategy: 'agent-heuristic' }, { conversationId: openConv.id })).item.id, 'pi-cli')
  assert.equal((await termAction<{ deleted: boolean }>(kernel, 'preset_delete', { id: 'pi-cli' }, { conversationId: openConv.id })).deleted, true)
  const pBefore = (await termAction<{ keybindings: Array<{ id: string }> }>(kernel, 'preferences_get', {})).keybindings.length
  const pUp = await termAction<{ keybindings: Array<{ id: string; processes?: string[] }> }>(kernel, 'preferences_save', {
    upsertKeybindings: [{ id: 'kb-pi-model', label: '/model', processes: ['pi'], steps: [{ kind: 'text', value: '/model' }, { kind: 'delay', delayMs: 40 }, { kind: 'key', value: 'Enter' }], showInDesktop: true }],
  }, { conversationId: openConv.id })
  assert.equal(pUp.keybindings.length, pBefore + 1)
  assert.deepEqual(pUp.keybindings.find((k) => k.id === 'kb-pi-model')?.processes, ['pi'])
  assert.equal((await termAction<{ keybindings: unknown[] }>(kernel, 'preferences_save', { removeKeybindingIds: ['kb-pi-model'] }, { conversationId: openConv.id })).keybindings.length, pBefore)

  // Scoped terminal isolation across list/read/create/resolver/search
  const scopedTerm = (await termAction<{ item: TerminalViewItem }>(kernel, 'create', { nodeId: 'local', cwd: scopedDir, presetId: 'shell', title: 'Scoped Shell' })).item
  ownerIds.add(scopedTerm.ownerId)
  assert.deepEqual((await termAction<{ items: TerminalViewItem[] }>(kernel, 'list', {}, { conversationId: scopedConv.id })).items.map((i) => i.id), [scopedTerm.id])
  await assert.rejects(termAction(kernel, 'read', { id: termLocal.id }, { conversationId: scopedConv.id }), scopeRefused)
  await assert.rejects(termAction(kernel, 'create', { nodeId: 'local', cwd: workDir }, { conversationId: scopedConv.id }), scopeRefused)

  for (const id of ['upload_attachment', 'resize', 'redraw', 'resync']) {
    const action = kernel.plugins.listActions().find(a => a.pluginId === TERMINAL_PLUGIN_ID && a.id === id)
    assert.deepEqual([action?.visibility, action?.idempotent, action?.cli?.command], ['public', false, ['terminal', id.replace('_', '-')]])
  }
  const data = new Uint8Array([0, 255, 17, 42])
  const artifact = await kernel.conversations.createArtifact(scopedConv.id, { name: 'blob.bin', bytes: data })
  const upload = (args: Record<string, unknown>) => termAction<{ id: string; nodeId: string; restricted: boolean; path: string; size: number }>(
    kernel, 'upload_attachment', { id: scopedTerm.id, ...args }, { conversationId: scopedConv.id },
  )
  const stored = await upload({ artifactId: artifact.id, filename: '../safe name.bin' })
  assert.ok(stored.restricted && stored.nodeId === 'local' && stored.size === data.length && stored.path.endsWith('-safe_name.bin'))
  assert.ok(stored.path.startsWith(join(scopedDir, '.helmx', 'terminal-attachments', scopedTerm.id)))
  assert.deepEqual([...await readFile(stored.path)], [...data])
  await writeFile(join(scopedDir, 'source.bin'), data)
  assert.deepEqual([...await readFile((await upload({ sourcePath: 'source.bin' })).path)], [...data])
  await symlink(join(workDir, 'README.md'), join(scopedDir, 'outside'))
  await assert.rejects(upload({ sourcePath: 'outside' }), isErr('path_escape', 403))
  await assert.rejects(upload({ sourcePath: '../README.md' }), isErr('validation_error', 400))
  await assert.rejects(upload({ sourcePath: 'source.bin', artifactId: artifact.id }), isErr('validation_error', 400))
  await assert.rejects(upload({ conversationId: openConv.id, artifactId: artifact.id }), isErr('artifact_forbidden', 403))

  const scopedSum = kernel.conversations.getConversation(scopedConv.id)
  await assert.rejects(termResolver.resolve({ purpose: 'input', reference: { provider: TERMINAL_PLUGIN_ID, kind: 'terminal', id: termLocal.id, label: 'out' }, conversation: scopedSum, maxBytes: 4_096 }), scopeRefused)
  assert.ok((await termResolver.resolve({ purpose: 'input', reference: { provider: TERMINAL_PLUGIN_ID, kind: 'terminal', id: scopedTerm.id, label: 'in' }, conversation: scopedSum, maxBytes: 4_096 })).content.startsWith(`[Terminal ${scopedTerm.id}`))
  await assert.rejects(termResolver.resolve({ purpose: 'input', reference: { provider: TERMINAL_PLUGIN_ID, kind: 'terminal', id: scopedTerm.id, label: 'mp' }, conversation: { ...scopedSum, profileId: 'missing-profile' }, maxBytes: 4_096 }), scopeRefused)

  const sig = new AbortController().signal
  assert.deepEqual((await termSearch.suggest!({ surface: { kind: 'conversation', conversationId: scopedConv.id }, limit: 10 }, sig)).map((i) => i.id), [`terminal:${scopedTerm.id}`])
  const sSearch = await termSearch.search({ query: 'Shell', limit: 10, conversationId: scopedConv.id }, sig)
  assert.ok(sSearch.length > 0 && sSearch.every((i) => i.id === `terminal:${scopedTerm.id}`))
  assert.deepEqual(await termSearch.suggest!({ surface: { kind: 'conversation', conversationId: 999_999 }, limit: 10 }, sig), [])
  assert.deepEqual(await termSearch.search({ query: 'Shell', limit: 10, conversationId: 999_999 }, sig), [])

  await termAction(kernel, 'close', { id: scopedTerm.id })
  assert.equal(existsSync(stored.path), false)

  const linked = (await termAction<{ item: TerminalViewItem }>(kernel, 'create', { nodeId: 'local', cwd: scopedDir }, { conversationId: scopedConv.id })).item
  const linkedFile = await termAction<{ restricted: boolean; path: string }>(kernel, 'upload_attachment', { id: linked.id, sourcePath: 'source.bin' }, { conversationId: openConv.id })
  assert.ok(linkedFile.restricted && linkedFile.path.startsWith(join(scopedDir, '.helmx', 'terminal-attachments', linked.id)))
  await termAction(kernel, 'close', { id: linked.id })
  assert.equal(existsSync(linkedFile.path), false)

  // 9. Governance: inUse 409 vs --force disable (WS 4009, surfaces disappear, tmux stays alive) + Hub restart reconcile & offline handling
  await assert.rejects(kernel.plugins.disable(TERMINAL_PLUGIN_ID), isErr('plugin_in_use', 409))
  await kernel.plugins.disable(TERMINAL_PLUGIN_ID, { force: true })
  assert.equal((await remoteWs.closedPromise).code, 4009)
  assert.equal(kernel.plugins.listActions().some((a) => a.pluginId === TERMINAL_PLUGIN_ID), false)
  assert.equal(kernel.plugins.listUi().some((u) => u.pluginId === TERMINAL_PLUGIN_ID), false)
  assert.equal(kernel.plugins.consumeCapability(HELMX_SEARCH_CAPABILITY_ID).some((p) => p.pluginId === TERMINAL_PLUGIN_ID), false)
  assert.equal(kernel.plugins.consumeCapability(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID).some((p) => p.pluginId === TERMINAL_PLUGIN_ID), false)
  assert.equal(tmuxSocketExists(termLocal.ownerId, termLocal.tmuxSessionName), true)
  assert.equal(tmuxSocketExists(termRemote.ownerId, termRemote.tmuxSessionName), true)

  await kernel.plugins.enable(TERMINAL_PLUGIN_ID)
  await daemon.close(); daemon = undefined
  await hubEnv.close(); hubEnv = undefined

  hubEnv = await openTerminalHub(hubDir, workDir)
  const k2 = hubEnv.kernel
  assert.equal((await termAction<{ items: TerminalViewItem[] }>(k2, 'list', {})).items.find((i) => i.id === termLocal.id)?.processState, 'running')
  await termAction(k2, 'send', { id: termLocal.id, text: 'echo AFTER_HUB_RESTART_OK', enter: true })
  await waitReadContains(k2, termLocal.id, 'AFTER_HUB_RESTART_OK')

  assert.deepEqual(await termAction(k2, 'close', { id: termLocal.id }), { id: termLocal.id, closed: true, tombstoned: false })
  assert.equal(tmuxSocketExists(termLocal.ownerId, termLocal.tmuxSessionName), false)

  for (const [act, inp] of [
    ['list_workspace_files', { id: termRemote.id }], ['read', { id: termRemote.id, offset: 10 }], ['read', { id: termRemote.id, grep: 'E2E_LINE' }],
    ['upload_attachment', { id: termRemote.id, sourcePath: 'README.md' }], ['resize', { ...viewport, cols: 80, rows: 24 }], ['redraw', viewport], ['resync', viewport],
  ] as const) {
    await assert.rejects(termAction(k2, act, inp), isErr('node_offline', 409))
  }
  const offTail = await termAction<TerminalReadResult>(k2, 'read', { id: termRemote.id, lines: 20 })
  assert.deepEqual([offTail.source, offTail.offset, offTail.alternateScreen], ['cached_tail', 0, false])
  assert.deepEqual(await termAction(k2, 'close', { id: termRemote.id }), { id: termRemote.id, closed: true, tombstoned: true })
})

// ===========================================================================
// 2. recent_workspaces scope guard
// ===========================================================================

test('builtin:terminal recent_workspaces aggregates terminals and projects (excluding conversations) while enforcing Profile.restrictToCwd', async (t) => {
  const env = await openHubTestEnv({ prefix: 'helmx-term-workspaces-' })
  const [dirA, dirB, dirConvOnly] = await Promise.all([makeTempDir('helmx-ws-a-'), makeTempDir('helmx-ws-b-'), makeTempDir('helmx-ws-conv-only-')])
  t.onTestFinished(async () => { await Promise.all([cleanupDir(dirA), cleanupDir(dirB), cleanupDir(dirConvOnly)]); await env.close() })

  const projects = (action: string, input: object) => env.kernel.plugins.invokeAction('builtin:projects', action, input)
  const workspace = (id: string, cwd: string) => ({ id, name: id, kind: 'workspace', nodeId: 'local', cwd })
  const { id } = await projects('create', {
    name: 'Workspaces', defaultWorkspaceId: 'a', resources: [workspace('a', dirA), workspace('b', dirB)],
  }) as { id: string }
  await projects('create', { name: 'Shared', resources: [workspace('shared', dirA)] })
  await env.kernel.profiles.save({ id: 'ws-profile-a', name: 'A', restrictToCwd: true })
  const convA = await env.kernel.conversations.createConversation({ title: 'Conv A', profileId: 'ws-profile-a', scope: { pluginId: 'builtin:projects', id } })
  assert.equal(convA.cwd, dirA)
  await env.kernel.conversations.createConversation({ title: 'Conv Only', cwd: dirConvOnly })

  const globalRes = await termAction<TerminalRecentWorkspacesResult>(env.kernel, 'recent_workspaces', { limit: 20 })
  const globalCwds = new Set(globalRes.items.map((i) => i.cwd))
  assert.deepEqual([globalCwds.has(dirA), globalCwds.has(dirB), globalCwds.has(dirConvOnly)], [true, true, false])
  assert.deepEqual(globalRes.items.filter(i => i.cwd === dirA).map(i => i.sources), [['project']])
  const remote = await termAction<TerminalRecentWorkspacesResult>(env.kernel, 'recent_workspaces', { nodeId: 'other' })
  assert.deepEqual(remote.items, [])

  const scopedCwds = new Set((await termAction<TerminalRecentWorkspacesResult>(env.kernel, 'recent_workspaces', { limit: 20 }, { conversationId: convA.id })).items.map((i) => i.cwd))
  assert.deepEqual([scopedCwds.has(dirA), scopedCwds.has(dirB)], [true, false])
  await projects('archive', { projectId: id })
  const remaining = await termAction<TerminalRecentWorkspacesResult>(env.kernel, 'recent_workspaces', {})
  assert.deepEqual(remaining.items.map(item => item.cwd), [dirA])
})

// ===========================================================================
// 3. Native Windows `psmux` acceptance suite (win32 hosts only)
// ===========================================================================

test('builtin:terminal native Windows E2E (psmux): Junction escape, UTF-8 $PID, WS refresh, Hub & node restart, exit/restart/clear/close, resize, Ctrl+C, Chinese paste', async (t) => {
  if (!IS_WIN32_HOST) t.skip(`native Windows psmux suite runs only on win32 hosts (platform=${process.platform})`)

  const root = await makeTempDir('helmx-terminal-e2e-win-')
  const [hubDir, nodeDataDir, workDir, scopedDir, outsideDir] = [join(root, 'hub'), join(root, 'node-data'), join(root, 'work'), join(root, 'work', 'scoped'), join(root, 'outside-workspace')]
  const junctionPath = join(scopedDir, 'escape-link')
  await Promise.all([hubDir, nodeDataDir, join(workDir, 'src'), scopedDir, outsideDir].map((d) => mkdir(d, { recursive: true })))
  await writeFile(join(outsideDir, 'OUTSIDE_MARKER.txt'), 'must survive junction removal\n')
  await writeFile(join(workDir, 'README.md'), '# Windows Terminal E2E\n')

  const psmuxOverride = resolveIsolatedPsmuxOverride()
  const psmuxDataDir = join(nodeDataDir, 'terminal', 'psmux-data')
  const psmuxPath = process.env['HELMX_PSMUX_PATH']?.trim() || psmuxOverride || (hasPsmuxOnPath() ? 'psmux.exe' : undefined)

  let hubEnv: HubHttpTestEnv | undefined
  let daemon: NodeDaemon | undefined
  const ownerIds = new Set<string>()
  const openWs: ConnectedWs[] = []
  t.onTestFinished(async () => {
    for (const c of openWs) c.close()
    await daemon?.close().catch(() => {})
    await hubEnv?.close().catch(() => {})
    for (const id of ownerIds) killPsmuxBestEffort(psmuxPath, id, psmuxDataDir)
    await removeJunction(junctionPath)
    await cleanupDir(root)
  })

  hubEnv = await openTerminalHub(hubDir, workDir)
  const { kernel, hubUrl } = hubEnv
  const issued = await kernel.nodes.issueNodeToken('remote-e2e', { hubUrl })
  const startDaemon = async (targetHubUrl: string) => {
    const d = await createNodeDaemon({
      hubUrl: targetHubUrl, identity: { nodeId: 'remote-e2e', token: issued.token }, dataDir: nodeDataDir,
      ...(psmuxOverride ? { envServer: { shellEnv: { HELMX_PSMUX_PATH: psmuxOverride } } } : {}),
      reconnectBaseDelayMs: 50, log: () => undefined,
    })
    assert.equal(await d.waitUntilRegistered(15_000), true)
    return d
  }
  daemon = await startDaemon(hubUrl)
  await waitFor(() => kernel.nodes.listOnlineNodeIds().includes('remote-e2e'), { timeoutMs: 10_000, intervalMs: 25 })

  const caps = (await termAction<TerminalProbeNodeResult>(kernel, 'probe_node', { nodeId: 'remote-e2e', refresh: true })).capabilities
  if (caps.backend !== 'psmux' || caps.status !== 'ready') t.skip(`psmux unavailable on win32 (${caps.status}): ${caps.errorMessage ?? caps.errorCode ?? 'unknown'}`)
  assert.ok(caps.available && (caps.arch === 'x64' || caps.arch === 'arm64') && caps.version?.startsWith('psmux ') && /[\\/]powershell\.exe$/i.test(caps.defaultShell ?? ''))
  assert.ok(caps.managedBinDir?.toLowerCase().startsWith(`${nodeDataDir.toLowerCase()}\\`) && psmuxPath !== undefined)

  // Stage 1: Junction escape -> 403
  await kernel.profiles.save({ id: 'scoped-win', name: 'Scoped Win', tags: [], skills: [], restrictToCwd: true })
  const scopedConv = await kernel.conversations.createConversation({ title: 'scoped win', profileId: 'scoped-win', nodeId: 'remote-e2e', cwd: scopedDir })
  createJunction(junctionPath, outsideDir)
  await assert.rejects(termAction(kernel, 'create', { nodeId: 'remote-e2e', cwd: junctionPath, presetId: 'shell', title: 'Junction' }, { conversationId: scopedConv.id }), isErr('path_outside_workspace', 403))
  await removeJunction(junctionPath)
  assert.ok(existsSync(join(outsideDir, 'OUTSIDE_MARKER.txt')))

  // Stage 1: Create + UTF-8 $PID + WS refresh + Hub restart + daemon restart + exit/restart/clear/close
  const createWinTerm = async (k: HubHttpTestEnv['kernel'], title: string) => {
    const item = (await termAction<{ item: TerminalViewItem }>(k, 'create', { nodeId: 'remote-e2e', cwd: workDir, presetId: 'shell', title })).item
    ownerIds.add(item.ownerId)
    return item
  }
  const term = await createWinTerm(kernel, 'Windows PSMUX Lifecycle')
  await waitTerminalItem(kernel, term.id, (i) => i.processState === 'running', 'running')

  const ws1 = await openHydratedWs(hubEnv, { terminalId: term.id, cols: 120, rows: 40 }, openWs)
  ws1.sendJson({ type: 'data', data: 'Write-Output "HELMX_PID=$PID 中文验收测试"\r' })
  await waitFor(() => { const p = extractPid(ws1.allOutputText(), 'HELMX_PID'); return p !== undefined && stripAnsi(ws1.allOutputText()).includes(`HELMX_PID=${p} 中文验收测试`) }, { timeoutMs: 15_000, intervalMs: 40 })
  const initialPid = extractPid(ws1.allOutputText(), 'HELMX_PID')!
  assert.ok((await waitReadContains(kernel, term.id, '中文验收测试')).content.includes(`HELMX_PID=${initialPid}`))
  ws1.close()

  // WS refresh
  const ws2 = await openHydratedWs(hubEnv, { terminalId: term.id, cols: 120, rows: 40 }, openWs)
  await waitFor(() => extractPid(ws2.allOutputText(), 'HELMX_PID') === initialPid, { timeoutMs: 15_000, intervalMs: 40 })
  ws2.sendJson({ type: 'data', data: 'Write-Output "PID2=$PID"\r' })
  await waitFor(() => extractPid(ws2.allOutputText(), 'PID2') !== undefined, { timeoutMs: 15_000, intervalMs: 40 })
  assert.equal(extractPid(ws2.allOutputText(), 'PID2'), initialPid)
  ws2.close()

  // Hub restart reconcile
  for (const c of openWs) c.close()
  await daemon.close(); daemon = undefined
  await hubEnv.close(); hubEnv = undefined
  hubEnv = await openTerminalHub(hubDir, workDir)
  const { kernel: k2, hubUrl: hubUrl2 } = hubEnv
  daemon = await startDaemon(hubUrl2)
  await waitFor(() => k2.nodes.listOnlineNodeIds().includes('remote-e2e'), { timeoutMs: 20_000, intervalMs: 50 })
  assert.equal((await waitTerminalItem(k2, term.id, (i) => i.processState === 'running', 'hub restart recover', 20_000)).generation, 1)
  const ws3 = await openHydratedWs(hubEnv, { terminalId: term.id, cols: 120, rows: 40 }, openWs)
  await waitFor(() => extractPid(ws3.allOutputText(), 'HELMX_PID') === initialPid, { timeoutMs: 15_000, intervalMs: 40 })
  ws3.sendJson({ type: 'data', data: 'Write-Output "PID3=$PID"\r' })
  await waitFor(() => extractPid(ws3.allOutputText(), 'PID3') !== undefined, { timeoutMs: 15_000, intervalMs: 40 })
  assert.equal(extractPid(ws3.allOutputText(), 'PID3'), initialPid)
  ws3.close()

  // Daemon restart reconcile
  await daemon.close(); daemon = undefined
  await waitTerminalItem(k2, term.id, (i) => i.processState === 'offline' || !i.nodeOnline, 'offline')
  daemon = await startDaemon(hubUrl2)
  await waitFor(() => k2.nodes.listOnlineNodeIds().includes('remote-e2e'), { timeoutMs: 20_000, intervalMs: 50 })
  await waitTerminalItem(k2, term.id, (i) => i.processState === 'running' && i.nodeOnline, 'daemon restart recover', 20_000)
  const ws4 = await openHydratedWs(hubEnv, { terminalId: term.id, cols: 120, rows: 40 }, openWs)
  ws4.sendJson({ type: 'data', data: 'Write-Output "PID4=$PID"\r' })
  await waitFor(() => extractPid(ws4.allOutputText(), 'PID4') !== undefined, { timeoutMs: 15_000, intervalMs: 40 })
  assert.equal(extractPid(ws4.allOutputText(), 'PID4'), initialPid)

  // exit 42 -> restart -> clear -> close
  ws4.sendJson({ type: 'data', data: 'exit 42\r' })
  assert.equal((await waitTerminalItem(k2, term.id, (i) => i.processState === 'exited' && i.exitCode === 42, 'exit 42', 20_000)).exitCode, 42)
  ws4.close()
  assert.equal((await termAction<{ item: TerminalViewItem }>(k2, 'restart', { id: term.id })).item.generation, 2)
  await waitTerminalItem(k2, term.id, (i) => i.processState === 'running', 'restarted')
  assert.deepEqual(await termAction(k2, 'clear', { id: term.id }), { id: term.id, clearedHistory: true, alternateScreen: false })
  assert.deepEqual(await termAction(k2, 'close', { id: term.id }), { id: term.id, closed: true, tombstoned: false })
  assert.deepEqual(listPsmuxSessions(psmuxPath!, term.ownerId, psmuxDataDir).filter((s) => s.sessionName === term.tmuxSessionName), [])

  // Stage 2: Continuous resize, Ctrl+C, and >512B Chinese multi-line paste
  const termB = await createWinTerm(k2, 'Windows PSMUX Interaction')
  await waitTerminalItem(k2, termB.id, (i) => i.processState === 'running', 'stage 2 running')
  const wsB = await openHydratedWs(hubEnv, { terminalId: termB.id, cols: 120, rows: 40 }, openWs)
  const assertHealthy = (phase: string) => {
    const bad = wsB.controlFrames.find((f) => (f['type'] === 'status' && f['phase'] === 'error') || f['type'] === 'desynced')
    assert.equal(bad, undefined, `${phase}: ${JSON.stringify(bad)}`)
  }
  wsB.sendJson({ type: 'focus', focused: true })
  for (const [cols, rows] of [[100, 30], [140, 42], [80, 24]] as const) {
    wsB.sendJson({ type: 'resize', cols, rows })
    await waitTerminalItem(k2, termB.id, (i) => i.cols === cols && i.rows === rows, `resize ${cols}x${rows}`)
    assertHealthy(`resize ${cols}x${rows}`)
  }
  wsB.sendJson({ type: 'data', data: 'Write-Output "AFTER_RESIZE_OK"\r' })
  await waitFor(() => stripAnsi(wsB.allOutputText()).includes('AFTER_RESIZE_OK'), { timeoutMs: 15_000, intervalMs: 40 })

  wsB.sendJson({ type: 'data', data: 'Start-Sleep -Seconds 30\r' })
  await waitFor(() => wsB.allOutputText().includes('Start-Sleep'), { timeoutMs: 10_000, intervalMs: 40 })
  await sleep(400)
  wsB.sendJson({ type: 'keys', keys: ['C-c'] })
  wsB.sendJson({ type: 'data', data: 'Write-Output "AFTER_CTRLC_OK"\r' })
  await waitFor(() => wsB.allOutputText().includes('AFTER_CTRLC_OK'), { timeoutMs: 15_000, intervalMs: 40 })
  await waitTerminalItem(k2, termB.id, (i) => i.processState === 'running', 'alive after Ctrl+C')

  const pasted = `${[1, 2, 3].map((n) => `Write-Output "PASTE_${n}_中文_${'x'.repeat(220)}_END${n}"`).join('\r')}\r`
  assert.ok(Buffer.byteLength(pasted, 'utf8') > 512)
  wsB.sendJson({ type: 'data', data: pasted })
  for (const n of [1, 2, 3]) await waitFor(() => wsB.allOutputText().includes(`PASTE_${n}_中文_`) && wsB.allOutputText().includes(`_END${n}`), { timeoutMs: 15_000, intervalMs: 40 })
  assertHealthy('multi-line paste')
  assert.equal(wsB.ws.readyState, WebSocket.OPEN)
  const pRead = await waitReadContains(k2, termB.id, 'PASTE_3_中文_')
  for (const n of [1, 2, 3]) assert.ok(pRead.content.includes(`PASTE_${n}_中文_`) && pRead.content.includes(`_END${n}`))
  wsB.close()
  assert.equal((await termAction<{ closed: boolean }>(k2, 'close', { id: termB.id })).closed, true)
})
