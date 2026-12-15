/** Model catalog contextWindow projection (HTTP) and `models.changed` idle-conversation backfill pipeline. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { Model, Provider } from '@earendil-works/pi-ai'
import { startHub } from '@helmx/hub-http'
import { makeFauxModels, waitFor } from './helpers.js'
import { recordUpserts } from './helpers/conv-fixture.js'
import { openTestRuntime } from './helpers/runtime-fixture.js'

type WindowedModel = Model<string> & { helmxContextWindowKnown?: boolean }

test('catalog contextWindow projection and models.changed backfill: unknown -> known -> cleared, keeping stateChangeSeq unchanged', async (t) => {
  const kernel = await openTestRuntime(t, { useFaux: false, autoResume: false, prefix: 'helmx-models-window-' })
  const upserts = recordUpserts(kernel)
  t.onTestFinished(upserts.stop)

  const { faux } = makeFauxModels({ provider: 'win', models: [{ id: 'm-ctx' }, { id: 'm-bad' }] })
  const unknownModel: WindowedModel = { ...faux.getModel('m-ctx')!, contextWindow: 128_000, helmxContextWindowKnown: false }
  const badModel: WindowedModel = { ...faux.getModel('m-bad')!, contextWindow: Number.POSITIVE_INFINITY }
  const knownModel: WindowedModel = { ...faux.getModel('m-ctx')!, contextWindow: 400_000 }
  let current: WindowedModel[] = [unknownModel, badModel]
  const provider = { ...faux.provider, getModels: () => current, getAllModels: () => current } as unknown as Provider
  const unregister = await kernel.models.registerRuntimeProvider(provider, 'builtin:demo')

  await kernel.start()
  const hub = await startHub({ kernel, port: 0 })
  t.onTestFinished(() => hub.close().catch(() => {}))

  const authPost = (path: string) =>
    fetch(`${hub.url}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'fixture-window-pass' }),
    })
  const setup = await authPost('/api/auth/setup')
  assert.ok(setup.status === 200 || setup.status === 409, `unexpected auth setup status ${setup.status}`)
  const authRes = setup.status === 200 ? setup : await authPost('/api/auth/login')
  assert.equal(authRes.status, 200)
  const { token } = (await authRes.json()) as { token: string }

  const httpEntry = async (modelId: string) => {
    const res = await fetch(`${hub.url}/api/models`, { headers: { authorization: `Bearer ${token}` } })
    assert.equal(res.status, 200)
    const { models } = (await res.json()) as { models: Array<Record<string, unknown>> }
    return models.find((e) => e['provider'] === 'win' && e['modelId'] === modelId)
  }

  for (const id of ['m-ctx', 'm-bad']) {
    assert.equal('contextWindow' in ((await httpEntry(id)) ?? {}), false, `${id} window must be omitted`)
  }

  const { id } = await kernel.conversations.createConversation({ model: 'win/m-ctx' })
  const seqBefore = (await kernel.conversations.getConversationDetail(id)).stateChangeSeq
  await waitFor(() => kernel.conversations.getConversation(id).contextUsage !== undefined, 10_000)
  const settled = await kernel.conversations.getConversationDetail(id)
  assert.ok(settled.contextUsage)
  assert.equal(settled.contextUsage.contextWindow, undefined)

  const waitUpsertWindow = (afterIdx: number, expected: number | undefined) =>
    waitFor(
      () => upserts.frames.slice(afterIdx).some((s) => s.id === id && s.contextUsage !== undefined && s.contextUsage.contextWindow === expected),
      8_000,
    )

  current = [knownModel, badModel]
  await kernel.models.reloadModels()
  await waitUpsertWindow(0, 400_000)
  const knownDetail = await kernel.conversations.getConversationDetail(id)
  assert.equal(knownDetail.contextUsage?.contextWindow, 400_000)
  assert.equal(knownDetail.stateChangeSeq, seqBefore, 'usage-only update must not advance stateChangeSeq')
  assert.equal((await httpEntry('m-ctx'))!['contextWindow'], 400_000)

  const afterKnown = upserts.frames.length
  current = [badModel]
  await kernel.models.reloadModels()
  await waitUpsertWindow(afterKnown, undefined)
  assert.equal((await kernel.conversations.getConversationDetail(id)).contextUsage?.contextWindow, undefined)

  await unregister()
})
