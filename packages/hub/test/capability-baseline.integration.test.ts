/**
 * Multi-dimensional external capability & SSE wire-frame baseline lock for codebase refactoring (SP-1 -> SP-6).
 *
 * Locks:
 * 1. Every CoreOperationSpec (`key`, HTTP `method + path + queryParams`, CLI `command + positional`, sorted `inputSchema` properties) and `CORE_CLI_COMMAND_PATHS`;
 * 2. All 22 default built-in plugins (`id`), every registered public/UI action (`pluginId`, `id`, `visibility`, sorted `inputSchema` properties), every plugin HTTP route, every active prompt tool name, and every UI contribution (`pluginId`, `surface`, `id`);
 * 3. `EventHub.openStream` wire-frame protocol: initial `snapshot` handshake (`bootId`/`seq`), live `event` frames after `goLive()`, matching `bootId` + `afterSeq` `resumed` handshake with ordered ring `replay`, and cross-epoch `bootId` mismatch / future-seq full `snapshot` resync fallback.
 *
 * Any accidental removal or wire-contract drift in SP-2..SP-6 fails this test immediately.
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, test } from 'vitest'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import type { EventStreamFrame, EventStreamSink } from '@helmx/kernel'
import { CORE_CLI_COMMAND_PATHS, CORE_OPERATIONS } from '@helmx/protocol'
import { openHubTestEnv, type HubTestEnv } from './helpers/hub-test-env.js'

const SNAPSHOT_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'capability-baseline.json',
)

const DECODER = new TextDecoder()

function decodeFrame(frame: EventStreamFrame): { name: string; payload: Record<string, unknown> } {
  return {
    name: frame.name,
    payload: JSON.parse(DECODER.decode(frame.data)) as Record<string, unknown>,
  }
}

function createRecordingSink(): {
  sink: EventStreamSink
  frames: Array<{ name: string; payload: Record<string, unknown> }>
  closed: () => boolean
} {
  const frames: Array<{ name: string; payload: Record<string, unknown> }> = []
  let isClosed = false
  return {
    frames,
    closed: () => isClosed,
    sink: {
      send(frame) {
        if (isClosed) return false
        frames.push(decodeFrame(frame))
        return true
      },
      close() {
        isClosed = true
      },
    },
  }
}

function schemaKeysOf(schema: unknown): string[] {
  if (!schema || typeof schema !== 'object') return []
  const props = (schema as { properties?: Record<string, unknown> }).properties
  return props && typeof props === 'object' ? Object.keys(props).sort() : []
}

let env: HubTestEnv
let activeToolNames: string[] = []

beforeAll(async () => {
  env = await openHubTestEnv({ prefix: 'helmx-cap-baseline-' })
  env.faux.setResponses([
    (ctx) => {
      activeToolNames = getCurrentTools(ctx.messages as never).map((t) => t.name).sort()
      return fauxAssistantMessage('baseline ok')
    },
  ])
  const conv = await env.kernel.conversations.createConversation({ title: 'baseline-probe' })
  await env.kernel.conversations.submitInput(conv.id, 'probe active tools')
  await env.kernel.conversations.waitForIdle(conv.id)
})

afterAll(async () => {
  await env?.close()
})

function uiSpecIdentifier(spec: unknown): string {
  if (!spec || typeof spec !== 'object') return ''
  const record = spec as Record<string, unknown>
  for (const field of ['id', 'key', 'tool', 'slot', 'command', 'name', 'surface', 'kind']) {
    if (typeof record[field] === 'string' && record[field].length > 0) {
      return record[field]
    }
  }
  return ''
}

function collectCapabilitySnapshot() {
  const coreOperations = CORE_OPERATIONS.map((op) => {
    const rawQueryParams = 'queryParams' in op.http ? op.http.queryParams : undefined
    const queryParams = Array.isArray(rawQueryParams)
      ? [...rawQueryParams].sort()
      : rawQueryParams && typeof rawQueryParams === 'object'
        ? Object.keys(rawQueryParams).sort()
        : []
    const rawPositional: ReadonlyArray<{ readonly field: string; readonly required?: boolean }> =
      'positional' in op.cli && Array.isArray(op.cli.positional) ? op.cli.positional : []
    return {
      key: op.key,
      http: `${op.http.method} ${op.http.path}`,
      queryParams,
      cliCommand: op.cli.command.join(' '),
      cliPositionals: rawPositional.map((p) => `${p.field}:${p.required ? 'req' : 'opt'}`),
      inputFields: schemaKeysOf(op.inputSchema),
    }
  }).sort((a, b) => a.key.localeCompare(b.key))

  const enabledPluginIds = env.kernel.plugins
    .list()
    .filter((p) => p.enabled)
    .map((p) => p.id)
    .sort()

  const actions = env.kernel.plugins
    .listActions()
    .map((a) => ({
      qualifiedId: `${a.pluginId}:${a.id}`,
      visibility: a.visibility ?? 'public',
      inputFields: schemaKeysOf(a.inputSchema),
    }))
    .sort((a, b) => a.qualifiedId.localeCompare(b.qualifiedId))

  const pluginRoutes = env.kernel.plugins
    .listRoutes()
    .map((r) => `${r.pluginId}:${r.method} ${r.path}${r.public ? ' [public]' : ''}`)
    .sort()

  const uiContributions = env.kernel.plugins
    .listUi()
    .map((u) => `${u.pluginId}:${u.surface}:${uiSpecIdentifier(u.spec)}`)
    .sort()

  return {
    coreCliCommandPaths: [...CORE_CLI_COMMAND_PATHS].sort(),
    coreOperations,
    enabledPluginIds,
    actions,
    pluginRoutes,
    activeToolNames,
    uiContributions,
  }
}

test('external capability surface matches locked baseline snapshot (zero silent removals)', () => {
  const current = collectCapabilitySnapshot()
  if (process.env.UPDATE_CAPABILITY_BASELINE === '1' && !existsSync(SNAPSHOT_PATH)) {
    mkdirSync(path.dirname(SNAPSHOT_PATH), { recursive: true })
    writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(current, null, 2)}\n`, 'utf8')
  }
  assert.ok(existsSync(SNAPSHOT_PATH), `baseline snapshot missing: ${SNAPSHOT_PATH}`)
  const expected = JSON.parse(readFileSync(SNAPSHOT_PATH, 'utf8'))
  assert.deepEqual(current, expected)
})

test('EventHub.openStream wire-frame baseline: snapshot handshake, live delta, ring replay resume, and cross-epoch resync fallback', () => {
  // 1. Fresh open produces a single `snapshot` handshake carrying bootId + seq and empty replay.
  const liveRec = createRecordingSink()
  const liveHandle = env.kernel.events.openStream(liveRec.sink)
  try {
    assert.equal(liveHandle.handshake.length, 1)
    assert.equal(liveHandle.replay.length, 0)
    const snap = decodeFrame(liveHandle.handshake[0]!)
    assert.equal(snap.name, 'snapshot')
    const bootId = snap.payload.bootId
    const startSeq = snap.payload.seq
    assert.ok(typeof bootId === 'string' && bootId.length > 0, 'snapshot handshake must expose non-empty bootId')
    assert.ok(typeof startSeq === 'number' && Number.isInteger(startSeq) && startSeq >= 0)
    assert.ok(Array.isArray(snap.payload.conversations), 'snapshot handshake must expose conversations list')

    assert.equal(liveHandle.goLive(), true)

    // 2. Publish two ordered events and verify live delivery carries monotonic seq + event payload.
    const pub1 = env.kernel.events.publish('baseline.probe', { step: 1 })
    const pub2 = env.kernel.events.publish('baseline.probe', { step: 2 })
    assert.equal(pub1.frame.seq, startSeq + 1)
    assert.equal(pub2.frame.seq, startSeq + 2)
    assert.equal(liveRec.frames.length, 2)
    assert.equal(liveRec.frames[0]!.name, 'baseline.probe')
    assert.equal(liveRec.frames[0]!.payload.seq, pub1.frame.seq)
    assert.equal(liveRec.frames[1]!.name, 'baseline.probe')
    assert.equal(liveRec.frames[1]!.payload.seq, pub2.frame.seq)

    // 3. Reconnect with matching bootId + afterSeq=startSeq produces `resumed` handshake + ordered ring replay, then live delta.
    const resumeRec = createRecordingSink()
    const resumeHandle = env.kernel.events.openStream(resumeRec.sink, { afterSeq: startSeq, bootId })
    try {
      assert.equal(resumeHandle.handshake.length, 1)
      const resumed = decodeFrame(resumeHandle.handshake[0]!)
      assert.equal(resumed.name, 'resumed')
      assert.equal(resumed.payload.bootId, bootId)
      assert.equal(resumed.payload.seq, startSeq)
      assert.equal(resumed.payload.headSeq, pub2.frame.seq)
      assert.ok(Array.isArray(resumed.payload.conversationLives))
      assert.equal(typeof resumed.payload.serverTime, 'number')

      const replayed = resumeHandle.replay.map(decodeFrame)
      assert.deepEqual(
        replayed.map((f) => ({ name: f.name, seq: f.payload.seq })),
        [
          { name: 'baseline.probe', seq: pub1.frame.seq },
          { name: 'baseline.probe', seq: pub2.frame.seq },
        ],
      )

      assert.equal(resumeHandle.goLive(), true)
      const pub3 = env.kernel.events.publish('baseline.probe', { step: 3 })
      assert.equal(resumeRec.frames.length, 1)
      assert.equal(resumeRec.frames[0]!.name, 'baseline.probe')
      assert.equal(resumeRec.frames[0]!.payload.seq, pub3.frame.seq)
    } finally {
      resumeHandle.close()
    }

    // 4. Mismatched bootId (cross-epoch) or future afterSeq falls back to full `snapshot` resync (never false `resumed`).
    const mismatchRec = createRecordingSink()
    const mismatchHandle = env.kernel.events.openStream(mismatchRec.sink, {
      afterSeq: startSeq,
      bootId: `${bootId}-stale-epoch`,
    })
    try {
      assert.equal(mismatchHandle.handshake.length, 1)
      assert.equal(mismatchHandle.replay.length, 0)
      const resyncSnap = decodeFrame(mismatchHandle.handshake[0]!)
      assert.equal(resyncSnap.name, 'snapshot', 'mismatched bootId must force full snapshot resync')
      assert.equal(resyncSnap.payload.bootId, bootId)
      assert.ok(typeof resyncSnap.payload.seq === 'number' && resyncSnap.payload.seq >= pub2.frame.seq)
    } finally {
      mismatchHandle.close()
    }

    const futureRec = createRecordingSink()
    const futureHandle = env.kernel.events.openStream(futureRec.sink, {
      afterSeq: pub2.frame.seq + 999,
      bootId,
    })
    try {
      assert.equal(futureHandle.handshake.length, 1)
      assert.equal(futureHandle.replay.length, 0)
      const resyncSnap = decodeFrame(futureHandle.handshake[0]!)
      assert.equal(resyncSnap.name, 'snapshot', 'future afterSeq must force full snapshot resync')
      assert.equal(resyncSnap.payload.bootId, bootId)
    } finally {
      futureHandle.close()
    }
  } finally {
    liveHandle.close()
  }
})
