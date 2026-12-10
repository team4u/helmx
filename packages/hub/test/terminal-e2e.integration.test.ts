/**
 * Full-stack end-to-end integration tests for `builtin:terminal`:
 * - Real `createHelmx()` + `startHub({ port: 0 })` + real local `tmux` + real `agy` CLI probe
 *   + real remote `@helmx/node` daemon over `/ws/node` & `/ws/node-pipe`;
 * - Bearer ticket -> `/ws/plugins/builtin%3Aterminal/attach` WS gateway:
 *   Origin `null` & third-party `403`, resource-bound ticket isolation, interactive binary I/O;
 * - `read` (`live_tmux` + `SecretStash` redaction), `send` (UTF-8 literal + allowlisted keys +
 *   `requestId` dedup + `expectedGeneration` CAS), `wait` (Hook `@helmx_state` wake + abort cancel);
 * - Ecosystem surfaces: `@` `complete_terminals` + `HELMX_CONTEXT_RESOLVER_CAPABILITY_ID` redaction,
 *   `HELMX_SEARCH_CAPABILITY_ID` (`search`/`suggest`), managed `terminal` skill lifecycle;
 * - Governance & recovery: `inUse()` `409 plugin_in_use`, `--force` disable closing WS with
 *   `4009 plugin_stopped` while keeping `tmux` alive, Hub restart `reconcile()` re-attaching
 *   without loss, and `close` destroying the isolated `tmux` session.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'vitest'
import WebSocket from 'ws'
import {
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
  HELMX_SEARCH_CAPABILITY_ID,
  HelmxError,
  type PluginContextResolver,
  type PluginSearchProvider,
} from '@helmx/protocol'
import {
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
import {
  cleanupDir,
  makeConversationSummary,
  makeTempDir,
  openHubHttpEnv,
  openHubTestEnv,
  waitFor,
  type HubHttpTestEnv,
} from './helpers/hub-test-env.js'

function hasRealTmux(): boolean {
  if (process.platform === 'win32') return false
  const res = spawnSync('tmux', ['-V'], { encoding: 'utf8' })
  return res.status === 0
}

function hasAgyCli(): boolean {
  const res = spawnSync('sh', ['-c', 'command -v agy'], { encoding: 'utf8' })
  return res.status === 0 && res.stdout.trim().length > 0
}

function tmuxSocketExists(ownerId: string, sessionName: string): boolean {
  const res = spawnSync('tmux', ['-L', `helmx-${ownerId}`, 'has-session', '-t', sessionName], {
    encoding: 'utf8',
  })
  return res.status === 0
}

function killTmuxServerBestEffort(ownerId: string): void {
  if (!ownerId) return
  try {
    spawnSync('tmux', ['-L', `helmx-${ownerId}`, 'kill-server'], { encoding: 'utf8' })
  } catch {
    // Ignore cleanup errors.
  }
}

interface WsUpgradeFailure {
  statusCode: number
}

function expectWsUpgradeFailure(url: string, headers: Record<string, string>): Promise<WsUpgradeFailure> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers })
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      ws.terminate()
      reject(new Error(`Timed out waiting for WS upgrade rejection on ${url}`))
    }, 5_000)
    timer.unref?.()
    ws.once('unexpected-response', (_req, res) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      ws.terminate()
      resolve({ statusCode: res.statusCode ?? 0 })
    })
    ws.once('open', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      ws.close()
      reject(new Error(`Expected WS upgrade failure for ${url}, but connection opened`))
    })
    ws.once('error', () => {
      // Handled by unexpected-response.
    })
  })
}

interface ConnectedTerminalWs {
  ws: WebSocket
  controlFrames: Array<Record<string, unknown>>
  binaryChunks: Buffer[]
  closedPromise: Promise<{ code: number; reason: string }>
  sendJson(payload: Record<string, unknown>): void
  allOutputText(): string
  close(): void
}

async function connectTerminalWs(
  hubUrl: string,
  ticket: string,
  extraAuthFields?: Record<string, unknown>,
): Promise<ConnectedTerminalWs> {
  const wsUrl = `${hubUrl.replace(/^http/, 'ws')}/ws/plugins/${encodeURIComponent(TERMINAL_PLUGIN_ID)}/attach`
  const origin = new URL(hubUrl).origin
  const ws = new WebSocket(wsUrl, { headers: { Origin: origin } })
  const controlFrames: Array<Record<string, unknown>> = []
  const binaryChunks: Buffer[] = []

  const closedPromise = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.once('close', (code, reasonBuf) => {
      resolve({ code, reason: reasonBuf.toString('utf8') })
    })
  })

  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      binaryChunks.push(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer))
      return
    }
    const text = typeof data === 'string' ? data : Buffer.from(data as ArrayBuffer).toString('utf8')
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>
      controlFrames.push(parsed)
    } catch {
      // Ignore malformed frame.
    }
  })

  ws.send(JSON.stringify({ type: 'auth', ticket, ...(extraAuthFields ?? {}) }))

  return {
    ws,
    controlFrames,
    binaryChunks,
    closedPromise,
    sendJson(payload) {
      ws.send(JSON.stringify(payload))
    },
    allOutputText() {
      return Buffer.concat(binaryChunks).toString('utf8')
    },
    close() {
      try {
        ws.close()
      } catch {
        // Ignore.
      }
    },
  }
}

async function requestTicket(
  hubUrl: string,
  token: string,
  scope: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(
    `${hubUrl}/api/plugins/${encodeURIComponent(TERMINAL_PLUGIN_ID)}/channels/attach/ticket`,
    {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(scope),
    },
  )
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
  return { status: res.status, body }
}

const TMUX_AVAILABLE = hasRealTmux()

test(
  'builtin:terminal full-stack E2E: local tmux + agy, remote @helmx/node /ws/node-pipe, WS ticket/Origin, Hook wait, SecretStash redaction, --force disable & restart reconcile',
  async (t) => {
    if (!TMUX_AVAILABLE) t.skip('requires POSIX host with tmux >= 3.0 installed')
    const root = await makeTempDir('helmx-terminal-e2e-')
    const hubDir = join(root, 'hub')
    const nodeDir = join(root, 'node')
    const workDir = join(root, 'work')
    await Promise.all([
      mkdir(hubDir, { recursive: true }),
      mkdir(nodeDir, { recursive: true }),
      mkdir(join(workDir, 'src'), { recursive: true }),
    ])
    await Promise.all([
      writeFile(join(workDir, 'README.md'), '# Terminal E2E\n'),
      writeFile(join(workDir, 'src', 'actor.ts'), 'export const ok = true\n'),
    ])

    let hubEnv: HubHttpTestEnv | undefined
    let hubEnv2: HubHttpTestEnv | undefined
    let daemon: NodeDaemon | undefined
    const ownerIds = new Set<string>()
    const openWsClients: ConnectedTerminalWs[] = []

    t.onTestFinished(async () => {
      for (const client of openWsClients) client.close()
      if (daemon !== undefined) {
        await daemon.close().catch(() => undefined)
      }
      if (hubEnv !== undefined) {
        await hubEnv.close().catch(() => undefined)
      }
      if (hubEnv2 !== undefined) {
        await hubEnv2.close().catch(() => undefined)
      }
      for (const ownerId of ownerIds) {
        killTmuxServerBestEffort(ownerId)
      }
      await cleanupDir(root)
    })

    hubEnv = await openHubHttpEnv({
      dataDir: hubDir,
      cwd: workDir,
      swallowCloseError: true,
    })

    const { kernel, hubUrl, token } = hubEnv
    const wsAttachUrl = `${hubUrl.replace(/^http/, 'ws')}/ws/plugins/${encodeURIComponent(TERMINAL_PLUGIN_ID)}/attach`

    // Register a real SecretStash secret to verify redaction on read & context resolver & search.
    const SECRET_VALUE = 'sk-helmx-term-e2e-secret-99887766'
    kernel.stash.addRedaction(SECRET_VALUE)

    // -----------------------------------------------------------------------
    // 1. Local node probe + real `agy` CLI availability & launch check
    // -----------------------------------------------------------------------
    const localProbe = (await kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'probe_node', {
      nodeId: 'local',
      refresh: true,
    })) as TerminalProbeNodeResult
    assert.equal(localProbe.nodeId, 'local')
    assert.equal(localProbe.online, true)
    assert.equal(localProbe.capabilities.supported, true)
    assert.equal(localProbe.capabilities.tmuxAvailable, true)

    if (hasAgyCli()) {
      assert.equal(localProbe.capabilities.installedBinaries['agy'], true)
      const agyPreset = localProbe.presets.find((p) => p.id === 'agy')
      assert.equal(agyPreset?.available, true)

      const agyTerm = (await kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'create', {
        nodeId: 'local',
        cwd: workDir,
        presetId: 'shell',
        title: 'Agy Version Probe',
        command: 'agy',
        args: ['--version'],
      })) as { item: TerminalViewItem; deduplicated: boolean }
      ownerIds.add(agyTerm.item.ownerId)
      const agyWait = (await kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'wait', {
        id: agyTerm.item.id,
        targets: ['exited'],
        timeoutMs: 10_000,
      })) as TerminalWaitResult
      assert.equal(agyWait.status, 'matched')
      assert.equal(agyWait.matchedTarget, 'exited')
      await kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'close', { id: agyTerm.item.id })

      // Live `agy models` probe via `preset_models` action (cached on repeat call)
      const agyModels = (await kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'preset_models', {
        presetId: 'agy',
        nodeId: 'local',
      })) as TerminalPresetModelsResult
      assert.equal(agyModels.presetId, 'agy')
      assert.equal(agyModels.supported, true)
      assert.equal(agyModels.modelFlag, '--model')
      assert.ok(agyModels.items.length > 0)
      if (agyModels.probed) {
        assert.ok(agyModels.items.some((m) => m.source === 'cli'))
      }
    }

    // `preset_models` on shell -> unsupported; on claude -> static options without probe
    const shellModels = (await kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'preset_models', {
      presetId: 'shell',
    })) as TerminalPresetModelsResult
    assert.equal(shellModels.supported, false)
    assert.deepEqual(shellModels.items, [])

    const claudeModels = (await kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'preset_models', {
      presetId: 'claude',
    })) as TerminalPresetModelsResult
    assert.equal(claudeModels.supported, true)
    assert.equal(claudeModels.probed, false)
    assert.ok(claudeModels.items.length > 0 && claudeModels.items.every((m) => m.source === 'static'))

    // Passing `model` on `shell` preset must reject with 400 validation_error (never silently drop)
    await assert.rejects(
      kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'create', {
        nodeId: 'local',
        cwd: workDir,
        presetId: 'shell',
        model: 'gemini-4-neon-high',
      }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )

    // -----------------------------------------------------------------------
    // 2. Connect a real remote `@helmx/node` daemon over `/ws/node` + `/ws/node-pipe`
    // -----------------------------------------------------------------------
    const issued = await kernel.nodes.issueNodeToken('remote-e2e', { hubUrl })
    daemon = await createNodeDaemon({
      hubUrl,
      identity: { nodeId: 'remote-e2e', token: issued.token },
      dataDir: nodeDir,
      reconnectBaseDelayMs: 50,
      log: () => undefined,
    })
    assert.equal(await daemon.waitUntilRegistered(10_000), true)

    await waitFor(
      () => kernel.nodes.listOnlineNodeIds().includes('remote-e2e'),
      { timeoutMs: 5_000, intervalMs: 25, message: 'remote-e2e node should become online' },
    )

    const remoteProbe = (await kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'probe_node', {
      nodeId: 'remote-e2e',
      refresh: true,
    })) as TerminalProbeNodeResult
    assert.equal(remoteProbe.nodeId, 'remote-e2e')
    assert.equal(remoteProbe.online, true)
    assert.equal(remoteProbe.capabilities.tmuxAvailable, true)

    // -----------------------------------------------------------------------
    // 3. Create two terminals: termA on remote-e2e & termB on local (with requestId dedup)
    // -----------------------------------------------------------------------
    const createdRemote = (await kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'create', {
      nodeId: 'remote-e2e',
      cwd: workDir,
      presetId: 'shell',
      title: 'Remote E2E Shell',
      command: '/bin/sh',
      requestId: 'req-remote-1',
    })) as { item: TerminalViewItem; deduplicated: boolean }
    assert.equal(createdRemote.deduplicated, false)
    const termRemote = createdRemote.item
    ownerIds.add(termRemote.ownerId)

    const createdRemoteDup = (await kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'create', {
      nodeId: 'remote-e2e',
      cwd: workDir,
      presetId: 'shell',
      title: 'Remote E2E Shell',
      command: '/bin/sh',
      requestId: 'req-remote-1',
    })) as { item: TerminalViewItem; deduplicated: boolean }
    assert.equal(createdRemoteDup.deduplicated, true)
    assert.equal(createdRemoteDup.item.id, termRemote.id)

    const createdLocal = (await kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'create', {
      nodeId: 'local',
      cwd: workDir,
      presetId: 'shell',
      title: 'Local E2E Shell',
      command: '/bin/sh',
    })) as { item: TerminalViewItem; deduplicated: boolean }
    const termLocal = createdLocal.item
    ownerIds.add(termLocal.ownerId)

    // -----------------------------------------------------------------------
    // 4. WS Origin 403 gate & resource-bound Ticket isolation
    // -----------------------------------------------------------------------
    const nullOriginFail = await expectWsUpgradeFailure(wsAttachUrl, { Origin: 'null' })
    assert.equal(nullOriginFail.statusCode, 403)

    const evilOriginFail = await expectWsUpgradeFailure(wsAttachUrl, {
      Origin: 'https://evil.example',
    })
    assert.equal(evilOriginFail.statusCode, 403)

    // Missing terminal returns 404 at ticket issuance.
    const missingTicket = await requestTicket(hubUrl, token, { terminalId: 'term_nonexistent' })
    assert.equal(missingTicket.status, 404)

    // First-frame tampering attempt (passing extra terminalId) is rejected.
    const tamperTicketRes = await requestTicket(hubUrl, token, { terminalId: termRemote.id })
    assert.equal(tamperTicketRes.status, 200)
    const tamperWs = await connectTerminalWs(hubUrl, String(tamperTicketRes.body['ticket']), {
      terminalId: termLocal.id,
    })
    openWsClients.push(tamperWs)
    const tamperClosed = await tamperWs.closedPromise
    assert.notEqual(tamperClosed.code, 1000)

    // Legitimate resource-bound WS attachment to remote terminal over `/ws/node-pipe` + `/ws/plugins`.
    const remoteTicketRes = await requestTicket(hubUrl, token, { terminalId: termRemote.id })
    assert.equal(remoteTicketRes.status, 200)
    const remoteWs = await connectTerminalWs(hubUrl, String(remoteTicketRes.body['ticket']))
    openWsClients.push(remoteWs)

    await waitFor(
      () =>
        remoteWs.controlFrames.some((f) => f['type'] === 'ok') &&
        remoteWs.controlFrames.some((f) => f['type'] === 'reset'),
      { timeoutMs: 5_000, intervalMs: 25, message: 'remote WS should authenticate and hydrate' },
    )

    // Send UTF-8 input interactively over browser WS -> Hub -> /ws/node-pipe -> remote tmux!
    remoteWs.sendJson({ type: 'data', data: 'printf "WS_REMOTE_你好_42\\n"\r' })
    await waitFor(
      () => remoteWs.allOutputText().includes('WS_REMOTE_你好_42'),
      { timeoutMs: 5_000, intervalMs: 30, message: 'browser WS should stream live remote tmux output' },
    )

    // -----------------------------------------------------------------------
    // 5. `send` (UTF-8 + allowlisted keys + dedup + CAS) & `read` (live_tmux + SecretStash redaction)
    // -----------------------------------------------------------------------
    const send1 = (await kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'send', {
      id: termRemote.id,
      text: `printf "READ_OK_中文 SECRET=${SECRET_VALUE}\\n"`,
      keys: ['Enter'],
      requestId: 'send-e2e-1',
      expectedGeneration: 1,
    })) as { id: string; accepted: boolean; deduplicated: boolean; generation: number }
    assert.equal(send1.accepted, true)
    assert.equal(send1.deduplicated, false)

    // Same requestId is deduplicated.
    const send1Dup = (await kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'send', {
      id: termRemote.id,
      text: 'should-not-send',
      requestId: 'send-e2e-1',
    })) as { deduplicated: boolean }
    assert.equal(send1Dup.deduplicated, true)

    // Wrong expectedGeneration fails with 409 terminal_generation_conflict.
    await assert.rejects(
      kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'send', {
        id: termRemote.id,
        text: 'stale',
        expectedGeneration: 99,
      }),
      (err: unknown) =>
        err instanceof HelmxError && err.code === 'terminal_generation_conflict' && err.status === 409,
    )

    // Disallowed named key rejected with 400 validation_error.
    await assert.rejects(
      kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'send', {
        id: termRemote.id,
        keys: ['Enter; kill-server'],
      }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )

    let readRes!: TerminalReadResult
    await waitFor(
      async () => {
        readRes = (await kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'read', {
          id: termRemote.id,
          lines: 100,
        })) as TerminalReadResult
        return readRes.content.includes('READ_OK_中文')
      },
      { timeoutMs: 5_000, intervalMs: 50, message: 'live_tmux read should return UTF-8 output' },
    )
    assert.equal(readRes.source, 'live_tmux')
    assert.equal(readRes.offset, 0)
    assert.equal(readRes.alternateScreen, false)
    assert.ok(readRes.totalLines >= readRes.lines)
    assert.ok(readRes.content.includes('[REDACTED]'), 'SecretStash must redact registered secrets')
    assert.ok(!readRes.content.includes(SECRET_VALUE), 'raw secret must never appear in terminal.read')

    // -----------------------------------------------------------------------
    // 6. `wait` (Hook @helmx_state wake + abort cancellation) & summary doc badge
    // -----------------------------------------------------------------------
    const waitPromise = kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'wait', {
      id: termLocal.id,
      targets: ['needs_attention'],
      timeoutMs: 10_000,
    }) as Promise<TerminalWaitResult>

    // Set Hook option @helmx_state on local tmux pane and trigger refresh.
    const hookSet = spawnSync(
      'tmux',
      [
        '-L',
        `helmx-${termLocal.ownerId}`,
        'set-option',
        '-p',
        '-t',
        termLocal.tmuxSessionName,
        '@helmx_state',
        'needs_attention:Approve production deploy',
      ],
      { encoding: 'utf8' },
    )
    assert.equal(hookSet.status, 0, hookSet.stderr)

    const waitMatched = await waitPromise
    assert.equal(waitMatched.status, 'matched')
    assert.equal(waitMatched.matchedTarget, 'needs_attention')
    assert.equal(waitMatched.agentSignal.source, 'hook')
    assert.equal(waitMatched.agentSignal.summary, 'Approve production deploy')

    const summaryDoc = kernel.plugins.getPublicDoc(TERMINAL_PLUGIN_ID, TERMINAL_SUMMARY_DOC)
    const summary = summaryDoc.value as TerminalSummaryDoc
    assert.ok(summary.attentionCount >= 1)
    assert.equal(summary.attentionTone, 'warn')

    // Cancel an in-flight wait immediately on AbortController.abort().
    const abortController = new AbortController()
    const cancelledWaitPromise = kernel.plugins.invokeAction(
      TERMINAL_PLUGIN_ID,
      'wait',
      { id: termRemote.id, targets: ['exited'], timeoutMs: 60_000 },
      { signal: abortController.signal },
    ) as Promise<TerminalWaitResult>
    setTimeout(() => abortController.abort(), 50)
    const cancelledWait = await cancelledWaitPromise
    assert.equal(cancelledWait.status, 'cancelled')

    // -----------------------------------------------------------------------
    // 7. Ecosystem surfaces: `@` completer + context resolver + Mod+K search + managed skill
    // -----------------------------------------------------------------------
    const completed = (await kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'complete_terminals', {
      query: 'Remote',
    })) as { items: TerminalCompletionItem[] }
    assert.equal(completed.items.length, 1)
    assert.equal(completed.items[0]!.reference.provider, TERMINAL_PLUGIN_ID)
    assert.equal(completed.items[0]!.reference.id, termRemote.id)

    // SendBox `@` workspace files action (`list_workspace_files`)
    const wsFiles = (await kernel.plugins.invokeAction(
      TERMINAL_PLUGIN_ID,
      'list_workspace_files',
      { id: termLocal.id, query: 'actor', limit: 10 },
    )) as { items: TerminalWorkspaceFileItem[] }
    assert.equal(wsFiles.items.length, 1)
    assert.deepEqual(wsFiles.items[0], {
      path: 'src/actor.ts',
      name: 'actor.ts',
      dir: 'src',
      icon: 'file-code',
    })
    await assert.rejects(
      kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'list_workspace_files', {
        id: 'term_missing',
      }),
      (err: unknown) => err instanceof HelmxError && err.code === 'not_found' && err.status === 404,
    )

    const resolvers = kernel.plugins.consumeCapability<PluginContextResolver>(
      HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
    )
    const termResolver = resolvers.find((r) => r.pluginId === TERMINAL_PLUGIN_ID)?.impl
    assert.ok(termResolver !== undefined, 'terminal must provide HELMX_CONTEXT_RESOLVER_CAPABILITY_ID')
    const resolvedCtx = await termResolver.resolve({
      reference: completed.items[0]!.reference,
      conversation: makeConversationSummary({ id: 1, cwd: workDir }),
      maxBytes: 16_384,
    })
    assert.ok(resolvedCtx.content.includes('READ_OK_中文'))
    assert.ok(!resolvedCtx.content.includes(SECRET_VALUE), 'context resolver must redact secrets')

    const searchProviders = kernel.plugins.consumeCapability<PluginSearchProvider>(
      HELMX_SEARCH_CAPABILITY_ID,
    )
    const termSearch = searchProviders.find((p) => p.pluginId === TERMINAL_PLUGIN_ID)?.impl
    assert.ok(termSearch !== undefined && termSearch.suggest !== undefined, 'terminal must provide HELMX_SEARCH_CAPABILITY_ID with suggest()')
    const suggestions = await termSearch.suggest(
      { surface: { kind: 'nodes' }, limit: 10 },
      new AbortController().signal,
    )
    assert.equal(suggestions[0]?.id, `terminal:${termLocal.id}`, 'needs_attention terminal must sort first in suggest')

    const skillsBeforeDisable = await kernel.skills.list()
    assert.ok(
      skillsBeforeDisable.some((s) => s.id === 'terminal' && s.managedByPlugin === TERMINAL_PLUGIN_ID),
      'managed terminal skill must exist while enabled',
    )

    // -----------------------------------------------------------------------
    // 7b. Autonomous driving enhancements E2E through full plugin JSON Schema boundary:
    //     deep >600-line read pagination + linear grep + multi-step send + wait({ matchText }) + SecretStash redaction on matchedLine
    // -----------------------------------------------------------------------
    const matchWaitPromise = kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'wait', {
      id: termRemote.id,
      matchText: 'E2E_AUTONOMY_DONE',
      timeoutMs: 10_000,
      includeTailLines: 5,
    }) as Promise<TerminalWaitResult>

    await kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'send', {
      id: termRemote.id,
      bracketedPaste: 'auto',
      steps: [
        {
          text: `i=1; while [ "$i" -le 650 ]; do printf "E2E_LINE_%04d\\n" "$i"; i=$((i+1)); done; printf "E2E_AUTONOMY_%s SECRET=${SECRET_VALUE}\\n" "DONE"`,
        },
        { delayMs: 40 },
        { key: 'Enter' },
      ],
    })

    const matchWaitRes = await matchWaitPromise
    assert.equal(matchWaitRes.status, 'matched')
    assert.equal(matchWaitRes.matchedTarget, 'match_text')
    assert.ok(matchWaitRes.matchedLine?.includes('E2E_AUTONOMY_DONE'))
    assert.ok(matchWaitRes.matchedLine?.includes('[REDACTED]'), 'wait matchedLine must be redacted by SecretStash')
    assert.ok(!matchWaitRes.matchedLine?.includes(SECRET_VALUE))

    const pageOld = (await kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'read', {
      id: termRemote.id,
      lines: 100,
      offset: 500,
    })) as TerminalReadResult
    assert.equal(pageOld.source, 'live_tmux')
    assert.equal(pageOld.offset, 500)
    assert.ok(pageOld.totalLines >= 650)
    assert.equal(pageOld.hasMore, true)
    assert.equal(pageOld.alternateScreen, false)
    assert.ok(pageOld.content.includes('E2E_LINE_0100'))

    const grepE2e = (await kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'read', {
      id: termRemote.id,
      grep: 'E2E_LINE_0100',
      contextLines: 1,
    })) as TerminalReadResult
    assert.equal(grepE2e.matchCount, 1)
    assert.ok(grepE2e.content.includes('E2E_LINE_0099'))
    assert.ok(grepE2e.content.includes('E2E_LINE_0100'))
    assert.ok(grepE2e.content.includes('E2E_LINE_0101'))

    // Empty send must be rejected with 400 validation_error
    await assert.rejects(
      kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'send', { id: termRemote.id }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )

    // Empty step objects are rejected at the JSON Schema boundary (consistent with the runtime rule)
    await assert.rejects(
      kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'send', { id: termRemote.id, steps: [{}] }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    await assert.rejects(
      kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'send', { id: termRemote.id, steps: [{ text: '' }] }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    await assert.rejects(
      kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'send', {
        id: termRemote.id,
        keys: Array.from({ length: 33 }, () => 'Enter'),
      }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )

    // -----------------------------------------------------------------------
    // 7c. Scope & data-boundary contracts: private launch doc, fail-closed restrictToCwd
    //     guard (actions, `@` resolver, Mod+K search/suggest), and global preset write guard.
    // -----------------------------------------------------------------------
    const UNREGISTERED_TOKEN_VALUE = 'unregistered-token-value-42'
    const envTerm = (await kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'create', {
      nodeId: 'local',
      cwd: workDir,
      presetId: 'shell',
      command: '/bin/sh',
      env: { UNREGISTERED_TOKEN: UNREGISTERED_TOKEN_VALUE },
      title: 'Env Private',
    })) as { item: TerminalViewItem }
    ownerIds.add(envTerm.item.ownerId)

    // Public docs / DTOs never carry launch configuration, even for secrets SecretStash does not know.
    const assertNoLaunchConfig = (item: Record<string, unknown>): void => {
      assert.equal('command' in item, false)
      assert.equal('args' in item, false)
      assert.equal('env' in item, false)
    }
    assertNoLaunchConfig(envTerm.item as unknown as Record<string, unknown>)
    const publicSessions = kernel.plugins.getPublicDoc(TERMINAL_PLUGIN_ID, TERMINAL_SESSIONS_DOC)
      .value as { items: Array<Record<string, unknown>> }
    assert.ok(publicSessions.items.some((i) => i['id'] === envTerm.item.id))
    for (const item of publicSessions.items) assertNoLaunchConfig(item)
    assert.equal(JSON.stringify(publicSessions).includes(UNREGISTERED_TOKEN_VALUE), false)
    const publicPresets = kernel.plugins.getPublicDoc(TERMINAL_PLUGIN_ID, TERMINAL_PRESETS_DOC)
      .value as { items: Array<Record<string, unknown>> }
    for (const item of publicPresets.items) assertNoLaunchConfig(item)
    const presetsListed = (await kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'presets_list', {})) as {
      items: Array<Record<string, unknown>>
    }
    assert.ok(presetsListed.items.some((p) => p['id'] === 'agy'))
    for (const item of presetsListed.items) assertNoLaunchConfig(item)
    // The private launch doc is not readable through the public doc surface at all.
    assert.throws(
      () => kernel.plugins.getPublicDoc(TERMINAL_PLUGIN_ID, TERMINAL_LAUNCH_DOC),
      (err: unknown) => err instanceof HelmxError && err.code === 'plugin_doc_not_found' && err.status === 404,
    )
    // restart keeps behaving with the privately stored launch config (generation bumps, no DTO leak)
    const envRestart = (await kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'restart', {
      id: envTerm.item.id,
    })) as { item: TerminalViewItem }
    assert.equal(envRestart.item.generation, 2)
    assertNoLaunchConfig(envRestart.item as unknown as Record<string, unknown>)

    // Global terminal configuration writes (presets & shortcut preferences):
    // - refused fail-closed (`403 path_outside_workspace`) under `Profile.restrictToCwd` or unknown conversations;
    // - allowed on equal footing for unrestricted conversations (`restrictToCwd !== true`).
    const scopeRefused = (err: unknown): boolean =>
      err instanceof HelmxError && err.code === 'path_outside_workspace' && err.status === 403
    await kernel.profiles.save({ id: 'scoped-worker', name: 'Scoped Worker', tags: [], skills: [], restrictToCwd: true })
    const scopedDir = join(workDir, 'scoped')
    await mkdir(scopedDir, { recursive: true })
    const scopedConv = await kernel.conversations.createConversation({
      title: 'scoped terminal guard',
      profileId: 'scoped-worker',
      cwd: scopedDir,
    })
    const presetsBeforeGuard = kernel.plugins.getPublicDoc(TERMINAL_PLUGIN_ID, TERMINAL_PRESETS_DOC).value
    await assert.rejects(
      kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'preset_save', { id: 'rogue', name: 'Rogue' }, { conversationId: scopedConv.id }),
      scopeRefused,
    )
    await assert.rejects(
      kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'preset_delete', { id: 'shell' }, { conversationId: scopedConv.id }),
      scopeRefused,
    )
    await assert.rejects(
      kernel.plugins.invokeAction(
        TERMINAL_PLUGIN_ID,
        'preferences_save',
        { upsertKeybindings: [{ id: 'kb-rogue', label: 'Rogue', steps: [{ kind: 'text', value: 'echo rogue' }] }] },
        { conversationId: scopedConv.id },
      ),
      scopeRefused,
    )
    assert.deepEqual(kernel.plugins.getPublicDoc(TERMINAL_PLUGIN_ID, TERMINAL_PRESETS_DOC).value, presetsBeforeGuard)

    // Unrestricted conversation: full agent parity on preset_save / preset_delete / incremental preferences_save.
    await kernel.profiles.save({ id: 'open-assistant', name: 'Open Assistant', tags: [], skills: [] })
    const openConv = await kernel.conversations.createConversation({
      title: 'unrestricted terminal config parity',
      profileId: 'open-assistant',
      cwd: workDir,
    })
    const savedCustomPreset = (await kernel.plugins.invokeAction(
      TERMINAL_PLUGIN_ID,
      'preset_save',
      { id: 'pi-cli', name: 'Pi CLI', command: 'pi', probeBinary: 'pi', statusStrategy: 'agent-heuristic' },
      { conversationId: openConv.id },
    )) as { item: { id: string; name: string } }
    assert.equal(savedCustomPreset.item.id, 'pi-cli')
    const deletedCustomPreset = (await kernel.plugins.invokeAction(
      TERMINAL_PLUGIN_ID,
      'preset_delete',
      { id: 'pi-cli' },
      { conversationId: openConv.id },
    )) as { deleted: boolean }
    assert.equal(deletedCustomPreset.deleted, true)

    const prefsBeforePatch = (await kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'preferences_get', {})) as {
      keybindings: Array<{ id: string; processes?: string[] }>
    }
    const prefsAfterUpsert = (await kernel.plugins.invokeAction(
      TERMINAL_PLUGIN_ID,
      'preferences_save',
      {
        upsertKeybindings: [
          {
            id: 'kb-pi-model',
            label: '/model',
            processes: ['pi'],
            steps: [
              { kind: 'text', value: '/model' },
              { kind: 'delay', delayMs: 40 },
              { kind: 'key', value: 'Enter' },
            ],
            showInDesktop: true,
          },
        ],
      },
      { conversationId: openConv.id },
    )) as { keybindings: Array<{ id: string; processes?: string[] }> }
    assert.equal(prefsAfterUpsert.keybindings.length, prefsBeforePatch.keybindings.length + 1)
    assert.deepEqual(
      prefsAfterUpsert.keybindings.find((kb) => kb.id === 'kb-pi-model')?.processes,
      ['pi'],
    )
    const prefsAfterRemove = (await kernel.plugins.invokeAction(
      TERMINAL_PLUGIN_ID,
      'preferences_save',
      { removeKeybindingIds: ['kb-pi-model'] },
      { conversationId: openConv.id },
    )) as { keybindings: Array<{ id: string }> }
    assert.equal(prefsAfterRemove.keybindings.length, prefsBeforePatch.keybindings.length)

    // Fail-closed: a conversation that cannot be resolved never widens to unrestricted access.
    await assert.rejects(
      kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'complete_terminals', { conversationId: 999_999 }),
      scopeRefused,
    )
    await assert.rejects(
      kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'list', {}, { conversationId: 999_999 }),
      scopeRefused,
    )
    await assert.rejects(
      kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'preset_save', { id: 'ghost', name: 'Ghost' }, { conversationId: 999_999 }),
      scopeRefused,
    )
    await assert.rejects(
      kernel.plugins.invokeAction(
        TERMINAL_PLUGIN_ID,
        'preferences_save',
        { removeKeybindingIds: ['kb-shift-tab'] },
        { conversationId: 999_999 },
      ),
      scopeRefused,
    )

    // Restricted conversation: only same-node terminals inside the conversation cwd are visible/operable.
    const scopedTerm = (await kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'create', {
      nodeId: 'local',
      cwd: scopedDir,
      presetId: 'shell',
      title: 'Scoped Shell',
    })) as { item: TerminalViewItem }
    ownerIds.add(scopedTerm.item.ownerId)
    const scopedList = (await kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'list', {}, { conversationId: scopedConv.id })) as {
      items: TerminalViewItem[]
    }
    assert.deepEqual(scopedList.items.map((i) => i.id), [scopedTerm.item.id])
    await assert.rejects(
      kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'read', { id: termLocal.id }, { conversationId: scopedConv.id }),
      scopeRefused,
    )
    await assert.rejects(
      kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'create', { nodeId: 'local', cwd: workDir }, { conversationId: scopedConv.id }),
      scopeRefused,
    )

    // `@` context resolver honours the conversation scope (outside cwd -> 403, inside -> content).
    const scopedSummary = kernel.conversations.getConversation(scopedConv.id)
    await assert.rejects(
      termResolver.resolve({
        reference: { provider: TERMINAL_PLUGIN_ID, id: termLocal.id, label: 'outside' },
        conversation: scopedSummary,
        maxBytes: 4_096,
      }),
      scopeRefused,
    )
    const scopedResolved = await termResolver.resolve({
      reference: { provider: TERMINAL_PLUGIN_ID, id: scopedTerm.item.id, label: 'scoped' },
      conversation: scopedSummary,
      maxBytes: 4_096,
    })
    assert.ok(scopedResolved.content.startsWith(`[Terminal ${scopedTerm.item.id}`))
    await assert.rejects(
      termResolver.resolve({
        reference: { provider: TERMINAL_PLUGIN_ID, id: scopedTerm.item.id, label: 'missing profile' },
        conversation: { ...scopedSummary, profileId: 'missing-profile' },
        maxBytes: 4_096,
      }),
      scopeRefused,
    )

    // Mod+K search / suggest only surface in-scope terminals and return nothing when scope is unverifiable.
    const searchSignal = new AbortController().signal
    const scopedSuggest = (await termSearch.suggest(
      { surface: { kind: 'conversation', conversationId: scopedConv.id }, limit: 10 },
      searchSignal,
    )) as Array<{ id: string }>
    assert.deepEqual(scopedSuggest.map((i) => i.id), [`terminal:${scopedTerm.item.id}`])
    const scopedSearch = (await termSearch.search(
      { query: 'Shell', limit: 10, conversationId: scopedConv.id },
      searchSignal,
    )) as Array<{ id: string }>
    assert.ok(scopedSearch.length > 0)
    assert.ok(scopedSearch.every((i) => i.id === `terminal:${scopedTerm.item.id}`))
    assert.deepEqual(
      await termSearch.suggest(
        { surface: { kind: 'conversation', conversationId: 999_999 }, limit: 10 },
        searchSignal,
      ),
      [],
    )
    assert.deepEqual(
      await termSearch.search({ query: 'Shell', limit: 10, conversationId: 999_999 }, searchSignal),
      [],
    )

    // -----------------------------------------------------------------------
    // 8. Governance: `inUse()` 409 vs `--force` disable (WS closes 4009, tmux stays alive!)
    // -----------------------------------------------------------------------
    await assert.rejects(
      kernel.plugins.disable(TERMINAL_PLUGIN_ID),
      (err: unknown) => err instanceof HelmxError && err.code === 'plugin_in_use' && err.status === 409,
    )

    await kernel.plugins.disable(TERMINAL_PLUGIN_ID, { force: true })
    const remoteWsClosed = await remoteWs.closedPromise
    assert.equal(remoteWsClosed.code, 4009)

    // Actions, UI contributions, capabilities, and active skills disappear immediately on disable.
    assert.equal(
      kernel.plugins.listActions().some((a) => a.pluginId === TERMINAL_PLUGIN_ID),
      false,
      'terminal actions must disappear immediately on disable',
    )
    assert.equal(
      kernel.plugins.listUi().some((u) => u.pluginId === TERMINAL_PLUGIN_ID),
      false,
      'terminal UI contributions must disappear immediately on disable',
    )
    assert.equal(
      kernel.plugins
        .consumeCapability(HELMX_SEARCH_CAPABILITY_ID)
        .some((p) => p.pluginId === TERMINAL_PLUGIN_ID),
      false,
      'terminal search provider must be released on disable',
    )
    assert.equal(
      kernel.plugins
        .consumeCapability(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID)
        .some((p) => p.pluginId === TERMINAL_PLUGIN_ID),
      false,
      'terminal context resolver must be released on disable',
    )

    // Real tmux sessions MUST remain alive on the OS after --force disable!
    assert.equal(tmuxSocketExists(termLocal.ownerId, termLocal.tmuxSessionName), true)
    assert.equal(tmuxSocketExists(termRemote.ownerId, termRemote.tmuxSessionName), true)

    // Re-enable before Hub restart so persisted enabled state is true for restart test.
    await kernel.plugins.enable(TERMINAL_PLUGIN_ID)
    await daemon.close()
    daemon = undefined
    await hubEnv.close()
    hubEnv = undefined

    // -----------------------------------------------------------------------
    // 9. Hub restart `reconcile()` recovers surviving local tmux session + `close` cleanup
    // -----------------------------------------------------------------------
    hubEnv2 = await openHubHttpEnv({
      dataDir: hubDir,
      cwd: workDir,
      swallowCloseError: true,
    })

    // Write unique marker before verifying re-attached local session history survives restart.
    const listedAfterRestart = (await hubEnv2.kernel.plugins.invokeAction(
      TERMINAL_PLUGIN_ID,
      'list',
      {},
    )) as { items: TerminalViewItem[] }
    const recoveredLocal = listedAfterRestart.items.find((i) => i.id === termLocal.id)
    assert.ok(recoveredLocal !== undefined, 'local terminal must persist across Hub restart')
    assert.equal(recoveredLocal.processState, 'running')

    // Send & read on recovered local terminal to prove control pipe re-attached live.
    await hubEnv2.kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'send', {
      id: termLocal.id,
      text: 'echo AFTER_HUB_RESTART_OK',
      enter: true,
    })
    await waitFor(
      async () => {
        const r = (await hubEnv2!.kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'read', {
          id: termLocal.id,
        })) as TerminalReadResult
        return r.source === 'live_tmux' && r.content.includes('AFTER_HUB_RESTART_OK')
      },
      { timeoutMs: 5_000, intervalMs: 50, message: 'reconciled terminal must remain interactive after Hub restart' },
    )

    // Close local terminal -> tmux session must be destroyed cleanly.
    const closeLocal = (await hubEnv2.kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'close', {
      id: termLocal.id,
    })) as { closed: boolean; tombstoned: boolean }
    assert.equal(closeLocal.closed, true)
    assert.equal(closeLocal.tombstoned, false)
    assert.equal(tmuxSocketExists(termLocal.ownerId, termLocal.tmuxSessionName), false)

    // Offline node -> `list_workspace_files` and `read` with `offset`/`grep` reject honestly with 409 node_offline
    await assert.rejects(
      hubEnv2.kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'list_workspace_files', {
        id: termRemote.id,
      }),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_offline' && err.status === 409,
    )
    await assert.rejects(
      hubEnv2.kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'read', {
        id: termRemote.id,
        offset: 10,
      }),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_offline' && err.status === 409,
    )
    await assert.rejects(
      hubEnv2.kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'read', {
        id: termRemote.id,
        grep: 'E2E_LINE',
      }),
      (err: unknown) => err instanceof HelmxError && err.code === 'node_offline' && err.status === 409,
    )
    const offlineTail = (await hubEnv2.kernel.plugins.invokeAction(TERMINAL_PLUGIN_ID, 'read', {
      id: termRemote.id,
      lines: 20,
    })) as TerminalReadResult
    assert.equal(offlineTail.source, 'cached_tail')
    assert.equal(offlineTail.offset, 0)
    assert.equal(offlineTail.alternateScreen, false)

    // Close remote terminal while node is offline -> written as closing tombstone.
    const closeRemoteOffline = (await hubEnv2.kernel.plugins.invokeAction(
      TERMINAL_PLUGIN_ID,
      'close',
      { id: termRemote.id },
    )) as { closed: boolean; tombstoned: boolean }
    assert.equal(closeRemoteOffline.closed, true)
    assert.equal(closeRemoteOffline.tombstoned, true)
  },
)

test('builtin:terminal recent_workspaces aggregates terminals and profiles (excluding conversations) while strictly enforcing Profile.restrictToCwd', async () => {
  const env = await openHubTestEnv({ prefix: 'helmx-term-workspaces-' })
  try {
    const dirA = await makeTempDir('helmx-ws-a-')
    const dirB = await makeTempDir('helmx-ws-b-')
    const dirConvOnly = await makeTempDir('helmx-ws-conv-only-')
    try {
      await env.kernel.profiles.save({
        id: 'ws-profile-a',
        name: 'Workspace A',
        nodeId: 'local',
        cwd: dirA,
        restrictToCwd: true,
      })
      await env.kernel.profiles.save({
        id: 'ws-profile-b',
        name: 'Workspace B',
        nodeId: 'local',
        cwd: dirB,
      })
      const convA = await env.kernel.conversations.createConversation({
        title: 'Conv A',
        profileId: 'ws-profile-a',
        nodeId: 'local',
        cwd: dirA,
      })
      await env.kernel.conversations.createConversation({
        title: 'Conv Only Dir',
        profileId: 'ws-profile-b',
        nodeId: 'local',
        cwd: dirConvOnly,
      })

      // Global call discovers profile workspaces and excludes conversation-only directories
      const globalRes = (await env.kernel.plugins.invokeAction(
        TERMINAL_PLUGIN_ID,
        'recent_workspaces',
        { limit: 20 },
      )) as TerminalRecentWorkspacesResult
      const globalCwds = new Set(globalRes.items.map((i) => i.cwd))
      assert.equal(globalCwds.has(dirA), true)
      assert.equal(globalCwds.has(dirB), true)
      assert.equal(globalCwds.has(dirConvOnly), false)
      const itemA = globalRes.items.find((i) => i.cwd === dirA)
      assert.ok(itemA !== undefined)
      assert.deepEqual(itemA.sources, ['profile'])

      // Restricted conversation scope ONLY sees its own workspace (dirB is strictly filtered out)
      const scopedRes = (await env.kernel.plugins.invokeAction(
        TERMINAL_PLUGIN_ID,
        'recent_workspaces',
        { limit: 20 },
        { conversationId: convA.id },
      )) as TerminalRecentWorkspacesResult
      const scopedCwds = new Set(scopedRes.items.map((i) => i.cwd))
      assert.equal(scopedCwds.has(dirA), true)
      assert.equal(scopedCwds.has(dirB), false)
    } finally {
      await cleanupDir(dirA)
      await cleanupDir(dirB)
      await cleanupDir(dirConvOnly)
    }
  } finally {
    await env.close()
  }
})
