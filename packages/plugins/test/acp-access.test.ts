import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { waitFor } from './helpers/plugin-test-env.js'
import { atomicWriteFileSync } from '@helmx/env-io'
import type { ResourceAccessPolicy } from '@helmx/platform'
import { conversationResource, type ResourceRef } from '@helmx/protocol'
import { ACP_AGENTS_DOC, ACP_PLUGIN_ID, ACP_STATUS_DOC } from '../src/acp.js'
import { createAcpHostHarness, FAKE_ACP_CLI_PATH, readAcpTrace } from './helpers/acp-test-harness.js'

const denied = { code: 'resource_forbidden', status: 403 }
const agent = (id: string) => ({ provider: ACP_PLUGIN_ID, kind: 'agent', id })
const node = (id = 'local') => ({ provider: 'core:nodes', kind: 'node', id })
const hub = { provider: 'core:hub', kind: 'hub', id: 'local' }
const local = node()
const target = agent('runner')
type Grant = ResourceAccessPolicy['subjects'][number]['grants'][number]
const grant = (scope: ResourceRef, role: Grant['role'] = 'Admin'): Grant => ({ scope, role })

async function fixture(t: TestContext) {
  const env = await createAcpHostHarness({ t, parentProfile: { id: 'assistant', name: 'Assistant' } })
  const policy = (id: string, ...grants: Grant[]) => atomicWriteFileSync(join(env.tmp, 'resource-access', 'policy.json'), JSON.stringify({
    version: 1, groups: [], subjects: [{ id, groups: [], grants }],
  } satisfies ResourceAccessPolicy))
  const owner = (...grants: Grant[]) => policy('user:owner', ...grants)
  const run = (prompt = 'first', nodeId = 'local') => env.runProviderTurn({ agentId: target.id, prompt, nodeId })
  const invoke = (action: string, input: object = {}) => env.host.invokeAction(ACP_PLUGIN_ID, action, input)
  const read = <T>(fn: () => T) => env.host.withInvocation({ surface: 'http' }, undefined, fn)
  const doc = (name: string) => read(() => env.host.getPublicDoc(ACP_PLUGIN_ID, name).value)
  return { ...env, policy, owner, invoke, read, doc, run }
}

test('ACP manages commands only with the agent grant and both nodes, including probes with saved secrets', async t => {
  const h = await fixture(t)
  const id = target.id
  const remote = node('remote-1')
  h.owner(grant(target), grant(local, 'Viewer'))
  await assert.rejects(h.saveAgent({ id, secretEnv: { TOKEN: 'blocked' } }), denied)
  assert.equal(h.secretsMap.size, 0)
  h.owner(grant(target), grant(local, 'Participant'))
  await h.saveAgent({ id, secretEnv: { TOKEN: 'saved' } })
  await assert.rejects(h.saveAgent({ id, defaultNodeId: remote.id }), denied)
  await assert.rejects(h.invoke('probe', { id, nodeId: remote.id }), denied)
  await assert.rejects(h.invoke('probe', { command: process.execPath, args: [FAKE_ACP_CLI_PATH] }), denied)
  h.owner(grant(target), grant(remote))
  await assert.rejects(h.saveAgent({ id, defaultNodeId: remote.id }), denied)
  await assert.rejects(h.invoke('remove', { id }), denied)
  assert.deepEqual((await h.listStatus()).agents, [])
  h.owner(grant(target, 'Participant'), grant(local))
  await assert.rejects(h.invoke('probe', { id, command: process.execPath }), denied)
  await assert.rejects(h.saveAgent({ id }), denied)
  assert.equal(h.pipes.openedInputs.length, 0)
  h.owner(grant(target), grant(local), grant(remote))
  await h.invoke('probe', { id, nodeId: remote.id })
  assert.equal(h.pipes.openedInputs[0]?.input.env?.TOKEN, 'saved')
  assert.equal((await h.listStatus()).agents[0]?.lastProbe?.nodeId, remote.id)
  h.owner(grant(target, 'Viewer'), grant(local, 'Viewer'))
  assert.equal((await h.listStatus()).agents[0]?.lastProbe, undefined)
  assert.doesNotMatch(JSON.stringify(h.doc(ACP_AGENTS_DOC)), /remote-1|saved/)
  h.owner(grant(hub))
  await h.invoke('probe', { command: process.execPath, args: [FAKE_ACP_CLI_PATH] })
  await h.invoke('remove', { id })
  assert.equal(h.secretsMap.size, 0)
})

