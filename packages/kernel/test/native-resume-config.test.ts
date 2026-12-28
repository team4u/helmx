/** Native spawn resume config regression tests: cwd/Profile inheritance, explicit overrides + restart persistence, and cross-parent guard. */
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it, vi } from 'vitest'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { fauxToolMsg, assertRejectsCode, createBarrier, useTempDir } from './helpers.js'
import { trackerOf } from './helpers/conv-fixture.js'
import { writeProfile } from './helpers/store-fixture.js'
import { openRuntime, openTestRuntime, type TestRuntime } from './helpers/runtime-fixture.js'
import { spawnChild } from './helpers/spawn-fixture.js'

interface RequestRecord { modelId: string; reasoning?: string }
interface ResumeEnv { kernel: TestRuntime; requests: RequestRecord[] }

const shSingleQuote = (v: string) => `'${v.replaceAll("'", `'\\''`)}'`
// Use Node's `process.cwd()` so Windows MSYS `pwd` mount-view paths match platform-native paths.
const PWD_VIA_NODE = `${shSingleQuote(process.execPath)} -p "process.cwd()"`
const pwdToolCall = () => fauxToolMsg('bash', { command: PWD_VIA_NODE })

async function openEnv(dir: string): Promise<ResumeEnv> {
  const kernel = await openRuntime(dir, { fauxOptions: { models: [{ id: 'faux-1', name: 'faux-1' }, { id: 'faux-2', name: 'faux-2' }] } })
  return { kernel, requests: [] }
}

const rec = (env: ResumeEnv, msg: AssistantMessage) =>
  (_ctx: unknown, opts: { reasoning?: string } | undefined, _state: unknown, model: { id: string }) => {
    env.requests.push({ modelId: model.id, reasoning: opts?.reasoning })
    return msg
  }

async function assertBashCwd(kernel: TestRuntime, convId: number, expectedDir: string): Promise<void> {
  const detail = await kernel.conversations.getConversationDetail(convId, { limit: 50 })
  const entry = [...detail.entries].reverse().find((e) => e.kind === 'pi.tool-result' && JSON.stringify(e.model ?? '').includes('"toolName":"bash"'))
  assert.ok(entry, 'sub-conversation should have a bash tool result')
  const items = Array.isArray(entry.model) ? (entry.model as Array<{ content?: Array<{ text?: string }> }>) : []
  const text = items.flatMap((i) => i.content ?? []).map((c) => c.text ?? '').join('\n')
  assert.ok(text.includes(expectedDir.replace(/\/$/, '')), `bash cwd must include ${expectedDir}, got: ${text.slice(0, 300)}`)
}

it.for([false, true])('rejects delayed child input during or after deletion (finished: %s)', async (finished, t) => {
  const kernel = await openTestRuntime(t)
  kernel.__faux.setResponses([fauxAssistantMessage('initial spawn')])
  const { childId } = await spawnChild(kernel, { prompt: 'initial spawn' })
  const calls = kernel.__faux.state.callCount
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+WZ2cAAAAASUVORK5CYII=', 'base64')
  const attachment = await kernel.conversations.createArtifact(1, { name: 'image.png', bytes: png })
  const readBarrier = createBarrier(t)
  const buildContent = kernel.conversations.buildAttachmentContent
  const build = vi.spyOn(kernel.conversations, 'buildAttachmentContent').mockImplementation(async (...args) => {
    const content = await buildContent(...args)
    await readBarrier.wait()
    return content
  })
  t.onTestFinished(() => { build.mockRestore() })
  const deleteBarrier = createBarrier(t)
  const deleteArtifacts = kernel.artifacts.deleteConversation.bind(kernel.artifacts)
  const remove = vi.spyOn(kernel.artifacts, 'deleteConversation').mockImplementation(async (id) => {
    if (id === childId) await deleteBarrier.wait()
    return deleteArtifacts(id)
  })
  t.onTestFinished(() => { remove.mockRestore() })
  const rejected = assertRejectsCode(() => kernel.agentSpawn.spawnAgent({
    parentConversationId: 1, prompt: 'late input', resume: String(childId), attachments: [attachment.id],
  }), 'not_found', 404)
  await readBarrier.entered
  const deleting = kernel.conversations.deleteConversation(childId)
  try {
    await deleteBarrier.entered
    if (finished) {
      deleteBarrier.release()
      await deleting
    }
    readBarrier.release()
    await rejected
  } finally {
    deleteBarrier.release()
    await deleting
  }
  assert.equal(kernel.__faux.state.callCount, calls)
  assert.equal(trackerOf(kernel).mirrors.has(childId), false)
})

describe('resume config baseline: original conversation cwd and Profile inheritance', () => {
  it('T1 custom cwd on initial spawn then resume without cwd: onResolved/Gate/SDK cwd all match', async (t) => {
    const dir = useTempDir(t, 'helmx-resume-t1-')
    const childDir = join(dir, 'child-work')
    mkdirSync(childDir, { recursive: true })
    const env = await openEnv(dir)
    t.onTestFinished(() => env.kernel.close())

    env.kernel.__faux.setResponses([rec(env, fauxAssistantMessage('phase one complete'))])
    const { childId, result: first } = await spawnChild(env.kernel, { prompt: 'phase one', cwd: childDir })
    assert.equal(first, 'phase one complete')
    assert.equal(env.kernel.conversations.getConversation(childId).cwd, childDir)

    const resolved: string[] = []
    env.kernel.__faux.setResponses([rec(env, pwdToolCall()), rec(env, fauxAssistantMessage('resume complete'))])
    const second = await env.kernel.agentSpawn.spawnAgent({
      parentConversationId: 1, prompt: 'resume (verify via bash pwd)', resume: String(childId),
      gate: `[ "$(${PWD_VIA_NODE})" = ${shSingleQuote(childDir)} ]`,
      onResolved: (info) => { resolved.push(info.effectiveCwd ?? '') },
    })
    assert.equal(second, 'resume complete')
    assert.equal(resolved[0], childDir)
    await assertBashCwd(env.kernel, childId, childDir)
    assert.equal(env.kernel.conversations.getConversation(childId).cwd, childDir)
  })

  it('T3 resume preserves original Profile instead of defaulting to assistant, keeping model/cwd', async (t) => {
    const dir = useTempDir(t, 'helmx-resume-t3-')
    const researchDir = join(dir, 'research-work')
    mkdirSync(researchDir, { recursive: true })
    writeProfile(dir, 'research', { name: 'research', model: 'faux/faux-2' })
    const env = await openEnv(dir)
    t.onTestFinished(() => env.kernel.close())

    env.kernel.__faux.setResponses([rec(env, fauxAssistantMessage('research initial spawn'))])
    const { childId } = await spawnChild(env.kernel, { prompt: 'research initial spawn', agentType: 'research', cwd: researchDir })
    const first = env.kernel.conversations.getConversation(childId)
    assert.deepEqual([first.profileId, first.model, env.requests[0]!.modelId], ['research', 'faux/faux-2', 'faux-2'])

    const resolved: string[] = []
    env.kernel.__faux.setResponses([rec(env, fauxAssistantMessage('research resume'))])
    await env.kernel.agentSpawn.spawnAgent({
      parentConversationId: 1, prompt: 'research resume', resume: String(childId),
      onResolved: (info) => { resolved.push(info.effectiveCwd ?? '') },
    })
    const after = env.kernel.conversations.getConversation(childId)
    assert.deepEqual([after.profileId, after.model, env.requests[1]!.modelId, resolved[0]], ['research', 'faux/faux-2', 'faux-2', researchDir])
  })
})

describe('resume explicit config changes and cross-parent guard', () => {
  it('T2 resume explicit cwd/model/effort reaches SDK, updates mirror preserving identity, and persists across restart', async (t) => {
    const dir = useTempDir(t, 'helmx-resume-t2-')
    const firstDir = join(dir, 'first')
    const movedDir = join(dir, 'moved')
    mkdirSync(firstDir, { recursive: true })
    mkdirSync(movedDir, { recursive: true })
    writeProfile(dir, 'research', { name: 'research', model: 'faux/faux-2' })

    const env = await openEnv(dir)
    let childId = 0
    try {
      env.kernel.__faux.setResponses([rec(env, fauxAssistantMessage('initial spawn'))])
      childId = (await spawnChild(env.kernel, { prompt: 'initial spawn', cwd: firstDir })).childId
      assert.equal(env.requests[0]!.modelId, 'faux-1')
      const before = env.kernel.conversations.getConversation(childId)

      env.kernel.__faux.setResponses([rec(env, pwdToolCall()), rec(env, fauxAssistantMessage('resume complete'))])
      const second = await env.kernel.agentSpawn.spawnAgent({
        parentConversationId: 1, prompt: 'resume (explicit config)', resume: String(childId),
        cwd: movedDir, model: 'faux/faux-2', effort: 'high',
      })
      assert.equal(second, 'resume complete')
      assert.deepEqual(env.requests.slice(1), [
        { modelId: 'faux-2', reasoning: 'high' },
        { modelId: 'faux-2', reasoning: 'high' },
      ])
      await assertBashCwd(env.kernel, childId, movedDir)

      const after = env.kernel.conversations.getConversation(childId)
      assert.deepEqual(
        { cwd: after.cwd, model: after.model, title: after.title, tags: after.tags, createdAt: after.createdAt, parentConversationId: after.parentConversationId },
        { cwd: movedDir, model: 'faux/faux-2', title: before.title, tags: before.tags, createdAt: before.createdAt, parentConversationId: 1 },
      )
    } finally {
      await env.kernel.close()
    }

    const env2 = await openEnv(dir)
    t.onTestFinished(() => env2.kernel.close())
    const afterRestart = env2.kernel.conversations.getConversation(childId)
    assert.deepEqual([afterRestart.cwd, afterRestart.model, afterRestart.profileId], [movedDir, 'faux/faux-2', 'assistant'])
    env2.kernel.__faux.setResponses([rec(env2, pwdToolCall()), rec(env2, fauxAssistantMessage('post-restart resume'))])
    await env2.kernel.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: 'post-restart resume', resume: String(childId) })
    await assertBashCwd(env2.kernel, childId, movedDir)
  })

  it('T4 cross-parent resume rejects with not_found, leaves config untouched, and makes zero SDK requests', async (t) => {
    const dir = useTempDir(t, 'helmx-resume-t4-')
    const childDir = join(dir, 'child')
    mkdirSync(childDir, { recursive: true })
    const env = await openEnv(dir)
    t.onTestFinished(() => env.kernel.close())

    env.kernel.__faux.setResponses([fauxAssistantMessage('initial spawn')])
    const { childId } = await spawnChild(env.kernel, { prompt: 'initial spawn', cwd: childDir })
    const before = env.kernel.conversations.getConversation(childId)
    const callsBefore = env.kernel.__faux.state.callCount

    await assertRejectsCode(
      () => env.kernel.agentSpawn.spawnAgent({ parentConversationId: 999, prompt: 'hijack', resume: String(childId), cwd: '/tmp/hijack', model: 'faux/faux-2' }),
      'not_found',
    )
    const after = env.kernel.conversations.getConversation(childId)
    assert.deepEqual(
      [after.cwd, after.model, after.profileId, after.stateChangeSeq, env.kernel.__faux.state.callCount],
      [childDir, before.model, before.profileId, before.stateChangeSeq, callsBefore],
    )
  })
})
