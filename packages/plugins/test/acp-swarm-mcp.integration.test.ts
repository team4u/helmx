/**
 * Cross-track end-to-end integration test for `builtin:acp` Phase 1 + Phase 2:
 *
 * Runs a REAL Hub (`createHelmx` + `@helmx/hub-http` `startHub` on `127.0.0.1:0`) with:
 * - REAL `builtin:acp`, `builtin:swarm`, `builtin:workflow`, `builtin:worktree`
 * - REAL `hxr~` scoped process tokens (`ProcessTokenAuthority`)
 * - REAL Streamable HTTP `/api/mcp` endpoint (`POST /api/mcp`, `GET /api/mcp` 405, `Origin` 403)
 * - Deterministic Fake ACP CLI (`acp-fake-cli.mjs`) that receives `session/new.mcpServers`
 *   and actually `fetch`es `POST /api/mcp` (`initialize`, `notifications/initialized`,
 *   `tools/list`, `tools/call` `swarm_board_post`).
 *
 * Verifies:
 * 1. Phase 1 E2E: `builtin:acp.probe` + `builtin:acp.save` -> `subagent({ model: 'acp/<agent>/<model>', isolation: 'worktree' })`
 *    -> real git worktree + native child conversation -> warm `resume` -> `park` -> cold `session/resume`
 *    preserving the same worktree and re-applying model/effort.
 * 2. Phase 2 E2E: Swarm `dispatch_worker({ model: 'acp/<agent>/<model>', isolation: 'worktree' })` ->
 *    real `hxr~` token injected in `session/new.mcpServers` -> Fake ACP CLI calls real `/api/mcp` ->
 *    narrow flat tool list excludes `core:asks.answer` / `credentials.*` / `ui` actions ->
 *    `tools/call swarm_board_post` stamps unforgeable `callerPrincipal` -> board post lands ->
 *    coordinator automatically wakes with `<swarm_board_report>` -> `swarm_inspect_worker` reads ACP trajectory ->
 *    `swarm_archive_worker` disposes session and revokes the `hxr~` token (`401` on replay).
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { createHelmx } from '../../hub/src/app.js'
import { startHub } from '@helmx/hub-http'
import { HelmxError } from '@helmx/protocol'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { makeFauxProvider } from './helpers/plugin-test-env.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const FAKE_ACP_CLI = join(HERE, 'acp-fake-cli.mjs')

function initGitRepo(repoDir: string): void {
  mkdirSync(repoDir, { recursive: true })
  writeFileSync(join(repoDir, 'README.md'), '# ACP Swarm MCP Integration Repo\n', 'utf8')
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@helmx.local'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Helmx Test'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })
}

async function waitFor<T>(
  check: () => T | Promise<T>,
  opts: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<NonNullable<T>> {
  const timeoutMs = opts.timeoutMs ?? 20_000
  const intervalMs = opts.intervalMs ?? 50
  const deadline = Date.now() + timeoutMs
  let lastErr: unknown
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value !== undefined && value !== null && value !== false) {
        return value as NonNullable<T>
      }
    } catch (err) {
      lastErr = err
    }
    await new Promise((r) => setTimeout(r, intervalMs))
  }
  throw new Error(
    `waitFor(${opts.label ?? 'condition'}) timed out after ${timeoutMs}ms${lastErr ? `: ${String(lastErr)}` : ''}`,
  )
}

function readStateEvents(stateFile: string): Array<Record<string, unknown>> {
  if (!existsSync(stateFile)) return []
  try {
    return JSON.parse(readFileSync(stateFile, 'utf8')) as Array<Record<string, unknown>>
  } catch {
    return []
  }
}

async function openRealHubStack(prefix: string) {
  const rootDir = mkdtempSync(join(tmpdir(), prefix))
  const dataDir = join(rootDir, 'data')
  const repoDir = join(rootDir, 'repo')
  mkdirSync(dataDir, { recursive: true })
  initGitRepo(repoDir)

  const faux = makeFauxProvider()
  const app = await createHelmx({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    cwd: repoDir,
    model: 'faux/faux-1',
    providers: [faux.provider],
    externalSkillRoots: [],
  })
  // Disable auto-title so background title generation does not steal scripted faux responses.
  await app.kernel.plugins.disable('builtin:title')
  const hub = await startHub({ kernel: app.kernel as never, port: 0 })

  const setupRes = await fetch(`${hub.url}/api/auth/setup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'integration-test-password-123' }),
  })
  assert.equal(setupRes.status, 200, 'Hub /api/auth/setup should succeed')
  const userToken = (JSON.parse(await setupRes.text()) as { token: string }).token

  const rootConv = app.kernel.conversations
    .listConversations()
    .find((c) => c.profileId === 'assistant' && c.parentConversationId === undefined)
  assert.ok(rootConv !== undefined, 'Expected default top-level assistant conversation')

  return {
    rootDir,
    dataDir,
    repoDir,
    faux,
    app,
    kernel: app.kernel,
    hub,
    userToken,
    rootConvId: rootConv.id,
    async close() {
      await hub.close().catch(() => {})
      await app.close().catch(() => {})
      rmSync(rootDir, { recursive: true, force: true })
    },
  }
}

test('Phase 1 E2E: real Hub probe/save + subagent(model: acp/...) + real worktree + warm resume + park + cold session/resume', async () => {
  const stack = await openRealHubStack('helmx-acp-p1-e2e-')
  const stateFile = join(stack.rootDir, 'p1-state.json')
  try {
    const { kernel, faux, rootConvId } = stack

    // 1. Probe Fake ACP CLI through real builtin:acp.probe
    const probed = (await kernel.plugins.invokeAction('builtin:acp', 'probe', {
      nodeId: 'local',
      command: process.execPath,
      args: [FAKE_ACP_CLI],
      env: { FAKE_ACP_STATE_FILE: stateFile },
    })) as { ok: boolean; resumable: boolean; supportsMcpHttp?: boolean; availableModels: Array<{ id: string }> }
    assert.equal(probed.ok, true)
    assert.equal(probed.resumable, true)
    assert.equal(probed.supportsMcpHttp, true)
    assert.ok(probed.availableModels.some((m) => m.id === 'fake-model-1'))

    // 2. Save configured agent with whitelisted models
    await kernel.plugins.invokeAction('builtin:acp', 'save', {
      id: 'fake-p1',
      name: 'Fake ACP Phase 1',
      enabled: true,
      defaultNodeId: 'local',
      command: process.execPath,
      args: [FAKE_ACP_CLI],
      env: { FAKE_ACP_STATE_FILE: stateFile },
      approvalMode: 'auto',
      selectedModels: probed.availableModels,
      defaultModelId: 'fake-model-1',
    })

    // 3. Initial subagent dispatch with isolation: 'worktree'
    const capturedUserTexts: string[] = []
    const capturedToolResults: string[] = []
    faux.setResponses([
      () =>
        fauxAssistantMessage(
          [
            fauxToolCall('subagent', {
              model: 'acp/fake-p1/fake-model-1',
              effort: 'high',
              isolation: 'worktree',
              prompt: 'phase1-initial-worktree-task',
            }),
          ],
          { stopReason: 'toolUse' },
        ),
      (ctx) => {
        const lastTool = [...ctx.messages].reverse().find((m) => m.role === 'toolResult')
        capturedToolResults.push(typeof lastTool?.content === 'string' ? lastTool.content : JSON.stringify(lastTool?.content))
        return fauxAssistantMessage('Dispatched ACP worktree subagent in background.')
      },
      (ctx) => {
        const lastUser = [...ctx.messages].reverse().find((m) => m.role === 'user')
        capturedUserTexts.push(typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content))
        return fauxAssistantMessage('Received initial ACP subagent completion.')
      },
    ])

    await kernel.conversations.submitInput(rootConvId, 'Run phase 1 ACP worktree task')
    await waitFor(() => capturedUserTexts.length >= 1, { timeoutMs: 20_000, label: 'phase1 initial wakeup' })
    await kernel.conversations.waitForIdle(rootConvId)

    const initialWakeText = capturedUserTexts[0]!
    assert.ok(initialWakeText.includes('phase1-initial-worktree-task'), `wakeup should include echo: ${initialWakeText}`)
    const childConv = kernel.conversations
      .listConversations()
      .find((c) => c.parentConversationId === rootConvId)
    assert.ok(childConv !== undefined, 'Expected native child conversation created for ACP subagent')
    const childConvId = String(childConv.id)

    // Verify worktree was actually created
    const wtList = (await kernel.plugins.invokeAction('builtin:worktree', 'list_worktrees', {})) as {
      worktrees: Array<{ id: string; path: string; branch: string }>
    }
    assert.equal(wtList.worktrees.length, 1, 'Expected 1 managed worktree created for ACP subagent')
    const worktreePath = wtList.worktrees[0]!.path
    assert.ok(existsSync(worktreePath), 'Managed worktree directory should exist on disk')

    const eventsAfterInit = readStateEvents(stateFile)
    const sessionNewEvents = eventsAfterInit.filter((e) => e['event'] === 'session/new')
    const sessionNewEv = sessionNewEvents[sessionNewEvents.length - 1]
    assert.equal(sessionNewEv?.['cwd'], worktreePath, 'ACP session/new cwd must match the allocated worktree path')
    const initPid = Number(sessionNewEv?.['pid'])
    assert.ok(initPid > 0)

    // Inspect public `acp_turns` trace on child conversation
    const childTurnsDoc = kernel.plugins.getPublicSessionDoc('builtin:acp', 'acp_turns', childConv.id).value as {
      turns: Array<{ cwd: string; toolSteps: unknown[]; usage?: { inputTokens?: number } }>
    }
    assert.equal('activeTurn' in childTurnsDoc, false)
    assert.equal(childTurnsDoc.turns.length, 1)
    assert.equal(childTurnsDoc.turns[0]!.cwd, worktreePath)
    assert.ok(childTurnsDoc.turns[0]!.toolSteps.length >= 1)
    assert.equal(childTurnsDoc.turns[0]!.usage?.inputTokens, 100)

    // 4. Warm resume on the same child conversation (reuses hot process + same worktree)
    faux.setResponses([
      () =>
        fauxAssistantMessage(
          [
            fauxToolCall('subagent', {
              resume: childConvId,
              prompt: 'phase1-warm-resume-task',
            }),
          ],
          { stopReason: 'toolUse' },
        ),
      () => fauxAssistantMessage('Warm resume dispatched.'),
      (ctx) => {
        const lastUser = [...ctx.messages].reverse().find((m) => m.role === 'user')
        capturedUserTexts.push(typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content))
        return fauxAssistantMessage('Warm resume finished.')
      },
    ])
    await kernel.conversations.submitInput(rootConvId, 'Follow up warm')
    await waitFor(() => capturedUserTexts.length >= 2, { label: 'phase1 warm resume wakeup' })
    await kernel.conversations.waitForIdle(rootConvId)
    assert.ok(capturedUserTexts[1]!.includes(`pid=${initPid}`), `warm resume should reuse process pid=${initPid}`)
    assert.ok(capturedUserTexts[1]!.includes('phase1-warm-resume-task'))

    // 5. Park idle processes, then cold resume via session/resume keeping same worktree
    const parked = (await kernel.plugins.invokeAction('builtin:acp', 'park', {
      agentId: 'fake-p1',
    })) as { parkedProcesses: number; busySkipped: number }
    assert.equal(parked.parkedProcesses, 1)
    assert.equal(parked.busySkipped, 0)

    faux.setResponses([
      () =>
        fauxAssistantMessage(
          [
            fauxToolCall('subagent', {
              resume: childConvId,
              model: 'acp/fake-p1/fake-model-2',
              effort: 'low',
              prompt: 'phase1-cold-resume-task',
            }),
          ],
          { stopReason: 'toolUse' },
        ),
      () => fauxAssistantMessage('Cold resume dispatched.'),
      (ctx) => {
        const lastUser = [...ctx.messages].reverse().find((m) => m.role === 'user')
        capturedUserTexts.push(typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content))
        return fauxAssistantMessage('Cold resume finished.')
      },
    ])
    await kernel.conversations.submitInput(rootConvId, 'Follow up cold after park')
    await waitFor(() => capturedUserTexts.length >= 3, { label: 'phase1 cold resume wakeup' })
    await kernel.conversations.waitForIdle(rootConvId)

    const coldWakeText = capturedUserTexts[2]!
    assert.ok(coldWakeText.includes('phase1-cold-resume-task'))
    assert.ok(coldWakeText.includes('model=fake-model-2'), `cold resume must re-apply model: ${coldWakeText}`)
    assert.ok(coldWakeText.includes('thinking=low'), `cold resume must re-apply thinking level: ${coldWakeText}`)
    assert.ok(!coldWakeText.includes(`pid=${initPid}`), 'cold resume after park should spawn a fresh process')

    const eventsAfterCold = readStateEvents(stateFile)
    const resumeEv = eventsAfterCold.find((e) => e['event'] === 'session/resume')
    assert.ok(resumeEv !== undefined, 'Expected cold resume to call ACP session/resume')
    assert.equal(resumeEv?.['cwd'], worktreePath, 'Cold resume must keep the original worktree cwd')
  } finally {
    await stack.close()
  }
})

test('Phase 2 E2E: real Hub /api/mcp + hxr~ scoped token + Swarm external ACP member -> board_post -> coordinator wakeup + archive revocation', async () => {
  const stack = await openRealHubStack('helmx-acp-p2-e2e-')
  const stateFile = join(stack.rootDir, 'p2-state.json')
  try {
    const { kernel, hub, userToken, faux, rootConvId } = stack

    // 1. Verify /api/mcp transport guards directly on real Hub
    const getMcpRes = await fetch(`${hub.url}/api/mcp`, {
      method: 'GET',
      headers: { authorization: `Bearer ${userToken}` },
    })
    assert.equal(getMcpRes.status, 405, 'GET /api/mcp must return 405 Method Not Allowed')

    const crossOriginRes = await fetch(`${hub.url}/api/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${userToken}`,
        'content-type': 'application/json',
        origin: 'https://evil.example',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    })
    assert.equal(crossOriginRes.status, 403, 'Cross-origin POST /api/mcp must return 403')

    // 2. Configure ACP agent with FAKE_ACP_MCP_SWARM=1 so it exercises real POST /api/mcp
    await kernel.plugins.invokeAction('builtin:acp', 'save', {
      id: 'fake-swarm',
      name: 'Fake ACP Swarm Worker',
      enabled: true,
      defaultNodeId: 'local',
      command: process.execPath,
      args: [FAKE_ACP_CLI],
      env: {
        FAKE_ACP_STATE_FILE: stateFile,
        FAKE_ACP_MCP_SWARM: '1',
      },
      approvalMode: 'auto',
      selectedModels: [{ id: 'fake-model-1', displayName: 'Fake Model 1' }],
      defaultModelId: 'fake-model-1',
    })

    // 3. Coordinator creates a Swarm group and dispatches an external ACP member with worktree isolation
    const coordinatorReportEnvelopes: string[] = []
    faux.setResponses([
      () =>
        fauxAssistantMessage(
          [
            fauxToolCall('swarm_create_group', {
              title: 'ACP MCP Integration Swarm',
              objective: 'Verify external ACP worker posts back through real /api/mcp',
            }),
          ],
          { stopReason: 'toolUse' },
        ),
      () =>
        fauxAssistantMessage(
          [
            fauxToolCall('swarm_dispatch_worker', {
              name: 'acp-coder',
              model: 'acp/fake-swarm/fake-model-1',
              isolation: 'worktree',
              prompt: 'Complete your slice and publish done to coordinator via swarm_board_post.',
            }),
          ],
          { stopReason: 'toolUse' },
        ),
      () => fauxAssistantMessage('Dispatched external ACP Swarm member @acp-coder.'),
      (ctx) => {
        const lastUser = [...ctx.messages].reverse().find((m) => m.role === 'user')
        const text = typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content)
        coordinatorReportEnvelopes.push(text)
        return fauxAssistantMessage('Coordinator received @acp-coder board report.')
      },
    ])

    await kernel.conversations.submitInput(rootConvId, 'Start Swarm with external ACP coder')

    // Wait for coordinator to automatically wake up from @acp-coder's /api/mcp swarm_board_post
    await waitFor(() => coordinatorReportEnvelopes.length >= 1, {
      timeoutMs: 25_000,
      label: 'coordinator wakeup from ACP MCP board_post',
    })
    await kernel.conversations.waitForIdle(rootConvId)

    // 4. Verify the Fake ACP CLI actually spoke to real /api/mcp with a real hxr~ scoped token
    const events = readStateEvents(stateFile)
    const mcpFlow = events.find((e) => e['event'] === 'mcp_swarm_flow')
    assert.ok(mcpFlow !== undefined, `Expected mcp_swarm_flow event in ${JSON.stringify(events)}`)
    assert.equal(mcpFlow['url'], `${hub.url}/api/mcp`)
    assert.equal(mcpFlow['initStatus'], 200, 'MCP initialize must succeed (200)')
    assert.equal(mcpFlow['listStatus'], 200, 'MCP tools/list must succeed (200)')
    assert.equal(mcpFlow['callStatus'], 200, 'MCP tools/call swarm_board_post must succeed (200)')

    const authHeader = String(mcpFlow['authHeader'] ?? '')
    assert.ok(authHeader.startsWith('Bearer hxr~'), `Expected Bearer hxr~ scoped token, got: ${authHeader.slice(0, 20)}`)

    const toolNames = (mcpFlow['toolNames'] ?? []) as string[]
    assert.ok(toolNames.includes('swarm_board_post'), `tools/list must include swarm_board_post: ${toolNames.join(',')}`)
    assert.ok(toolNames.includes('swarm_board_read'), `tools/list must include swarm_board_read: ${toolNames.join(',')}`)
    assert.ok(toolNames.includes('swarm_board_status'), `tools/list must include swarm_board_status: ${toolNames.join(',')}`)
    assert.ok(toolNames.includes('swarm_inspect_worker'), `tools/list must include swarm_inspect_worker: ${toolNames.join(',')}`)
    assert.ok(toolNames.includes('helmx_action'), `default assistant Swarm worker (>12 active plugin actions) must also expose helmx_action: ${toolNames.join(',')}`)
    // Security hard blacklist: never expose asks.answer/cancel, credentials.*, or ui-only actions
    assert.equal(toolNames.some((n) => n.includes('asks_answer') || n.includes('asks.answer')), false)
    assert.equal(toolNames.some((n) => n.includes('credentials')), false)
    assert.equal(toolNames.some((n) => n.includes('complete_board_members')), false)

    // 5. Verify coordinator report envelope contains @acp-coder's real board post
    const reportText = coordinatorReportEnvelopes[0]!
    assert.ok(reportText.includes('<swarm_board_report'), `Expected <swarm_board_report>, got: ${reportText}`)
    assert.ok(reportText.includes('@acp-coder'), `Report should identify @acp-coder: ${reportText}`)
    assert.ok(reportText.includes('ACP MCP turn 1 complete'), `Report should carry MCP post body: ${reportText}`)

    // 6. Verify board_status & inspect_worker on the real Swarm group (single-track standard conversation!)
    const status = (await kernel.plugins.invokeAction(
      'builtin:swarm',
      'board_status',
      {},
      { conversationId: rootConvId },
    )) as {
      group: { id: string }
      members: Array<{
        name: string
        conversationId?: number
        driver?: string
        agentType?: string
        executionId?: string
        worktreeId?: string
      }>
      posts: Array<{ from: string; kind: string; body: string }>
    }
    const coderMember = status.members.find((m) => m.name === 'acp-coder')
    assert.ok(coderMember !== undefined)
    assert.equal(typeof coderMember.conversationId, 'number')
    assert.equal(coderMember.driver, undefined)
    assert.equal(coderMember.agentType, undefined)
    assert.equal(coderMember.executionId, undefined)
    assert.ok(coderMember.worktreeId !== undefined, 'ACP Swarm member should have an acquired worktree')
    assert.ok(
      status.posts.some((p) => p.from === 'acp-coder' && p.kind === 'done' && p.body.includes('ACP MCP turn 1 complete')),
      'Board must contain done post attributed to @acp-coder via unforgeable callerPrincipal',
    )

    const inspected = (await kernel.plugins.invokeAction(
      'builtin:swarm',
      'inspect_worker',
      { groupId: status.group.id, name: 'acp-coder' },
      { conversationId: rootConvId },
    )) as {
      conversationId?: number
      driver?: string
      agentType?: string
      executionId?: string
      recentEntries: Array<{ text: string }>
    }
    assert.equal(inspected.conversationId, coderMember.conversationId)
    assert.equal(inspected.driver, undefined)
    assert.equal(inspected.agentType, undefined)
    assert.equal(inspected.executionId, undefined)

    // Verify captured hxr~ token works BEFORE archive (sanity check)
    const preArchivePing = await fetch(`${hub.url}/api/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: authHeader,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' }),
    })
    assert.equal(preArchivePing.status, 200, 'hxr~ token should still be valid while member is active')

    // 7. Archive external member -> disposes ACP session and revokes hxr~ token immediately
    //    The member's settle tail (group meta write + quiescence check) can outlive the coordinator's
    //    report turn; while it settles archive_worker honestly rejects 409 swarm_worker_busy — wait it out.
    const archived = await waitFor(async () => {
      try {
        return (await kernel.plugins.invokeAction(
          'builtin:swarm',
          'archive_worker',
          { groupId: status.group.id, name: 'acp-coder' },
          { conversationId: rootConvId },
        )) as { archived: boolean }
      } catch (err) {
        if (err instanceof HelmxError && err.code === 'swarm_worker_busy') return undefined
        throw err
      }
    }, { label: 'archive_worker after @acp-coder settles' })
    assert.equal(archived.archived, true)

    const postArchivePing = await fetch(`${hub.url}/api/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: authHeader,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 100, method: 'ping' }),
    })
    assert.equal(postArchivePing.status, 401, 'Revoked hxr~ token must be rejected with 401 after archive/dispose')
  } finally {
    await stack.close()
  }
})

test('Phase 1 E2E MCP: default assistant subagent(model: acp/...) mounts /api/mcp, exposes builtin:notes via helmx_action, and revokes on park', async () => {
  const stack = await openRealHubStack('helmx-acp-p1-mcp-')
  const stateFile = join(stack.rootDir, 'p1-mcp-state.json')
  try {
    const { kernel, hub, faux, rootConvId } = stack

    await kernel.plugins.invokeAction('builtin:acp', 'save', {
      id: 'fake-sub-mcp',
      name: 'Fake ACP Subagent MCP',
      enabled: true,
      defaultNodeId: 'local',
      command: process.execPath,
      args: [FAKE_ACP_CLI],
      env: {
        FAKE_ACP_STATE_FILE: stateFile,
        FAKE_ACP_MCP_SUBAGENT: '1',
      },
      approvalMode: 'auto',
      selectedModels: [{ id: 'fake-model-1', displayName: 'Fake Model 1' }],
      defaultModelId: 'fake-model-1',
    })

    // Turn 1: parent assistant (skills: undefined -> all active business plugins enabled) spawns ACP subagent
    faux.setResponses([
      () =>
        fauxAssistantMessage(
          [
            fauxToolCall('subagent', {
              label: 'MCP notes check',
              model: 'acp/fake-sub-mcp/fake-model-1',
              background: false,
              prompt: 'Discover and call builtin:notes via MCP.',
            }),
          ],
          { stopReason: 'toolUse' },
        ),
      () => fauxAssistantMessage('Subagent MCP turn 1 done.'),
    ])
    await kernel.conversations.submitInput(rootConvId, 'Run ACP subagent with MCP')
    await kernel.conversations.waitForIdle(rootConvId)

    const events1 = readStateEvents(stateFile)
    const mcpFlow1 = events1.find((e) => e['event'] === 'mcp_subagent_flow')
    assert.ok(mcpFlow1 !== undefined, `Expected mcp_subagent_flow event in ${JSON.stringify(events1)}`)
    assert.equal(mcpFlow1['url'], `${hub.url}/api/mcp`)
    assert.equal(mcpFlow1['initStatus'], 200)
    assert.equal(mcpFlow1['listStatus'], 200)
    assert.equal(mcpFlow1['discoverStatus'], 200)
    assert.equal(mcpFlow1['invokeStatus'], 200)

    const token1 = String(mcpFlow1['authHeader'] ?? '')
    assert.ok(token1.startsWith('Bearer hxr~'))

    const tools = (mcpFlow1['tools'] ?? []) as Array<{ name: string; description: string }>
    assert.deepEqual(tools.map((t) => t.name), ['helmx_action'])
    assert.ok(
      tools[0]!.description.includes('builtin:notes ('),
      `helmx_action description must summarize permitted builtin:notes plugin, got: ${tools[0]!.description}`,
    )
    assert.equal(tools[0]!.description.includes('builtin:swarm'), false)
    assert.equal(tools[0]!.description.includes('builtin:workflow'), false)
    assert.equal(tools[0]!.description.includes('builtin:acp'), false)

    const discoverText = String(mcpFlow1['discoverText'] ?? '')
    assert.ok(discoverText.includes('builtin:notes.vaults'), `Expected notes actions in discover output: ${discoverText}`)
    assert.ok(discoverText.includes('builtin:notes.create'), `Expected notes.create in discover output: ${discoverText}`)
    const invokePayload = mcpFlow1['invokeResult'] as { result?: { isError?: boolean; content?: Array<{ text: string }> } }
    assert.equal(invokePayload?.result?.isError, undefined, `Expected builtin:notes.vaults call to succeed: ${JSON.stringify(invokePayload)}`)

    // Token1 is valid while warm process is alive
    const preParkPing = await fetch(`${hub.url}/api/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: token1 },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping' }),
    })
    assert.equal(preParkPing.status, 200)

    // Park revokes token1 immediately
    await kernel.plugins.invokeAction('builtin:acp', 'park', { agentId: 'fake-sub-mcp' })
    const postParkPing = await fetch(`${hub.url}/api/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: token1 },
      body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping' }),
    })
    assert.equal(postParkPing.status, 401, 'Subagent hxr~ token must be revoked on park')
  } finally {
    await stack.close()
  }
})

test('T9/T10 E2E: top-level human ACP conversation mounts /api/mcp with hxr~ token, enforces route & self-mutation guards, and dispatches background subagent via builtin:workflow.subagent', async () => {
  const stack = await openRealHubStack('helmx-acp-t9-t10-e2e-')
  const stateFile = join(stack.rootDir, 't9-t10-state.json')
  try {
    const { kernel, hub, faux, rootConvId } = stack

    await kernel.plugins.invokeAction('builtin:acp', 'save', {
      id: 'fake-top',
      name: 'Fake Top-Level ACP',
      enabled: true,
      defaultNodeId: 'local',
      command: process.execPath,
      args: [FAKE_ACP_CLI],
      env: {
        FAKE_ACP_STATE_FILE: stateFile,
        FAKE_ACP_MCP_TOPLEVEL: '1',
        FAKE_ACP_SELF_CONV_ID: String(rootConvId),
      },
      approvalMode: 'auto',
      selectedModels: [{ id: 'fake-model-1', displayName: 'Fake Model 1' }],
      defaultModelId: 'fake-model-1',
    })

    // Switch top-level human conversation directly onto acp/fake-top/fake-model-1
    await kernel.conversations.updateConversation(rootConvId, {
      model: 'acp/fake-top/fake-model-1',
    })

    // Script child subagent's response on faux/faux-1
    faux.setResponses([() => fauxAssistantMessage('child-from-top-acp-mcp-done')])

    await kernel.conversations.submitInput(rootConvId, 'Dispatch child subagent via MCP')

    // Wait for background subagent completion report to automatically wake rootConvId on turn 2
    const wakeupEv = await waitFor(
      () => readStateEvents(stateFile).find((e) => e['event'] === 'mcp_toplevel_wakeup'),
      { timeoutMs: 25_000, label: 'top-level ACP automatic subagent report wakeup' },
    )
    await kernel.conversations.waitForIdle(rootConvId)

    const events = readStateEvents(stateFile)
    const flow = events.find((e) => e['event'] === 'mcp_toplevel_flow')
    assert.ok(flow !== undefined, `Expected mcp_toplevel_flow event in ${JSON.stringify(events)}`)
    assert.equal(flow['url'], `${hub.url}/api/mcp`)
    assert.equal(flow['initStatus'], 200)
    assert.equal(flow['listStatus'], 200)

    const authHeader = String(flow['authHeader'] ?? '')
    assert.ok(authHeader.startsWith('Bearer hxr~'), `Expected hxr~ token, got: ${authHeader.slice(0, 20)}`)

    // T9: non-whitelisted HTTP route blocked with 403 process_token_action_forbidden
    assert.equal(flow['forbiddenRouteStatus'], 403, 'hxr~ token must not access /api/conversations')
    assert.ok(
      String(flow['forbiddenRouteText'] ?? '').includes('process_token_action_forbidden'),
      `Expected process_token_action_forbidden, got: ${String(flow['forbiddenRouteText'])}`,
    )

    // T9: top-level main conversation discovers workflow (subagent + run_graph) & swarm while keeping denylist
    const discoverWfText = String(flow['discoverWfText'] ?? '')
    assert.ok(discoverWfText.includes('builtin:workflow.subagent'), `Expected builtin:workflow.subagent: ${discoverWfText}`)
    assert.ok(discoverWfText.includes('builtin:workflow.run_graph'), `Expected builtin:workflow.run_graph: ${discoverWfText}`)
    const discoverSwarmText = String(flow['discoverSwarmText'] ?? '')
    assert.ok(discoverSwarmText.includes('builtin:swarm.dispatch_worker'), `Expected builtin:swarm.dispatch_worker: ${discoverSwarmText}`)

    const tools = (flow['tools'] ?? []) as Array<{ name: string; description: string }>
    assert.equal(tools.some((t) => t.name.includes('asks_answer') || t.name.includes('credentials')), false)

    // T9: self-mutation on own conversationId returns 409 self_mutation_forbidden
    const selfAbortText = JSON.stringify(flow['selfAbortResult'] ?? {})
    assert.ok(
      selfAbortText.includes('self_mutation_forbidden'),
      `Expected self_mutation_forbidden on self abort, got: ${selfAbortText}`,
    )

    // T10: human top-level MCP subagent call defaults to background returning runId immediately & wakes parent
    const subagentResult = flow['subagentResult'] as {
      result?: { isError?: boolean; content?: Array<{ text?: string }> }
    }
    assert.notEqual(subagentResult?.result?.isError, true, `subagent MCP call failed: ${JSON.stringify(subagentResult)}`)
    const subagentText = subagentResult?.result?.content?.[0]?.text ?? ''
    assert.ok(subagentText.includes('wf_'), `Expected background runId (wf_*) in MCP response: ${subagentText}`)
    assert.ok(
      String(wakeupEv['promptText'] ?? '').includes('child-from-top-acp-mcp-done'),
      `Expected parent wakeup prompt to carry child report: ${String(wakeupEv['promptText'])}`,
    )
  } finally {
    await stack.close()
  }
})

test('T11 E2E: tier/coding -> acp/... drives default-model inherited subagent(worktree) and Swarm dispatch_worker while rejecting legacy agentType', async () => {
  const stack = await openRealHubStack('helmx-acp-t11-e2e-')
  const stateFile = join(stack.rootDir, 't11-state.json')
  try {
    const { kernel, faux, rootConvId } = stack

    // 1. Save ACP agent with thinking levels & MCP Swarm support
    await kernel.plugins.invokeAction('builtin:acp', 'save', {
      id: 'fake-t11',
      name: 'Fake T11 ACP',
      enabled: true,
      defaultNodeId: 'local',
      command: process.execPath,
      args: [FAKE_ACP_CLI],
      env: {
        FAKE_ACP_STATE_FILE: stateFile,
      },
      approvalMode: 'auto',
      selectedModels: [
        { id: 'fake-model-1', displayName: 'Fake Model 1', supportedThinkingValues: ['low', 'medium', 'high'] },
      ],
      defaultModelId: 'fake-model-1',
    })

    // 2. Bind tier/coding -> acp/fake-t11/fake-model-1 (thinkingLevel: high) & set global defaultModel to tier/coding
    await kernel.plugins.invokeAction('builtin:tiers', 'set', {
      id: 'coding',
      description: 'Coding ACP',
      model: 'acp/fake-t11/fake-model-1',
      thinkingLevel: 'high',
    })
    await assert.rejects(
      () => kernel.models.setDefaultModel(undefined, undefined, 'tier/coding'),
      (err: unknown) => err instanceof HelmxError && err.status === 400 && err.code === 'compaction_model_unsupported',
    )
    // Pin coordinator conversation onto scripted faux/faux-1 before switching global defaultModel to tier/coding
    await kernel.conversations.updateConversation(rootConvId, { model: 'faux/faux-1' })
    await kernel.models.setDefaultModel('tier/coding', undefined, 'faux/faux-1')

    const catalog = await kernel.models.listModels()
    const acpEntry = catalog.models.find((m) => m.provider === 'acp' && m.modelId === 'fake-t11/fake-model-1')
    assert.equal(acpEntry?.executionMode, 'agent_turn')
    const tierEntry = catalog.modelTiers?.find((t) => t.id === 'coding')
    assert.equal(tierEntry?.available, true)
    assert.equal(tierEntry?.executionMode, 'agent_turn')

    // 3. Omitting `model` in subagent inherits global defaultModel (tier/coding -> acp/fake-t11/fake-model-1) + worktree
    const capturedWakeups: string[] = []
    faux.setResponses([
      () =>
        fauxAssistantMessage(
          [
            fauxToolCall('subagent', {
              label: 't11-inherited',
              isolation: 'worktree',
              prompt: 't11-inherited-tier-worktree',
            }),
          ],
          { stopReason: 'toolUse' },
        ),
      () => fauxAssistantMessage('Dispatched inherited tier/coding worktree subagent.'),
      (ctx) => {
        const lastUser = [...ctx.messages].reverse().find((m) => m.role === 'user')
        capturedWakeups.push(typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content))
        return fauxAssistantMessage('Received inherited tier/coding worktree subagent report.')
      },
    ])

    await kernel.conversations.submitInput(rootConvId, 'Run T11 inherited subagent')
    await waitFor(() => capturedWakeups.length >= 1, { timeoutMs: 25_000, label: 'T11 subagent wakeup' })
    await kernel.conversations.waitForIdle(rootConvId)

    const wtList = (await kernel.plugins.invokeAction('builtin:worktree', 'list_worktrees', {})) as {
      worktrees: Array<{ id: string; path: string }>
    }
    assert.equal(wtList.worktrees.length, 1, 'Expected 1 managed worktree for inherited tier/coding subagent')
    const subNewEv = readStateEvents(stateFile).find((e) => e['event'] === 'session/new')
    assert.equal(subNewEv?.['cwd'], wtList.worktrees[0]!.path, 'Inherited subagent must run in allocated worktree')

    // 4. Enable Swarm MCP behavior on fake-t11 and verify Swarm dispatch_worker with model: 'tier/coding'
    await kernel.plugins.invokeAction('builtin:acp', 'save', {
      id: 'fake-t11',
      name: 'Fake T11 ACP',
      enabled: true,
      defaultNodeId: 'local',
      command: process.execPath,
      args: [FAKE_ACP_CLI],
      env: {
        FAKE_ACP_STATE_FILE: stateFile,
        FAKE_ACP_MCP_SWARM: '1',
      },
      approvalMode: 'auto',
      selectedModels: [
        { id: 'fake-model-1', displayName: 'Fake Model 1', supportedThinkingValues: ['low', 'medium', 'high'] },
      ],
      defaultModelId: 'fake-model-1',
    })

    const swarmGroup = (await kernel.plugins.invokeAction(
      'builtin:swarm',
      'create_group',
      { title: 'T11 Tier Swarm', objective: 'Route tier/coding to ACP Swarm driver' },
      { conversationId: rootConvId },
    )) as { groupId: string }

    // Legacy agentType: 'acp:fake-t11' must be explicitly rejected with 400 validation_error
    await assert.rejects(
      () =>
        kernel.plugins.invokeAction(
          'builtin:swarm',
          'dispatch_worker',
          { groupId: swarmGroup.groupId, name: 'legacy-bad', agentType: 'acp:fake-t11', prompt: 'legacy' },
          { conversationId: rootConvId },
        ),
      (err: unknown) => err instanceof HelmxError && err.status === 400 && err.code === 'validation_error',
    )

    faux.setResponses([
      (ctx) => {
        const lastUser = [...ctx.messages].reverse().find((m) => m.role === 'user')
        capturedWakeups.push(typeof lastUser?.content === 'string' ? lastUser.content : JSON.stringify(lastUser?.content))
        return fauxAssistantMessage('Coordinator received tier/coding Swarm report.')
      },
    ])
    const dispatched = (await kernel.plugins.invokeAction(
      'builtin:swarm',
      'dispatch_worker',
      {
        groupId: swarmGroup.groupId,
        name: 'tier-coder',
        model: 'tier/coding',
        isolation: 'worktree',
        prompt: 'Report back via swarm_board_post.',
      },
      { conversationId: rootConvId },
    )) as { workerConversationId?: number; driver?: string; agentType?: string; worktreeId?: string }
    assert.equal(typeof dispatched.workerConversationId, 'number')
    assert.equal(dispatched.driver, undefined)
    assert.equal(dispatched.agentType, undefined)
    assert.ok(dispatched.worktreeId !== undefined)

    await waitFor(() => capturedWakeups.length >= 2, { timeoutMs: 25_000, label: 'T11 Swarm tier wakeup' })
    await kernel.conversations.waitForIdle(rootConvId)
    assert.ok(capturedWakeups[1]!.includes('@tier-coder'))
    assert.ok(capturedWakeups[1]!.includes('ACP MCP turn 1 complete'))
  } finally {
    await stack.close()
  }
})

test('Single-track Swarm+ACP E2E: real Hub MODEL_MCP_READINESS 409, FIFO capacity wait (maxConcurrentSessions: 1), cross-model hot-switch, and forkFrom', async () => {
  const stack = await openRealHubStack('helmx-acp-swarm-single-track-')
  const stateFile = join(stack.rootDir, 'single-track-state.json')
  try {
    const { kernel, faux, rootConvId } = stack

    // 1. Agent without HTTP MCP support -> probe records supportsMcpHttp: false -> Swarm rejects upfront with 409
    await kernel.plugins.invokeAction('builtin:acp', 'save', {
      id: 'no-mcp-agent',
      name: 'No MCP ACP',
      enabled: true,
      defaultNodeId: 'local',
      command: process.execPath,
      args: [FAKE_ACP_CLI],
      env: { FAKE_ACP_MCP_HTTP: '0' },
      approvalMode: 'auto',
      selectedModels: [{ id: 'fake-model-1', displayName: 'Fake Model 1' }],
      defaultModelId: 'fake-model-1',
    })
    const noMcpProbe = (await kernel.plugins.invokeAction('builtin:acp', 'probe', {
      id: 'no-mcp-agent',
    })) as { ok: boolean; supportsMcpHttp?: boolean }
    assert.equal(noMcpProbe.ok, true)
    assert.equal(noMcpProbe.supportsMcpHttp, false)

    // 2. Agent with maxConcurrentSessions: 1 & MCP Swarm support for FIFO async capacity queuing
    await kernel.plugins.invokeAction('builtin:acp', 'save', {
      id: 'cap-one',
      name: 'Cap-1 ACP Swarm',
      enabled: true,
      defaultNodeId: 'local',
      command: process.execPath,
      args: [FAKE_ACP_CLI],
      env: {
        FAKE_ACP_STATE_FILE: stateFile,
        FAKE_ACP_MCP_SWARM: '1',
        FAKE_ACP_DELAY_MS: '80',
      },
      approvalMode: 'auto',
      maxConcurrentSessions: 1,
      selectedModels: [{ id: 'fake-model-1', displayName: 'Fake Model 1' }],
      defaultModelId: 'fake-model-1',
    })

    const group = (await kernel.plugins.invokeAction(
      'builtin:swarm',
      'create_group',
      { title: 'Single-Track Real Hub E2E', objective: 'Readiness 409 + FIFO + hot-switch + forkFrom' },
      { conversationId: rootConvId },
    )) as { groupId: string }

    const convCountBefore = kernel.conversations.listConversations().length
    await assert.rejects(
      () =>
        kernel.plugins.invokeAction(
          'builtin:swarm',
          'dispatch_worker',
          {
            groupId: group.groupId,
            name: 'blocked-no-mcp',
            model: 'acp/no-mcp-agent/fake-model-1',
            isolation: 'worktree',
            prompt: 'Should reject before creating conversation or worktree',
          },
          { conversationId: rootConvId },
        ),
      (err: unknown) => err instanceof HelmxError && err.status === 409 && err.code === 'acp_mcp_http_unsupported',
    )
    assert.equal(
      kernel.conversations.listConversations().length,
      convCountBefore,
      '409 readiness rejection must not create an orphan worker conversation',
    )
    const wtBefore = (await kernel.plugins.invokeAction('builtin:worktree', 'list_worktrees', {})) as {
      worktrees: unknown[]
    }
    assert.equal(wtBefore.worktrees.length, 0, '409 readiness rejection must not leak a worktree')

    // 3. Dispatch two concurrent ACP workers onto cap-one (maxConcurrentSessions: 1) -> both finish via FIFO queue
    faux.setResponses([
      () => fauxAssistantMessage('Coordinator noted FIFO reports.'),
      () => fauxAssistantMessage('Coordinator noted second report.'),
      () => fauxAssistantMessage('Switched native worker response.'),
      () => fauxAssistantMessage('Cross-model forked reviewer response.'),
    ])

    const [w1, w2] = (await Promise.all([
      kernel.plugins.invokeAction(
        'builtin:swarm',
        'dispatch_worker',
        {
          groupId: group.groupId,
          name: 'w1',
          model: 'acp/cap-one/fake-model-1',
          prompt: 'Worker 1 slice via FIFO slot 1',
        },
        { conversationId: rootConvId },
      ),
      kernel.plugins.invokeAction(
        'builtin:swarm',
        'dispatch_worker',
        {
          groupId: group.groupId,
          name: 'w2',
          model: 'acp/cap-one/fake-model-1',
          prompt: 'Worker 2 slice queued FIFO behind w1',
        },
        { conversationId: rootConvId },
      ),
    ])) as [{ workerConversationId: number }, { workerConversationId: number }]

    await waitFor(async () => {
      const st = (await kernel.plugins.invokeAction(
        'builtin:swarm',
        'board_status',
        { groupId: group.groupId },
        { conversationId: rootConvId },
      )) as { posts: Array<{ from: string; kind: string }> }
      const doneFrom = new Set(st.posts.filter((p) => p.kind === 'done').map((p) => p.from))
      return doneFrom.has('w1') && doneFrom.has('w2')
    }, { timeoutMs: 25_000, label: 'both FIFO cap-1 ACP workers post done' })

    await Promise.all([
      kernel.conversations.waitForIdle(w1.workerConversationId),
      kernel.conversations.waitForIdle(w2.workerConversationId),
      kernel.conversations.waitForIdle(rootConvId),
    ])

    // 4. Cross-model hot-switch: switch w1 from acp/cap-one/fake-model-1 -> faux/faux-1
    const switched = (await kernel.plugins.invokeAction(
      'builtin:swarm',
      'switch_worker_model',
      { groupId: group.groupId, name: 'w1', model: 'faux/faux-1' },
      { conversationId: rootConvId },
    )) as { workerConversationId: number; model: string }
    assert.equal(switched.workerConversationId, w1.workerConversationId)
    assert.equal(switched.model, 'faux/faux-1')

    // 5. Cross-model switch back to unsupported ACP agent must reject upfront with 409
    await assert.rejects(
      () =>
        kernel.plugins.invokeAction(
          'builtin:swarm',
          'switch_worker_model',
          { groupId: group.groupId, name: 'w1', model: 'acp/no-mcp-agent/fake-model-1' },
          { conversationId: rootConvId },
        ),
      (err: unknown) => err instanceof HelmxError && err.status === 409 && err.code === 'acp_mcp_http_unsupported',
    )

    // 6. Cross-model forkFrom: fork a native LLM reviewer directly from ACP worker w2
    const forked = (await kernel.plugins.invokeAction(
      'builtin:swarm',
      'dispatch_worker',
      {
        groupId: group.groupId,
        name: 'reviewer',
        forkFrom: 'w2',
        model: 'faux/faux-1',
        access: 'readonly',
        prompt: 'Review w2 work using native LLM.',
      },
      { conversationId: rootConvId },
    )) as { workerConversationId: number; name: string }
    assert.equal(typeof forked.workerConversationId, 'number')
    await kernel.conversations.waitForIdle(forked.workerConversationId)
    const reviewerConv = kernel.conversations.getConversation(forked.workerConversationId)
    assert.equal(reviewerConv.model, 'faux/faux-1')
    assert.equal(reviewerConv.forkedFrom?.conversationId, w2.workerConversationId)
  } finally {
    await stack.close()
  }
})
