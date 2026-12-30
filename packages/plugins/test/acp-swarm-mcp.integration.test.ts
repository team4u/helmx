/**
 * Cross-track end-to-end integration tests for `builtin:acp` Phase 1 + Phase 2:
 * Real Hub (`createHelmx` + `startHub`), real `hxr~` process tokens, real Streamable HTTP `/api/mcp`,
 * real `builtin:swarm`, `builtin:workflow`, `builtin:worktree`, `builtin:tiers`, and `acp-fake-cli.mjs`.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { startHub } from '@helmx/hub-http'
import { HelmxError } from '@helmx/protocol'
import type { WorkflowRunSummary } from '../src/contracts.js'
import { assertRejectsCode, createTempDir, fauxToolMsg, initGitRepo, waitFor } from './helpers/plugin-test-env.js'
import { openHelmxApp } from './helpers/hub-app-harness.js'
import { FAKE_ACP_CLI_PATH, readAcpTrace as readStateEvents, saveFakeAcpAgent } from './helpers/acp-test-harness.js'

const msgText = (msg: { content?: unknown } | undefined): string =>
  typeof msg?.content === 'string' ? msg.content : JSON.stringify(msg?.content)
const lastRoleText = (ctx: { messages: Array<{ role: string; content?: unknown }> }, role: string): string =>
  msgText([...ctx.messages].reverse().find((m) => m.role === role))
const mcpPing = (hubUrl: string, authorization: string, id: number) =>
  fetch(`${hubUrl}/api/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization }, body: JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' }) })

async function openRealHubStack(t: TestContext, prefix: string) {
  const rootDir = createTempDir(t, prefix)
  const [dataDir, repoDir] = [join(rootDir, 'data'), join(rootDir, 'repo')]
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(repoDir, { recursive: true })
  initGitRepo(repoDir)

  const { faux, app, kernel } = await openHelmxApp({ t, dataDir, cwd: repoDir, extra: { externalSkillRoots: [] } })
  await kernel.plugins.disable('builtin:title')
  const hub = await startHub({ kernel: kernel as never, port: 0 })
  t.onTestFinished(() => hub.close().catch(() => {}))

  const setupRes = await fetch(`${hub.url}/api/auth/setup`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: 'integration-test-password-123' }),
  })
  assert.equal(setupRes.status, 200)
  const userToken = (JSON.parse(await setupRes.text()) as { token: string }).token
  const rootConv = kernel.conversations.listConversations().find((c) => c.profileId === 'assistant' && c.parentConversationId === undefined)
  assert.ok(rootConv !== undefined)

  const saveAgent = (id: string, name: string, env: Record<string, string>, extra: Record<string, unknown> = {}) =>
    saveFakeAcpAgent(kernel.plugins, {
      id, name, env, defaultModelId: 'fake-model-1',
      selectedModels: [{ id: 'fake-model-1', displayName: 'Fake Model 1' }], ...extra,
    })
  const swarm = (action: string, input: Record<string, unknown> = {}) =>
    kernel.plugins.invokeAction('builtin:swarm', action, input, { conversationId: rootConv.id })

  return { rootDir, dataDir, repoDir, faux, app, kernel, hub, userToken, rootConvId: rootConv.id, saveAgent, swarm }
}

test('Phase 1 E2E: real Hub probe/save + subagent(model: acp/...) + real worktree + warm resume + park + cold session/resume', async (t) => {
  const { rootDir, kernel, faux, rootConvId, saveAgent, swarm } = await openRealHubStack(t, 'helmx-acp-p1-e2e-')
  const stateFile = join(rootDir, 'p1-state.json')

  const probed = (await kernel.plugins.invokeAction('builtin:acp', 'probe', {
    nodeId: 'local', command: process.execPath, args: [FAKE_ACP_CLI_PATH], env: { FAKE_ACP_STATE_FILE: stateFile },
  })) as { ok: boolean; resumable: boolean; supportsMcpHttp?: boolean; availableModels: Array<{ id: string }> }
  assert.deepEqual([probed.ok, probed.resumable, probed.supportsMcpHttp], [true, true, true])
  assert.ok(probed.availableModels.some((m) => m.id === 'fake-model-1'))

  await saveAgent('fake-p1', 'Fake ACP Phase 1', { FAKE_ACP_STATE_FILE: stateFile }, { selectedModels: probed.availableModels })

  const wakeups: string[] = []
  const runSubagentRound = async (userMsg: string, toolArgs: Record<string, unknown>, expectedCount: number) => {
    faux.setResponses([
      () => fauxToolMsg('subagent', toolArgs),
      () => fauxAssistantMessage('Dispatched.'),
      (ctx) => { wakeups.push(lastRoleText(ctx, 'user')); return fauxAssistantMessage('Received.') },
    ])
    await kernel.conversations.submitInput(rootConvId, userMsg, { requestId: `acp-${expectedCount}` })
    await waitFor(() => wakeups.length >= expectedCount, { timeoutMs: 20_000 })
    await kernel.conversations.waitForIdle(rootConvId)
  }

  await runSubagentRound('Run phase 1 ACP worktree task', { model: 'acp/fake-p1/fake-model-1', effort: 'high', isolation: 'worktree', prompt: 'phase1-initial-worktree-task' }, 1)
  assert.ok(wakeups[0]!.includes('phase1-initial-worktree-task'))
  const childConv = kernel.conversations.listConversations().find((c) => c.parentConversationId === rootConvId)!
  assert.ok(childConv !== undefined)
  const childConvId = String(childConv.id)

  const wtList = (await kernel.plugins.invokeAction('builtin:worktree', 'list_worktrees', {})) as { worktrees: Array<{ path: string }> }
  assert.equal(wtList.worktrees.length, 1)
  const worktreePath = wtList.worktrees[0]!.path
  assert.ok(existsSync(worktreePath))

  const sessionNewEv = readStateEvents(stateFile).filter((e) => e['event'] === 'session/new').at(-1)
  assert.equal(sessionNewEv?.['cwd'], worktreePath)
  const initPid = Number(sessionNewEv?.['pid'])
  assert.ok(initPid > 0)

  const childTurnsDoc = kernel.plugins.getPublicSessionDoc('builtin:acp', 'acp_turns', childConv.id).value as {
    turns: Array<{ cwd: string; toolSteps: unknown[]; usage?: { inputTokens?: number } }>
  }
  assert.equal('activeTurn' in childTurnsDoc, false)
  assert.deepEqual([childTurnsDoc.turns.length, childTurnsDoc.turns[0]!.cwd, childTurnsDoc.turns[0]!.usage?.inputTokens], [1, worktreePath, 100])
  assert.ok(childTurnsDoc.turns[0]!.toolSteps.length >= 1)

  // Warm resume
  await runSubagentRound('Follow up warm', { resume: childConvId, prompt: 'phase1-warm-resume-task' }, 2)
  assert.ok(wakeups[1]!.includes(`pid=${initPid}`) && wakeups[1]!.includes('phase1-warm-resume-task'))

  // Starting a board between turns must preserve the independent ACP execution and checkout.
  const { groupId } = await swarm('create_group', { title: 'Concurrent review' }) as { groupId: string }
  const { workerConversationId } = await swarm('dispatch_worker', { groupId, name: 'review', wake: false, prompt: 'Review later' }) as { workerConversationId: number }
  // Park + cold resume via session/resume keeping worktree
  assert.deepEqual(await kernel.plugins.invokeAction('builtin:acp', 'park', { agentId: 'fake-p1' }), { parkedProcesses: 1, busySkipped: 0 })
  await runSubagentRound('Follow up cold', { resume: childConvId, model: 'acp/fake-p1/fake-model-2', effort: 'low', prompt: 'phase1-cold-resume-task' }, 3)
  assert.ok(wakeups[2]!.includes('phase1-cold-resume-task') && wakeups[2]!.includes('model=fake-model-2') && wakeups[2]!.includes('thinking=low') && !wakeups[2]!.includes(`pid=${initPid}`))
  assert.equal(readStateEvents(stateFile).find((e) => e['event'] === 'session/resume')?.['cwd'], worktreePath)
  const { runs } = await kernel.plugins.invokeAction('builtin:workflow', 'runs', { conversationId: rootConvId }) as { runs: WorkflowRunSummary[] }
  const [cold, warm, initial] = runs
  assert.deepEqual(cold!.source, { conversationId: rootConvId, requestId: 'acp-1', inputId: 'acp-3', upstreamExecutionId: warm!.id })
  assert.equal(warm!.source?.upstreamExecutionId, initial!.id)
  await assertRejectsCode(() => kernel.plugins.invokeAction('builtin:workflow', 'switch_model', { runId: initial!.id, model: 'faux/faux-1' }), 'ownership_conflict')
  assert.equal(kernel.conversations.getConversation(workerConversationId).completionSeq, 0)
  await swarm('close_group', { groupId })
  assert.ok(existsSync(worktreePath))
})

test('Phase 2 E2E: real Hub /api/mcp + hxr~ scoped token + Swarm external ACP member -> board_post -> coordinator wakeup + archive revocation', async (t) => {
  const { rootDir, dataDir, kernel, hub, userToken, faux, rootConvId, saveAgent, swarm } = await openRealHubStack(t, 'helmx-acp-p2-e2e-')
  const stateFile = join(rootDir, 'p2-state.json')

  assert.equal((await fetch(`${hub.url}/api/mcp`, { method: 'GET', headers: { authorization: `Bearer ${userToken}` } })).status, 405)
  assert.equal((await fetch(`${hub.url}/api/mcp`, { method: 'POST', headers: { authorization: `Bearer ${userToken}`, 'content-type': 'application/json', origin: 'https://evil.example' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) })).status, 403)

  await saveAgent('fake-swarm', 'Fake ACP Swarm Worker', { FAKE_ACP_STATE_FILE: stateFile, FAKE_ACP_MCP_SWARM: '1' })

  const grant = kernel.processTokens.createScopedProcessToken({ nodeId: 'local', principal: 'test:catalog', conversationId: rootConvId,
    allowActions: ['builtin:swarm.create_group', 'builtin:swarm.dispatch_worker', 'builtin:swarm.update_group'] })
  t.onTestFinished(() => grant.dispose())
  const catalog = async () => {
    const res = await fetch(`${hub.url}/api/actions`, { headers: { authorization: `Bearer ${grant.token}` } })
    assert.equal(res.status, 200)
    return await res.json() as Array<{ id: string; toolName?: string }>
  }
  assert.deepEqual((await catalog()).map(a => a.id).sort(), ['create_group', 'dispatch_worker', 'update_group'])
  const reports: string[] = []
  faux.setResponses([
    () => fauxToolMsg('swarm_create_group', { title: 'ACP MCP Integration Swarm', objective: 'Verify external ACP worker posts back through real /api/mcp' }),
    () => fauxToolMsg('swarm_dispatch_worker', { name: 'acp-coder', model: 'acp/fake-swarm/fake-model-1', isolation: 'worktree', prompt: 'Complete your slice and publish done to coordinator via swarm_board_post.' }),
    () => fauxAssistantMessage('Dispatched external ACP Swarm member @acp-coder.'),
    (ctx) => { reports.push(lastRoleText(ctx, 'user')); return fauxAssistantMessage('Coordinator received @acp-coder board report.') },
  ])
  await kernel.conversations.submitInput(rootConvId, 'Start Swarm with external ACP coder')
  await waitFor(() => reports.length >= 1, { timeoutMs: 25_000 })
  await kernel.conversations.waitForIdle(rootConvId)

  const active = await catalog()
  assert.equal(active.find(a => a.id === 'dispatch_worker')?.toolName, 'swarm_dispatch_worker')
  assert.ok(active.some(a => a.id === 'update_group' && a.toolName === undefined))
  const mcpFlow = readStateEvents(stateFile).find((e) => e['event'] === 'mcp_swarm_flow')!
  assert.ok(mcpFlow !== undefined)
  assert.deepEqual([mcpFlow['url'], mcpFlow['initStatus'], mcpFlow['listStatus'], mcpFlow['callStatus']], [`${hub.url}/api/mcp`, 200, 200, 200])
  const postResult = (mcpFlow.callResult as { result?: { isError?: boolean; content: Array<{ text: string }> } }).result
  assert.ok(postResult && !postResult.isError, postResult?.content[0]?.text)
  const authHeader = String(mcpFlow['authHeader'] ?? '')
  assert.ok(authHeader.startsWith('Bearer hxr~'))

  const toolNames = (mcpFlow['toolNames'] ?? []) as string[]
  for (const name of ['swarm_board_post', 'swarm_board_read', 'swarm_board_status', 'swarm_inspect_worker', 'helmx_action']) assert.ok(toolNames.includes(name))
  assert.equal(toolNames.some((n) => n.includes('asks_answer') || n.includes('asks.answer') || n.includes('credentials') || n.includes('complete_board_members')), false)
  assert.ok(reports[0]!.includes('<swarm_board_report') && reports[0]!.includes('@acp-coder') && reports[0]!.includes('ACP MCP turn 1 complete'))

  const status = (await swarm('board_status')) as {
    group: { id: string }
    members: Array<{ name: string; conversationId?: number; driver?: string; agentType?: string; executionId?: string; worktreeId?: string }>
  }
  const coder = status.members.find((m) => m.name === 'acp-coder')!
  assert.equal(typeof coder.conversationId, 'number')
  assert.deepEqual([coder.driver, coder.agentType, coder.executionId], [undefined, undefined, undefined])
  assert.ok(coder.worktreeId !== undefined)
  const read = await swarm('board_read', { groupId: status.group.id }) as {
    posts: Array<{ from: string; kind: string; body: string; worktreeSnapshot?: { worktreeId: string } }>
  }
  const done = read.posts.find(p => p.from === 'acp-coder' && p.kind === 'done')
  assert.ok(done && done.body.includes('ACP MCP turn 1 complete'))
  assert.equal(done.worktreeSnapshot?.worktreeId, coder.worktreeId)

  const denied = async (action: string, input: object, authorization = authHeader) => {
    const res = await fetch(`${hub.url}/api/actions/builtin%3A${action}`, {
      method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify({ input }),
    })
    assert.equal(res.status, 403)
    return (await res.json() as { error: { code: string } }).error.code
  }
  const own = { worktreeId: coder.worktreeId }
  assert.equal(await denied('worktree/inspect_worktree', own), 'conversation_scope_violation')
  assert.equal(await denied('worktree/inspect_worktree', { worktreeId: 'local:other' }), 'conversation_scope_violation')
  assert.equal(await denied('worktree/cleanup_worktree', own), 'process_token_action_forbidden')

  const handoff = { kind: 'handoff', to: ['coordinator'], body: 'must not be posted' }
  const boardOnly = kernel.processTokens.createScopedProcessToken({
    nodeId: 'local', conversationId: coder.conversationId, principal: 'plugin:test:board-only', allowActions: ['builtin:swarm.board_post'],
  })
  t.onTestFinished(() => boardOnly.dispose())
  assert.equal(await denied('swarm/board_post', handoff, `Bearer ${boardOnly.token}`), 'process_token_action_forbidden')
  const policyDir = join(dataDir, 'resource-access')
  mkdirSync(policyDir, { recursive: true })
  writeFileSync(join(policyDir, 'policy.json'), JSON.stringify({
    version: 1, groups: [], subjects: [{ id: `plugin:builtin:acp:conv:${coder.conversationId}`, groups: [], grants: [
      { scope: { provider: 'core:hub', kind: 'hub', id: 'local' }, role: 'Admin' },
      { scope: { provider: 'core:nodes', kind: 'node', id: 'local' }, role: 'Viewer' },
    ] }],
  }))
  assert.equal(await denied('swarm/board_post', handoff), 'resource_forbidden')
  const after = await swarm('board_read', { groupId: status.group.id }) as typeof read
  assert.deepEqual(after.posts, read.posts)

  const inspected = (await swarm('inspect_worker', { groupId: status.group.id, name: 'acp-coder' })) as { conversationId?: number; driver?: string; agentType?: string; executionId?: string }
  assert.deepEqual([inspected.conversationId, inspected.driver, inspected.agentType, inspected.executionId], [coder.conversationId, undefined, undefined, undefined])

  assert.equal((await mcpPing(hub.url, authHeader, 99)).status, 200)
  let archived: { archived: boolean } | undefined
  await waitFor(async () => {
    try { archived = (await swarm('archive_worker', { groupId: status.group.id, name: 'acp-coder' })) as { archived: boolean }; return true }
    catch (err) { if (err instanceof HelmxError && err.code === 'swarm_worker_busy') return false; throw err }
  }, { timeoutMs: 20_000, intervalMs: 50 })
  assert.equal(archived?.archived, true)
  assert.equal((await mcpPing(hub.url, authHeader, 100)).status, 401)
})

test('Phase 1 E2E MCP: default assistant subagent(model: acp/...) mounts /api/mcp, exposes builtin:notes via helmx_action, and revokes on park', async (t) => {
  const { rootDir, kernel, hub, faux, rootConvId, saveAgent } = await openRealHubStack(t, 'helmx-acp-p1-mcp-')
  const stateFile = join(rootDir, 'p1-mcp-state.json')
  await saveAgent('fake-sub-mcp', 'Fake ACP Subagent MCP', { FAKE_ACP_STATE_FILE: stateFile, FAKE_ACP_MCP_SUBAGENT: '1' })

  faux.setResponses([
    () => fauxToolMsg('subagent', { label: 'MCP notes check', model: 'acp/fake-sub-mcp/fake-model-1', background: false, prompt: 'Discover and call builtin:notes via MCP.' }),
    () => fauxAssistantMessage('Subagent MCP turn 1 done.'),
  ])
  await kernel.conversations.submitInput(rootConvId, 'Run ACP subagent with MCP')
  await kernel.conversations.waitForIdle(rootConvId)

  const flow = readStateEvents(stateFile).find((e) => e['event'] === 'mcp_subagent_flow')!
  assert.deepEqual([flow['url'], flow['initStatus'], flow['listStatus'], flow['discoverStatus'], flow['invokeStatus']], [`${hub.url}/api/mcp`, 200, 200, 200, 200])
  const token1 = String(flow['authHeader'] ?? '')
  assert.ok(token1.startsWith('Bearer hxr~'))

  const tools = (flow['tools'] ?? []) as Array<{ name: string; description: string }>
  assert.deepEqual(tools.map(x => x.name).sort(), ['helmx_action', 'present_ui', 'present_visual'])
  const desc = tools.find(x => x.name === 'helmx_action')!.description
  assert.ok(desc.includes('builtin:notes (') && !desc.includes('builtin:swarm') && !desc.includes('builtin:workflow') && !desc.includes('builtin:acp'))
  const discoverText = String(flow['discoverText'] ?? '')
  assert.ok(discoverText.includes('builtin:notes.vaults') && discoverText.includes('builtin:notes.create'))
  assert.equal((flow['invokeResult'] as { result?: { isError?: boolean } })?.result?.isError, undefined)

  assert.equal((await mcpPing(hub.url, token1, 10)).status, 200)
  await kernel.plugins.invokeAction('builtin:acp', 'park', { agentId: 'fake-sub-mcp' })
  assert.equal((await mcpPing(hub.url, token1, 11)).status, 401)
})

test('T9/T10 E2E: top-level human ACP conversation mounts /api/mcp with hxr~ token, enforces route & self-mutation guards, and dispatches background subagent', async (t) => {
  const { rootDir, kernel, hub, faux, rootConvId, saveAgent } = await openRealHubStack(t, 'helmx-acp-t9-t10-e2e-')
  const stateFile = join(rootDir, 't9-t10-state.json')
  await saveAgent('fake-top', 'Fake Top-Level ACP', { FAKE_ACP_STATE_FILE: stateFile, FAKE_ACP_MCP_TOPLEVEL: '1', FAKE_ACP_SELF_CONV_ID: String(rootConvId) })
  await kernel.conversations.updateConversation(rootConvId, { model: 'acp/fake-top/fake-model-1' })

  faux.setResponses([() => fauxAssistantMessage('child-from-top-acp-mcp-done')])
  await kernel.conversations.submitInput(rootConvId, 'Dispatch child subagent via MCP')

  let wakeupEv: Record<string, unknown> | undefined
  await waitFor(() => { wakeupEv = readStateEvents(stateFile).find((e) => e['event'] === 'mcp_toplevel_wakeup'); return wakeupEv !== undefined }, { timeoutMs: 25_000, intervalMs: 50 })
  await kernel.conversations.waitForIdle(rootConvId)

  const flow = readStateEvents(stateFile).find((e) => e['event'] === 'mcp_toplevel_flow')!
  assert.deepEqual([flow['url'], flow['initStatus'], flow['listStatus'], flow['forbiddenRouteStatus']], [`${hub.url}/api/mcp`, 200, 200, 403])
  assert.ok(String(flow['authHeader'] ?? '').startsWith('Bearer hxr~'))
  assert.ok(String(flow['forbiddenRouteText'] ?? '').includes('process_token_action_forbidden'))
  assert.ok(String(flow['discoverWfText'] ?? '').includes('builtin:workflow.subagent') && String(flow['discoverWfText'] ?? '').includes('builtin:workflow.run_graph'))
  const swarmActions = JSON.parse(String(flow['discoverSwarmText'])) as Array<{ actionId: string; toolName?: string }>
  assert.equal(swarmActions.find(a => a.actionId === 'builtin:swarm.create_group')?.toolName, 'swarm_create_group')
  for (const id of ['dispatch_worker', 'update_group']) assert.ok(swarmActions.some(a => a.actionId === `builtin:swarm.${id}`))
  assert.equal(((flow['tools'] ?? []) as Array<{ name: string }>).some((x) => x.name.includes('asks_answer') || x.name.includes('credentials')), false)
  assert.ok(JSON.stringify(flow['selfAbortResult'] ?? {}).includes('self_mutation_forbidden'))

  const subRes = flow['subagentResult'] as { result?: { isError?: boolean; content?: Array<{ text?: string }> } }
  assert.notEqual(subRes?.result?.isError, true)
  assert.ok((subRes?.result?.content?.[0]?.text ?? '').includes('wf_'))
  assert.ok(String(wakeupEv!['promptText'] ?? '').includes('child-from-top-acp-mcp-done'))
})

test('项目咨询每次新建 ACP 会话，通过 MCP 读取当前资料，不继承提问方或上次咨询的历史', async t => {
  const { rootDir, repoDir, kernel, faux, rootConvId, saveAgent } = await openRealHubStack(t, 'helmx-acp-consult-')
  const stateFile = join(rootDir, 'consult.json')
  const path = join(repoDir, 'guide.txt')
  writeFileSync(path, 'guide-version-1')
  await saveAgent('consult', 'Project reviewer', { FAKE_ACP_STATE_FILE: stateFile, FAKE_ACP_MCP_PROJECT_READ: '1' })
  await kernel.profiles.save({ id: 'reviewer', name: 'Reviewer', model: 'acp/consult/fake-model-1' })
  const pluginId = 'builtin:projects'
  const { id } = await kernel.plugins.invokeAction(pluginId, 'create', {
    name: 'Review', instructions: 'Check the live guide.', defaultProfileId: 'reviewer',
    resources: [{ id: 'guide', name: 'Guide', kind: 'file', nodeId: 'local', path }],
  }) as { id: string }
  const consult = async (requestId: string) => {
    const result = await kernel.plugins.invokeAction('builtin:collaboration', 'consult', {
      targetScope: { pluginId, id }, text: `Read the guide for ${requestId}`, requestId,
    }, { conversationId: rootConvId }) as { answer: string; model: string }
    assert.equal(result.model, 'acp/consult/fake-model-1')
    assert.equal(kernel.conversations.listConversations({ tag: 'consult' }).length, 0)
    return result.answer
  }
  faux.setResponses([fauxAssistantMessage('private-source-answer')])
  await kernel.conversations.submitInput(rootConvId, 'private-source-question')
  await kernel.conversations.waitForIdle(rootConvId)
  assert.equal(await consult('first-check'), 'guide-version-1')
  writeFileSync(path, 'guide-version-2')
  assert.equal(await consult('first-check'), 'guide-version-1')
  assert.equal(await consult('second-check'), 'guide-version-2')

  const events = readStateEvents(stateFile)
  const opens = events.filter(e => ['session/new', 'session/resume', 'session/load'].includes(String(e.event)))
  assert.deepEqual(opens.map(e => e.event), ['session/new', 'session/new'])
  assert.notEqual(opens[0]!.sessionId, opens[1]!.sessionId)
  const prompts = events.filter(e => e.event === 'session/prompt')
  assert.deepEqual(prompts.map(e => e.sessionId), opens.map(e => e.sessionId))
  for (const [i, prompt] of prompts.entries()) {
    const text = String(prompt.promptText)
    assert.ok(text.includes(i === 0 ? 'first-check' : 'second-check'))
    assert.match(text, /Check the live guide\./)
    assert.doesNotMatch(text, /<conversation_history_handoff>|private-source-|guide-version-|Active projects/)
  }
  assert.doesNotMatch(String(prompts[1]!.promptText), /first-check/)
})

test('T11 E2E: tier/coding -> acp/... drives default-model inherited subagent(worktree) and Swarm dispatch_worker while rejecting legacy agentType', async (t) => {
  const { rootDir, kernel, faux, rootConvId, saveAgent, swarm } = await openRealHubStack(t, 'helmx-acp-t11-e2e-')
  const stateFile = join(rootDir, 't11-state.json')
  const t11Models = [{ id: 'fake-model-1', displayName: 'Fake Model 1', supportedThinkingValues: ['low', 'medium', 'high'] }]

  await saveAgent('fake-t11', 'Fake T11 ACP', { FAKE_ACP_STATE_FILE: stateFile }, { selectedModels: t11Models })
  await kernel.plugins.invokeAction('builtin:tiers', 'set', { id: 'coding', description: 'Coding ACP', model: 'acp/fake-t11/fake-model-1', thinkingLevel: 'high' })
  await assertRejectsCode(() => kernel.models.setDefaultModel(undefined, undefined, 'tier/coding'), 'compaction_model_unsupported', 400)
  await kernel.conversations.updateConversation(rootConvId, { model: 'faux/faux-1' })
  await kernel.models.setDefaultModel('tier/coding', undefined, 'faux/faux-1')

  const catalog = await kernel.models.listModels()
  assert.equal(catalog.models.find((m) => m.provider === 'acp' && m.modelId === 'fake-t11/fake-model-1')?.executionMode, 'agent_turn')
  const tierEntry = catalog.modelTiers?.find((x) => x.id === 'coding')
  assert.deepEqual([tierEntry?.available, tierEntry?.executionMode], [true, 'agent_turn'])

  const wakeups: string[] = []
  faux.setResponses([
    () => fauxToolMsg('subagent', { label: 't11-inherited', isolation: 'worktree', prompt: 't11-inherited-tier-worktree' }),
    () => fauxAssistantMessage('Dispatched.'),
    (ctx) => { wakeups.push(lastRoleText(ctx, 'user')); return fauxAssistantMessage('Received.') },
  ])
  await kernel.conversations.submitInput(rootConvId, 'Run T11 inherited subagent')
  await waitFor(() => wakeups.length >= 1, { timeoutMs: 25_000 })
  await kernel.conversations.waitForIdle(rootConvId)

  const { entries } = await kernel.conversations.getConversationDetail(rootConvId, { limit: 50 })
  const call = entries.find(e => e.kind === 'pi.tool-result')?.model?.[0] as { details?: { model?: string; effort?: string } }
  assert.deepEqual([call?.details?.model, call?.details?.effort], ['acp/fake-t11/fake-model-1', 'high'])

  const wtList = (await kernel.plugins.invokeAction('builtin:worktree', 'list_worktrees', {})) as { worktrees: Array<{ path: string }> }
  assert.equal(wtList.worktrees.length, 1)
  assert.equal(readStateEvents(stateFile).find((e) => e['event'] === 'session/new')?.['cwd'], wtList.worktrees[0]!.path)

  await saveAgent('fake-t11', 'Fake T11 ACP', { FAKE_ACP_STATE_FILE: stateFile, FAKE_ACP_MCP_SWARM: '1' }, { selectedModels: t11Models })
  const group = (await swarm('create_group', { title: 'T11 Tier Swarm', objective: 'Route tier/coding to ACP Swarm driver' })) as { groupId: string }

  await assertRejectsCode(() => swarm('dispatch_worker', { groupId: group.groupId, name: 'legacy-bad', agentType: 'acp:fake-t11', prompt: 'legacy' }), 'validation_error', 400)

  faux.setResponses([(ctx) => { wakeups.push(lastRoleText(ctx, 'user')); return fauxAssistantMessage('Coordinator received tier/coding Swarm report.') }])
  const dispatched = (await swarm('dispatch_worker', { groupId: group.groupId, name: 'tier-coder', model: 'tier/coding', isolation: 'worktree', prompt: 'Report back via swarm_board_post.' })) as { workerConversationId?: number; driver?: string; agentType?: string; worktreeId?: string; model?: string; effort?: string }
  assert.deepEqual([dispatched.model, dispatched.effort], ['acp/fake-t11/fake-model-1', 'high'])
  assert.equal(typeof dispatched.workerConversationId, 'number')
  assert.deepEqual([dispatched.driver, dispatched.agentType], [undefined, undefined])
  assert.ok(dispatched.worktreeId !== undefined)

  await waitFor(() => wakeups.length >= 2, { timeoutMs: 25_000 })
  await kernel.conversations.waitForIdle(rootConvId)
  assert.ok(wakeups[1]!.includes('@tier-coder') && wakeups[1]!.includes('ACP MCP turn 1 complete'))
})

test('Single-track Swarm+ACP E2E: real Hub MODEL_MCP_READINESS 409, FIFO capacity wait (maxConcurrentSessions: 1), cross-model hot-switch, and forkFrom', async (t) => {
  const { rootDir, kernel, faux, rootConvId, saveAgent, swarm } = await openRealHubStack(t, 'helmx-acp-swarm-single-track-')
  const stateFile = join(rootDir, 'single-track-state.json')

  await saveAgent('no-mcp-agent', 'No MCP ACP', { FAKE_ACP_MCP_HTTP: '0' })
  assert.deepEqual(
    ((p) => [p.ok, p.supportsMcpHttp])((await kernel.plugins.invokeAction('builtin:acp', 'probe', { id: 'no-mcp-agent' })) as { ok: boolean; supportsMcpHttp?: boolean }),
    [true, false],
  )
  await saveAgent('cap-one', 'Cap-1 ACP Swarm', { FAKE_ACP_STATE_FILE: stateFile, FAKE_ACP_MCP_SWARM: '1', FAKE_ACP_DELAY_MS: '80' }, { maxConcurrentSessions: 1 })
  const group = (await swarm('create_group', { title: 'Single-Track Real Hub E2E', objective: 'Readiness 409 + FIFO + hot-switch + forkFrom' })) as { groupId: string }

  const convCountBefore = kernel.conversations.listConversations().length
  await assertRejectsCode(
    () => swarm('dispatch_worker', { groupId: group.groupId, name: 'blocked-no-mcp', model: 'acp/no-mcp-agent/fake-model-1', isolation: 'worktree', prompt: 'Should reject' }),
    'acp_mcp_http_unsupported', 409,
  )
  assert.equal(kernel.conversations.listConversations().length, convCountBefore)
  assert.equal(((await kernel.plugins.invokeAction('builtin:worktree', 'list_worktrees', {})) as { worktrees: unknown[] }).worktrees.length, 0)

  faux.setResponses([
    () => fauxAssistantMessage('Coordinator noted FIFO reports.'),
    () => fauxAssistantMessage('Coordinator noted second report.'),
    () => fauxAssistantMessage('Switched native worker response.'),
    () => fauxAssistantMessage('Cross-model forked reviewer response.'),
  ])
  const [w1, w2] = (await Promise.all([
    swarm('dispatch_worker', { groupId: group.groupId, name: 'w1', model: 'acp/cap-one/fake-model-1', prompt: 'Worker 1 slice via FIFO slot 1' }),
    swarm('dispatch_worker', { groupId: group.groupId, name: 'w2', model: 'acp/cap-one/fake-model-1', prompt: 'Worker 2 slice queued FIFO behind w1' }),
  ])) as Array<{ workerConversationId: number }>

  await waitFor(async () => {
    const st = (await swarm('board_read', { groupId: group.groupId })) as { posts: Array<{ from: string; kind: string }> }
    const doneFrom = new Set(st.posts.filter((p) => p.kind === 'done').map((p) => p.from))
    return doneFrom.has('w1') && doneFrom.has('w2')
  }, { timeoutMs: 25_000, intervalMs: 50 })
  await Promise.all([w1!.workerConversationId, w2!.workerConversationId, rootConvId].map((id) => kernel.conversations.waitForIdle(id)))

  const switched = (await swarm('switch_worker_model', { groupId: group.groupId, name: 'w1', model: 'faux/faux-1' })) as { workerConversationId: number; model: string }
  assert.deepEqual([switched.workerConversationId, switched.model], [w1!.workerConversationId, 'faux/faux-1'])
  await assertRejectsCode(() => swarm('switch_worker_model', { groupId: group.groupId, name: 'w1', model: 'acp/no-mcp-agent/fake-model-1' }), 'acp_mcp_http_unsupported', 409)

  const forked = (await swarm('dispatch_worker', { groupId: group.groupId, name: 'reviewer', forkFrom: 'w2', model: 'faux/faux-1', access: 'readonly', prompt: 'Review w2 work using native LLM.' })) as { workerConversationId: number }
  assert.equal(typeof forked.workerConversationId, 'number')
  await kernel.conversations.waitForIdle(forked.workerConversationId)
  const reviewerConv = kernel.conversations.getConversation(forked.workerConversationId)
  assert.deepEqual([reviewerConv.model, reviewerConv.forkedFrom?.conversationId], ['faux/faux-1', w2!.workerConversationId])
})
