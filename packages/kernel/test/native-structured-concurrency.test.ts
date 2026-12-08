import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from '@earendil-works/pi-ai/providers/faux'
import { KernelRuntime } from '../src/runtime/index.js'
import { createPlatform } from '@helmx/platform'
import { createEnvFabric } from '@helmx/envfabric'

test('concurrent native-spawn structured output subagents isolate validation and result slots per conversation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'helmx-structured-concurrent-'))
  const models = createModels()
  const faux = fauxProvider()
  models.setProvider(faux.provider)
  let arrived = 0
  let release!: () => void
  let rejectBarrier!: (error: Error) => void
  const bothGenerating = new Promise<void>((resolve, reject) => { release = resolve; rejectBarrier = reject })
  // The barrier itself asserts concurrency; the timeout is only an upper bound. On a slow Windows CI
  // box the second native spawn may take more than 5s to enter generation under worker contention.
  const barrierTimeout = setTimeout(() => rejectBarrier(new Error('both subagents did not enter generation concurrently')), 30_000)
  const response: FauxResponseFactory = async (context) => {
    if (context.messages.some((message) => message.role === 'toolResult')) return fauxAssistantMessage('committed structured result')
    arrived += 1
    if (arrived === 2) release()
    await bothGenerating
    const tag = JSON.stringify(context.messages).includes('taskAunique') ? 'A' : 'B'
    return fauxAssistantMessage([fauxToolCall('register_structured_output', { output: { tag } })], { stopReason: 'toolUse' })
  }
  faux.setResponses(Array.from({ length: 8 }, () => response))
  const kernel = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, dataDir: dir, cwd: dir, models, model: 'faux/faux-1' })
  try {
    const schema = (tag: string) => ({ type: 'object', properties: { tag: { const: tag } }, required: ['tag'], additionalProperties: false })
    const results = await Promise.all([
      kernel.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: 'taskAunique', schema: schema('A') }),
      kernel.agentSpawn.spawnAgent({ parentConversationId: 1, prompt: 'taskBunique', schema: schema('B') }),
    ])
    assert.deepEqual(results, [{ tag: 'A' }, { tag: 'B' }])
    assert.equal(arrived, 2)
    assert.equal(faux.state.callCount, 4, 'each subagent submits once and wraps up once without cross-conversation interference or repair turns')
  } finally {
    clearTimeout(barrierTimeout)
    release()
    await kernel.close()
    await rm(dir, { recursive: true, force: true })
  }
})
