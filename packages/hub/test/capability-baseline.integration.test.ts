/**
 * Multi-dimensional external capability & SSE wire-frame baseline lock.
 */
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import type { EventStreamFrame, EventStreamSink } from '@helmx/kernel'
import { CORE_CLI_COMMAND_PATHS, CORE_OPERATIONS } from '@helmx/protocol'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, test } from 'vitest'
import { openHubTestEnv, runTurn, type HubTestEnv } from './helpers/hub-test-env.js'

const SNAPSHOT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'capability-baseline.json')
const DECODER = new TextDecoder()

const decodeFrame = (f: EventStreamFrame) => ({ name: f.name, payload: JSON.parse(DECODER.decode(f.data)) as Record<string, unknown> })
function createRecordingSink() {
  const frames: Array<{ name: string; payload: Record<string, unknown> }> = []
  let closed = false
  const sink: EventStreamSink = {
    send: (f) => { if (closed) return false; frames.push(decodeFrame(f)); return true },
    close: () => { closed = true },
  }
  return { sink, frames }
}
const schemaKeysOf = (s: unknown) => {
  const props = s && typeof s === 'object' ? (s as { properties?: Record<string, unknown> }).properties : undefined
  return props && typeof props === 'object' ? Object.keys(props).sort() : []
}
const uiSpecId = (spec: unknown) => {
  if (!spec || typeof spec !== 'object') return ''
  const r = spec as Record<string, unknown>
  for (const f of ['id', 'key', 'tool', 'slot', 'command', 'name', 'surface', 'kind']) if (typeof r[f] === 'string' && r[f]) return r[f] as string
  return ''
}

let env: HubTestEnv
let activeToolNames: string[] = []
beforeAll(async () => {
  env = await openHubTestEnv({ prefix: 'helmx-cap-baseline-' })
  const conv = await env.kernel.conversations.createConversation({ title: 'baseline-probe' })
  await runTurn(env, conv.id, 'probe active tools', [
    (ctx) => { activeToolNames = getCurrentTools(ctx.messages as never).map((t) => t.name).sort(); return fauxAssistantMessage('ok') },
  ])
})
afterAll(async () => { await env?.close() })

test('external capability surface matches locked baseline snapshot (zero silent removals)', () => {
  const current = {
    coreCliCommandPaths: [...CORE_CLI_COMMAND_PATHS].sort(),
    coreOperations: CORE_OPERATIONS.map((op) => {
      const q = 'queryParams' in op.http ? op.http.queryParams : undefined
      const pos: ReadonlyArray<{ readonly field: string; readonly required?: boolean }> = 'positional' in op.cli && Array.isArray(op.cli.positional) ? op.cli.positional : []
      return {
        key: op.key, http: `${op.http.method} ${op.http.path}`,
        queryParams: Array.isArray(q) ? [...q].sort() : q && typeof q === 'object' ? Object.keys(q).sort() : [],
        cliCommand: op.cli.command.join(' '),
        cliPositionals: pos.map((p) => `${p.field}:${p.required ? 'req' : 'opt'}`),
        inputFields: schemaKeysOf(op.inputSchema),
      }
    }).sort((a, b) => a.key.localeCompare(b.key)),
    enabledPluginIds: env.kernel.plugins.list().filter((p) => p.enabled).map((p) => p.id).sort(),
    actions: env.kernel.plugins.listActions().map((a) => ({ qualifiedId: `${a.pluginId}:${a.id}`, visibility: a.visibility ?? 'public', inputFields: schemaKeysOf(a.inputSchema) })).sort((a, b) => a.qualifiedId.localeCompare(b.qualifiedId)),
    pluginRoutes: env.kernel.plugins.listRoutes().map((r) => `${r.pluginId}:${r.method} ${r.path}${r.public ? ' [public]' : ''}`).sort(),
    activeToolNames,
    uiContributions: env.kernel.plugins.listUi().map((u) => `${u.pluginId}:${u.surface}:${uiSpecId(u.spec)}`).sort(),
  }
  if (process.env.UPDATE_CAPABILITY_BASELINE === '1' && !existsSync(SNAPSHOT_PATH)) {
    mkdirSync(path.dirname(SNAPSHOT_PATH), { recursive: true })
    writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(current, null, 2)}\n`, 'utf8')
  }
  assert.ok(existsSync(SNAPSHOT_PATH))
  assert.deepEqual(current, JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8')))
})

test('EventHub.openStream wire-frame baseline: snapshot handshake, live delta, ring replay resume, and cross-epoch resync fallback', () => {
  const live = createRecordingSink()
  const liveH = env.kernel.events.openStream(live.sink)
  try {
    const handshake = [...liveH.handshake]
    assert.deepEqual([handshake.length, liveH.replay.length], [1, 0])
    const snap = decodeFrame(handshake[0]!)
    const bootId = snap.payload.bootId as string
    const startSeq = snap.payload.seq as number
    assert.ok(snap.name === 'snapshot' && typeof bootId === 'string' && bootId.length > 0 && Number.isInteger(startSeq) && startSeq >= 0 && Array.isArray(snap.payload.conversations))
    assert.equal(liveH.goLive(), true)

    const p1 = env.kernel.events.publish('baseline.probe', { step: 1 })
    const p2 = env.kernel.events.publish('baseline.probe', { step: 2 })
    assert.deepEqual([p1.frame.seq, p2.frame.seq], [startSeq + 1, startSeq + 2])
    assert.deepEqual(live.frames.map((f) => [f.name, f.payload.seq]), [['baseline.probe', p1.frame.seq], ['baseline.probe', p2.frame.seq]])

    // Matching bootId + afterSeq -> resumed + ring replay + live delta
    const res = createRecordingSink()
    const resH = env.kernel.events.openStream(res.sink, { afterSeq: startSeq, bootId })
    try {
      const handshake = [...resH.handshake]
      const resumed = decodeFrame(handshake[0]!)
      assert.deepEqual([handshake.length, resumed.name, resumed.payload.bootId, resumed.payload.seq, resumed.payload.headSeq], [1, 'resumed', bootId, startSeq, p2.frame.seq])
      assert.ok(Array.isArray(resumed.payload.conversationLives) && typeof resumed.payload.serverTime === 'number')
      assert.deepEqual(resH.replay.map(decodeFrame).map((f) => [f.name, f.payload.seq]), [['baseline.probe', p1.frame.seq], ['baseline.probe', p2.frame.seq]])
      assert.equal(resH.goLive(), true)
      const p3 = env.kernel.events.publish('baseline.probe', { step: 3 })
      assert.deepEqual(res.frames.map((f) => [f.name, f.payload.seq]), [['baseline.probe', p3.frame.seq]])
    } finally { resH.close() }

    // Mismatched bootId or future afterSeq -> full snapshot resync
    for (const resume of [{ afterSeq: startSeq, bootId: `${bootId}-stale-epoch` }, { afterSeq: p2.frame.seq + 999, bootId }]) {
      const h = env.kernel.events.openStream(createRecordingSink().sink, resume)
      try {
        const handshake = [...h.handshake]
        const f = decodeFrame(handshake[0]!)
        assert.deepEqual([handshake.length, h.replay.length, f.name, f.payload.bootId], [1, 0, 'snapshot', bootId])
        assert.ok(typeof f.payload.seq === 'number' && f.payload.seq >= p2.frame.seq)
      } finally { h.close() }
    }
  } finally { liveH.close() }
})