test('ACP checks parent spawn, actual conversation, agent and execution node, including a warm turn after revocation', async t => {
  const h = await fixture(t)
  const trace = join(h.tmp, 'calls.json')
  await h.saveAgent({ id: target.id, env: { FAKE_ACP_STATE_FILE: trace } })
  const spawn = () => h.host.runHookAround('agent_spawn', {
    parentConversationId: 1, model: 'acp/runner/fake-model-1', prompt: 'request',
  }, async () => 'ok')
  for (const scope of [target, conversationResource(1), local]) {
    h.policy('agent:1', grant(hub), grant(scope, 'Viewer'))
    await assert.rejects(spawn(), denied)
    const result = await h.run()
    assert.equal(result.stopReason, 'error')
    assert.match(result.errorMessage!, /Resource operation denied/)
  }
  h.policy('agent:1', grant(hub, 'Participant'), grant(node('remote-1'), 'None'))
  assert.equal((await h.run('wrong node', 'remote-1')).stopReason, 'error')
  assert.equal(h.pipes.openedInputs.length, 0)
  assert.equal(h.issuedTokens.length, 0)
  assert.equal(await spawn(), 'ok')
  const first = await h.run()
  assert.equal(first.stopReason, 'stop')
  assert.equal((await h.listStatus()).warmIdleProcesses, 1)
  h.policy('agent:1', grant(hub), grant(target, 'Viewer'))
  const result = await h.runProviderTurn({ agentId: target.id, prompt: 'second', history: [
    { role: 'user', content: 'first', timestamp: 1 }, first,
  ] })
  assert.equal(result.stopReason, 'error')
  assert.equal(readAcpTrace(trace).filter(event => event.event === 'session/prompt').length, 1)
  assert.equal((await h.listStatus()).warmIdleProcesses, 0)
  assert.ok(h.issuedTokens.length && h.issuedTokens.every(token => token.disposed))
})

test('revocation while queued blocks process launch and disposes the scoped token before any prompt', async t => {
  const h = await fixture(t)
  const gate = join(h.tmp, 'release')
  await h.saveAgent({ id: target.id, maxConcurrentSessions: 1, env: { FAKE_ACP_LIVE_GATE_FILE: gate } })
  const first = h.run()
  await waitFor(() => !!h.getRuntime(1)?.activeTurn?.toolSteps.length)
  const waiting = h.runProviderTurn({ conversationId: 2, agentId: target.id, prompt: 'queued' })
  try {
    await waitFor(() => h.issuedTokens.length === 2)
    h.policy('agent:2', grant(hub), grant(local, 'Viewer'))
  } finally {
    atomicWriteFileSync(gate, 'ok')
  }
  assert.equal((await first).stopReason, 'stop')
  const failed = await waiting
  assert.equal(failed.stopReason, 'error')
  assert.match(failed.errorMessage!, /Resource operation denied/)
  assert.equal(h.pipes.openedInputs.length, 1)
  assert.equal(h.issuedTokens[1]?.disposed, true)
  assert.equal(h.issuedTokens[0]?.disposed, false)
  assert.equal(h.getBinding(2), null)
})

test('ACP scopes process totals, public config, traces and park by agent, conversation and actual node', async t => {
  const h = await fixture(t)
  await h.saveAgent({ id: target.id })
  await h.saveAgent({ id: 'other' })
  assert.equal((await h.run('remote', 'remote-1')).stopReason, 'stop')
  assert.equal((await h.runProviderTurn({ agentId: 'other', conversationId: 2, prompt: 'local' })).stopReason, 'stop')
  h.owner(grant(hub), grant(target, 'None'))
  const list = await h.listStatus()
  assert.deepEqual(list.agents.map(a => a.id), ['other'])
  assert.equal(list.warmIdleProcesses, 1)
  // Match agent ids, not the bare word: a hosted checkout path such as /home/runner/work contains it.
  const [agentsDoc, statusDoc] = [h.doc(ACP_AGENTS_DOC), h.doc(ACP_STATUS_DOC)] as [{ agents: { id: string }[] }, { byAgent: Record<string, unknown> }]
  assert.deepEqual([agentsDoc.agents.map(a => a.id), Object.keys(statusDoc.byAgent)], [['other'], ['other']])
  assert.deepEqual(h.read(() => h.getTurns()), { turns: [] })
  assert.equal(h.read(() => h.getRuntime()), null)
  await assert.rejects(h.invoke('park'), denied)
  await assert.rejects(h.invoke('park', { agentId: target.id }), denied)
  for (const scope of [node('remote-1'), conversationResource(1)]) {
    h.owner(grant(hub), grant(scope, 'None'))
    if (scope.kind === 'conversation') {
      assert.throws(() => h.read(() => h.getTurns()), denied)
      assert.throws(() => h.read(() => h.getRuntime()), denied)
    } else {
      assert.deepEqual(h.read(() => h.getTurns()), { turns: [] })
      assert.equal(h.read(() => h.getRuntime()), null)
    }
    const status = await h.listStatus()
    assert.equal(status.warmIdleProcesses, 1)
    assert.equal(status.agents.find(a => a.id === target.id)?.warmIdleProcesses, 0)
    await assert.rejects(h.invoke('park', { agentId: target.id }), denied)
    await assert.rejects(h.invoke('remove', { id: target.id }), denied)
  }
  h.owner(grant(hub, 'Editor'))
  assert.equal(h.read(() => h.getTurns())?.turns.length, 1)
  assert.equal((await h.listStatus()).warmIdleProcesses, 2)
  assert.deepEqual(await h.invoke('park', { nodeId: 'remote-1' }), { parkedProcesses: 1, busySkipped: 0 })
  assert.deepEqual(await h.invoke('park'), { parkedProcesses: 1, busySkipped: 0 })
})
