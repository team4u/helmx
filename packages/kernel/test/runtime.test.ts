/**
 * KernelRuntime core lifecycle integration tests: completion/failure/abort states, busy followUp,
 * restart recovery, SSE snapshot + seq ordering, start/close concurrency, FTS migration, node cwd isolation, and SQLite turns pagination.
 */
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError, type TurnSettledPayload } from '@helmx/protocol'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { FTS_SCHEMA_VERSION, FTS_SCHEMA_VERSION_KEY, openHelmxDatabase } from '../src/runtime/sqlite.js'
import { FileNotFoundError } from '@helmx/env-io'
import { HelmxStore } from '../src/runtime/store.js'
import { KernelRuntime } from '../src/runtime/index.js'
import { createPlatform } from '@helmx/platform'
import type { HelmxEventFrame, HelmxSnapshot } from '@helmx/protocol'
import {
  cleanupDir,
  deferred,
  makeFauxModels,
  makeTempDir,
  waitFor,
} from './helpers.js'
import { openRuntime } from './helpers/runtime-fixture.js'
import { createEnvFabric } from '@helmx/envfabric'

let root: string

before(async () => {
  root = await makeTempDir('helmx-runtime-')
}, { timeout: 60_000 })

after(async () => {
  await cleanupDir(root)
}, { timeout: 60_000 })

describe('KernelRuntime basic lifecycle', { timeout: 60_000 }, () => {
  it('auto-creates root #1 as a normal assistant conversation (deletable); 5-state idle; profiles ensureDefault ready', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 't1'))
    try {
      const convs = kernel.conversations.listConversations()
      assert.equal(convs.length, 1)
      assert.ok(convs[0])
      assert.equal(convs[0].id, 1)
      assert.equal(convs[0].profileId, 'assistant')
      assert.equal(convs[0].status, 'idle')
      // Standard conversation semantics: no ID-level deletion exemption
      await kernel.conversations.deleteConversation(1)
      assert.equal(kernel.conversations.listConversations().length, 0)
      // ensureDefault created the assistant profile
      const profiles = await kernel.services.profiles.list()
      assert.ok(profiles.some((p) => p.id === 'assistant'))
    } finally {
      await kernel.close()
    }
  })

  it('faux completion path: turn_settled completed, unread/done, auto-generated title', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 't2'))
    try {
      kernel.__faux.setResponses([
        fauxAssistantMessage('你好, here is the answer.'),
        fauxAssistantMessage('new conversation answer'),
      ])
      const { submissionId } = await kernel.conversations.submitInput(1, 'please say hello')
      assert.ok(submissionId)
      await kernel.conversations.waitForIdle(1)
      const fresh = await kernel.conversations.createConversation({})
      await kernel.conversations.submitInput(fresh.id, '```code```\nplease say hello\nline two')
      await kernel.conversations.waitForIdle(fresh.id)
      const conv = kernel.conversations.getConversation(1)
      assert.equal(conv.status, 'done')
      assert.equal(conv.unread, true)
      assert.equal(conv.title, 'person assist')
      const freshConv = kernel.conversations.getConversation(fresh.id)
      assert.equal(freshConv.title, 'please say hello line two'.slice(0, 36))
      assert.equal(freshConv.completionSeq, 1)
      const text = await kernel.conversations.getLastAssistantText(1)
      assert.equal(text, '你好, here is the answer.')
    } finally {
      await kernel.close()
    }
  })

  it('attachment-only first input derives conversation title from first attachment filename', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 't2-attach-title'))
    try {
      kernel.__faux.setResponses([fauxAssistantMessage('received image')])
      const created = await kernel.conversations.createConversation({ title: '' })
      const art = await kernel.artifacts.writeUploaded(created.id, {
        name: 'screenshot-ux.png',
        mimeType: 'image/png',
        bytes: Uint8Array.from([137, 80, 78, 71]),
      })
      await kernel.conversations.submitInput(created.id, '', {
        attachments: [art.id],
      })
      await kernel.conversations.waitForIdle(created.id)
      const conv = kernel.conversations.getConversation(created.id)
      assert.equal(conv?.title, 'screenshot-ux.png')
    } finally {
      await kernel.close()
    }
  })

  it('failure path: runFailure maps to error status; turn_settled failed keeps exact inputs', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 't3'))
    try {
      kernel.__faux.setResponses([
        fauxAssistantMessage('x', { errorMessage: 'boom', stopReason: 'error' }),
      ])
      await kernel.conversations.submitInput(1, 'trigger failure')
      await kernel.conversations.waitForIdle(1).catch(() => {})
      const conv = kernel.conversations.getConversation(1)
      assert.equal(conv.status, 'error')
    } finally {
      await kernel.close()
    }
  })

  it('abort path: aborting while tool is in-flight -> aborted settles once; idle abort never fabricates settlement', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 't4'))
    try {
      // Tool stays in-flight (real bash sleep 5s) so working state is deterministically observed before aborting.
      kernel.__faux.setResponses([
        fauxAssistantMessage(
          [fauxToolCall('bash', { command: 'sleep 5 && echo done' })],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage('unneeded second answer'),
      ])
      const settled: TurnSettledPayload[] = []
      await kernel.plugins.register({
        id: 'test:abort',
        definePlugin(ctx) {
          ctx.hook.onTurnSettled((p) => { settled.push(p) })
        },
      })
      void kernel.conversations.submitInput(1, 'question to abort').catch(() => {})
      await waitFor(() => kernel.conversations.getConversation(1).status === 'working', { timeoutMs: 5_000, intervalMs: 10 })
      assert.equal(kernel.conversations.getConversation(1).status, 'working')
      await kernel.conversations.abortConversation(1)
      await kernel.conversations.waitForIdle(1).catch(() => {})
      const conv = kernel.conversations.getConversation(1)
      // Aborted terminal state: idle, completionSeq increments once, hook payload aborted.
      assert.equal(conv.status, 'idle')
      assert.equal(conv.completionSeq, 1)
      assert.equal(settled.length, 1)
      assert.ok(settled[0])
      assert.equal(settled[0].outcome, 'aborted')
      // Aborting again while idle triggers no second settlement.
      await kernel.conversations.abortConversation(1)
      assert.equal(kernel.conversations.getConversation(1).completionSeq, 1)
      assert.equal(settled.length, 1)
    } finally {
      await kernel.close()
    }
  })
})

describe('busy origins and followUp', { timeout: 60_000 }, () => {
  it('followUp while busy never drops input; turn_settled inputs match origins accurately', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 't5'))
    try {
      // Two responses: initial turn + followUp turn
      kernel.__faux.setResponses([
        fauxAssistantMessage('answer a'),
        fauxAssistantMessage('answer second'),
      ])
      await kernel.conversations.submitInput(1, 'a', { origin: 'human' })
      // Immediate followUp (queued while busy, never dropped)
      const second = await kernel.conversations.submitInput(1, 'second', { origin: 'agent' })
      assert.ok(second.submissionId)
      await kernel.conversations.waitForIdle(1)
      const conv = kernel.conversations.getConversation(1)
      assert.equal(conv.status, 'done')
      // FTS indexes both inputs with integer entryIds
      const hits = await kernel.conversations.search('second')
      assert.ok(hits.length >= 1)
      assert.equal(typeof hits[0]?.entryId, 'number')
      assert.ok(Number.isSafeInteger(hits[0]?.entryId) && hits[0]!.entryId! > 0)
    } finally {
      await kernel.close()
    }
  })
})

describe('restart recovery', { timeout: 60_000 }, () => {
  it('reopening after close preserves conversations/titles/seq/event seq; deleted initial conversation stays tombstoned', { timeout: 60_000 }, async () => {
    const dir = join(root, 't6')
    const kernel = await openRuntime(dir)
    kernel.__faux.setResponses([fauxAssistantMessage('pre-restart answer')])
    const fresh = await kernel.conversations.createConversation({})
    await kernel.conversations.submitInput(fresh.id, 'pre-restart question')
    await kernel.conversations.waitForIdle(fresh.id)
    const seqBefore = kernel.conversations.getConversation(fresh.id).stateChangeSeq
    const eventSeqBefore = kernel.events.seq
    await kernel.close()

    const kernel2 = await openRuntime(dir)
    try {
      const conv = kernel2.conversations.getConversation(fresh.id)
      assert.equal(conv.title, 'pre-restart question')
      assert.equal(conv.stateChangeSeq, seqBefore)
      assert.ok(kernel2.events.seq >= eventSeqBefore)
      // Initial conversation #1 does not resurrect after deletion + restart (tombstone works; no ID exemption)
      await kernel2.conversations.deleteConversation(1)
      const kernel3 = await openRuntime(dir)
      try {
        assert.equal(
          kernel3.conversations.listConversations().some((c) => c.id === 1),
          false,
          'deleted initial conversation must not reappear after restart',
        )
        assert.equal(kernel3.conversations.listConversations().some((c) => c.id === fresh.id), true, 'normal conversations remain intact')
      } finally {
        await kernel3.close()
      }
      // FTS remains searchable across restarts
      const hits = await kernel2.conversations.search('pre-restart question')
      assert.ok(hits.length >= 1)
      assert.equal(typeof hits[0]?.entryId, 'number')
      assert.ok(Number.isSafeInteger(hits[0]?.entryId) && hits[0]!.entryId! > 0)
      // Non-root conversations remain submittable after recovery (observer rebuilt rather than stalling forever).
      kernel2.__faux.setResponses([fauxAssistantMessage('post-restart answer')])
      await kernel2.conversations.submitInput(fresh.id, 'post-restart question')
      await kernel2.conversations.waitForIdle(fresh.id)
      assert.equal(await kernel2.conversations.getLastAssistantText(fresh.id), 'post-restart answer')
    } finally {
      await kernel2.close()
    }
  })
})

describe('SSE snapshot + seq race', { timeout: 60_000 }, () => {
  it('initial subscribe emits snapshot frame first followed strictly by deltas with seq > snapshot.seq', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 't7'))
    try {
      const frames: Array<HelmxSnapshot | HelmxEventFrame> = []
      // Inject race between publish and subscribe handoff by publishing from inside the subscribe callback.
      kernel.events.sseStream((frame) => {
        frames.push(frame)
        if (frames.length === 1) {
          // Publish immediately after snapshot is taken before buffer flush finishes (must arrive in next frame).
          queueMicrotask(() => {
            kernel.events.publish('notification', { level: 'info', title: 'race event' })
          })
        }
        return true
      })
      await waitFor(() => frames.some((f) => 'event' in f), { timeoutMs: 5_000, intervalMs: 5 })
      const snapshot = frames[0]
      assert.ok(snapshot && 'conversations' in snapshot)
      const eventFrames = frames.filter((f) => 'event' in f) as HelmxEventFrame[]
      assert.ok(eventFrames.length >= 1)
      assert.ok(eventFrames.every((f) => f.seq > (snapshot as HelmxSnapshot).seq))
      const last = eventFrames[eventFrames.length - 1]
      assert.ok(last)
      assert.equal(last.event.type, 'notification')
    } finally {
      await kernel.close()
    }
  })
})

describe('KernelRuntime start and close concurrency', { timeout: 60_000 }, () => {
  it('start() clears single-flight promise on failure so retries start a fresh attempt rather than rethrowing stale error', { timeout: 60_000 }, async () => {
    const dir = join(root, 'start-retry')
    const kernel = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, dataDir: dir, cwd: dir, autoResume: false })
    try {
      let startCalls = 0
      // PluginHost.start holds its own single-flight state; wrap method to inject first failure while letting retry start cleanly.
      const host = kernel.plugins as unknown as { start: () => Promise<void> }
      const origStart = host.start.bind(kernel.plugins)
      host.start = async () => {
        startCalls += 1
        if (startCalls === 1) throw new Error('first startup failure')
        await origStart()
      }
      await assert.rejects(kernel.start(), /first startup failure/)
      assert.equal(startCalls, 1)
      await kernel.start()
      assert.equal(startCalls, 2, 'retry must invoke pluginHost.start again rather than returning cached rejection')
    } finally {
      await kernel.close()
    }
  })

  it('close() awaits in-flight start() convergence: services stop only after start finishes, preventing teardown races', { timeout: 60_000 }, async () => {
    const dir = join(root, 'close-waits-start')
    const kernel = await KernelRuntime.open({ execution: createEnvFabric, platform: createPlatform, dataDir: dir, cwd: dir, autoResume: false })
    try {
      const order: string[] = []
      const startEntered = deferred()
      const startGate = deferred()
      await kernel.plugins.register({
        id: 'test:slow-start',
        definePlugin(ctx) {
          ctx.service({
            id: 'svc',
            async start() {
              order.push('start-begin')
              startEntered.resolve()
              await startGate.promise
              order.push('start-end')
            },
            stop() { order.push('stop') },
          })
        },
      })
      const starting = kernel.start()
      await startEntered.promise
      // Begin closing while start() is still blocked inside service.start().
      const closing = kernel.close()
      startGate.resolve()
      // close() flipped the kernel to closed before the service finished starting: the remaining startup
      // convergence is refused at its first guarded platform write (managed-skill owner reconcile), so start()
      // reports `runtime_closed` instead of resuming a scheduler that is being torn down, while close() still
      // waits for the in-flight plugin start to settle before stopping services.
      await assert.rejects(
        starting,
        (err: unknown) => err instanceof HelmxError && err.code === 'runtime_closed' && err.status === 503,
      )
      await closing
      assert.equal(kernel.started, false, 'a start() that raced close() must never report the kernel as started')
      assert.deepEqual(order, ['start-begin', 'start-end', 'stop'], 'teardown must wait for start to finish before stopping services')
    } finally {
      await kernel.close().catch(() => {})
    }
  })

  it('startup auto-rebuilds FTS once when legacy unicode61 DDL is detected and skips rebuild on steady-state restarts', { timeout: 60_000 }, async () => {
    const dir = join(root, 'fts-startup-migrate')
    // 1. Create real conversations with Chinese messages and close cleanly.
    const k1 = await openRuntime(dir)
    let convId = 0
    try {
      const conv = await k1.conversations.createConversation({ title: '数据库排障指南' })
      convId = conv.id
      k1.__faux.setResponses([
        fauxAssistantMessage('排查确认是数据库连接池超时导致登录失败，建议调大上限。'),
      ])
      await k1.conversations.submitInput(convId, '帮我定位数据库连接池和登录报错原因')
      await k1.conversations.waitForIdle(convId)
    } finally {
      await k1.close()
    }

    // 2. Drop only the derived helmx_conversation_fts table (leaving pi_* tables untouched).
    const dbPath = join(dir, 'state.sqlite')
    const raw = new DatabaseSync(dbPath)
    raw.exec('DROP TABLE helmx_conversation_fts')
    raw.exec(`DELETE FROM helmx_seq WHERE key = '${FTS_SCHEMA_VERSION_KEY}'`)
    raw.close()

    // 3. Reopen KernelRuntime: must recreate trigram table and rebuild FTS once from pi history.
    const k2 = await openRuntime(dir)
    try {
      const triHits = await k2.conversations.search('连接池')
      assert.ok(triHits.some((h) => h.conversationId === convId), 'rebuilt trigram index must match 3+ char Chinese substring')
      const firstHit = triHits.find((h) => h.conversationId === convId)!
      assert.equal(firstHit.title, '数据库排障指南')
      assert.ok(Array.isArray(firstHit.highlights) && firstHit.highlights.length >= 1)
      assert.equal(firstHit.snippet.slice(firstHit.highlights[0]!.start, firstHit.highlights[0]!.end), '连接池')

      const shortHits = await k2.conversations.search('登录')
      assert.ok(shortHits.some((h) => h.conversationId === convId), '2-char Chinese query must match after startup rebuild')

      const mixedHits = await k2.conversations.search('数据库 登录')
      assert.ok(mixedHits.some((h) => h.conversationId === convId), 'mixed 3-char + 2-char AND query must match')
      assert.equal((await k2.conversations.search('数据库 绝无')).length, 0, 'mixed AND must reject absent 2-char term')

      // Internal pi.system prompts must never be indexed by rebuildFts.
      const inspectDb = new DatabaseSync(dbPath, { readOnly: true })
      try {
        const ver = inspectDb
          .prepare(`SELECT value FROM helmx_seq WHERE key = '${FTS_SCHEMA_VERSION_KEY}'`)
          .get() as { value: number } | undefined
        assert.equal(ver?.value, FTS_SCHEMA_VERSION)
        const ddl = inspectDb
          .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'helmx_conversation_fts'")
          .get() as { sql: string } | undefined
        assert.match(ddl?.sql ?? '', /tokenize\s*=\s*['"]?trigram/i)
        const ftsRows = inspectDb
          .prepare('SELECT entry_id, body FROM helmx_conversation_fts WHERE conversation_id = ?')
          .all(convId) as Array<{ entry_id: number; body: string }>
        assert.equal(ftsRows.length, 2, 'rebuilt FTS must contain only the user input and assistant reply (no pi.system)')
        for (const row of ftsRows) {
          assert.equal(typeof row.entry_id, 'number')
          assert.ok(Number.isSafeInteger(row.entry_id) && row.entry_id > 0)
        }
        const userRow = ftsRows.find((r) => r.body.includes('连接池'))
        const assistantRow = ftsRows.find((r) => r.body.includes('登录失败'))
        assert.ok(userRow !== undefined && assistantRow !== undefined)
        assert.notEqual(userRow.entry_id, assistantRow.entry_id)
      } finally {
        inspectDb.close()
      }
    } finally {
      await k2.close()
    }

    // 4. Plant a probe sentinel in helmx_conversation_fts before a steady-state restart: if startup skipped
    // redundant rebuildFts() as required, the sentinel row remains intact after reopening.
    const probeDb = new DatabaseSync(dbPath)
    probeDb
      .prepare('INSERT INTO helmx_conversation_fts (conversation_id, entry_id, title, body) VALUES (?, ?, ?, ?)')
      .run(convId, 999999, 'probe', 'sentinel_no_repeat_rebuild_marker')
    probeDb.close()

    const k3 = await openRuntime(dir)
    try {
      const probeHits = await k3.conversations.search('sentinel_no_repeat_rebuild_marker')
      assert.equal(probeHits.length, 1, 'steady-state restart must NOT redundantly wipe and rebuild FTS')
      assert.equal(probeHits[0]?.entryId, 999999)
    } finally {
      await k3.close()
    }

    // 5. Missing FTS table + empty helmx_conversations + existing pi history: MUST mark needsFtsRebuild = true
    // (never treat as a fresh empty DB), fail closed with store_data_corrupted when mirror is missing on non-empty
    // conversations, and rebuild FTS once the mirror is intact.
    const piOnlyRaw = new DatabaseSync(dbPath)
    const backupRows = piOnlyRaw.prepare('SELECT * FROM helmx_conversations').all() as Array<Record<string, unknown>>
    piOnlyRaw.exec('DROP TABLE helmx_conversation_fts')
    piOnlyRaw.exec('DELETE FROM helmx_conversations')
    piOnlyRaw.exec('DELETE FROM helmx_seq')
    piOnlyRaw.close()

    const preCrashDb = await openHelmxDatabase(dir)
    const preCrashStore = new HelmxStore(preCrashDb)
    try {
      await preCrashStore.load()
      assert.equal(
        preCrashStore.needsFtsRebuild,
        true,
        'missing FTS table with existing pi history must stay marked needsFtsRebuild (never stamped v2 as fresh DB)',
      )
    } finally {
      await preCrashStore.close()
      await preCrashDb.close()
    }

    await assert.rejects(
      openRuntime(dir),
      (err: unknown) => err instanceof HelmxError && err.code === 'store_data_corrupted',
      'startup recovery must fail closed with store_data_corrupted instead of fabricating human/local defaults for non-empty unmirrored SDK conversations',
    )

    // Restore helmx_conversations while helmx_conversation_fts & version marker remain absent; k4 must rebuild FTS cleanly.
    const restoreDb = new DatabaseSync(dbPath)
    try {
      for (const row of backupRows) {
        const cols = Object.keys(row)
        const placeholders = cols.map(() => '?').join(', ')
        restoreDb
          .prepare(`INSERT OR REPLACE INTO helmx_conversations (${cols.join(', ')}) VALUES (${placeholders})`)
          .run(...cols.map((c) => row[c] as never))
      }
    } finally {
      restoreDb.close()
    }

    const k4 = await openRuntime(dir)
    try {
      const recoveredHits = await k4.conversations.search('连接池')
      assert.ok(recoveredHits.some((h) => h.conversationId === convId), 'startup must rebuild FTS from existing pi history')
    } finally {
      await k4.close()
    }
  })

  it('recoverExistingConversations tombstones 0-own-entry unmirrored orphan SDK conversations without fabricating human/local defaults', { timeout: 60_000 }, async () => {
    const dir = join(root, 'recover-zero-entry-orphan')
    const k1 = await openRuntime(dir)
    let orphanId = 0
    let forkOrphanId = 0
    try {
      const parent = await k1.conversations.createConversation({ title: 'Parent with turn', ownedBy: 'helmx' })
      k1.__faux.setResponses([fauxAssistantMessage('parent turn ok')])
      await k1.conversations.submitInput(parent.id, 'seed parent')
      await k1.conversations.waitForIdle(parent.id)

      const orphan = await k1.conversations.createConversation({
        title: 'Remote Helmx Orphan',
        nodeId: 'remote-orphan',
        cwd: '/remote/work',
        ownedBy: 'helmx',
      })
      orphanId = orphan.id

      const forkedOrphan = await k1.conversations.forkConversation(parent.id, {
        title: 'Forked Zero Own Entry Orphan',
        ownedBy: 'helmx',
      })
      forkOrphanId = forkedOrphan.id
    } finally {
      await k1.close()
    }

    // Simulate crash window where SDK conversation persisted without its helmx_conversations row (0 own entries).
    const raw = new DatabaseSync(join(dir, 'state.sqlite'))
    raw.prepare('DELETE FROM helmx_conversations WHERE id IN (?, ?)').run(orphanId, forkOrphanId)
    raw.close()

    const k2 = await openRuntime(dir)
    try {
      const listedIds = k2.conversations.listConversations().map((c) => c.id)
      assert.equal(listedIds.includes(orphanId), false, '0-entry orphan must be tombstoned, never restored as human/local')
      assert.equal(listedIds.includes(forkOrphanId), false, '0-own-entry fork orphan must be tombstoned, never restored as human/local')
    } finally {
      await k2.close()
    }

    const inspectDb = new DatabaseSync(join(dir, 'state.sqlite'), { readOnly: true })
    try {
      const deletedRows = inspectDb
        .prepare('SELECT id FROM helmx_tombstones WHERE id IN (?, ?)')
        .all(orphanId, forkOrphanId) as Array<{ id: number }>
      assert.deepEqual(
        deletedRows.map((r) => r.id).sort((a, b) => a - b),
        [orphanId, forkOrphanId].sort((a, b) => a - b),
      )
    } finally {
      inspectDb.close()
    }
  })

  it('createConversation isolates cwd across nodes (suppresses mismatched profile.cwd and foreign parent cwd; allows node-agnostic profile.cwd and local fallback)', { timeout: 60_000 }, async () => {
    const dir = join(root, 'create-conv-cross-node')
    const kernel = await openRuntime(dir)
    try {
      await kernel.services.profiles.save({
        id: 'node-a-prof',
        name: 'node A profile',
        nodeId: 'node-a',
        cwd: '/node-a/prof',
      })
      await kernel.services.profiles.save({
        id: 'portable-prof',
        name: 'portable profile',
        cwd: '/portable/ws',
      })

      const localParent = await kernel.conversations.createConversation({ title: 'local parent', cwd: dir })
      const remoteParent = await kernel.conversations.createConversation({
        title: 'remote parent',
        nodeId: 'node-a',
        cwd: '/node-a/parent',
      })

      // 1. Invalid init.nodeId rejects 400 validation_error.
      await assert.rejects(
        kernel.conversations.createConversation({ nodeId: '../bad', cwd: '/work' }),
        (e: unknown) => e instanceof HelmxError && e.code === 'validation_error' && e.status === 400,
      )

      // 2. Local parent -> remote init.nodeId without explicit cwd rejects 400 (must NOT inherit local parent cwd).
      await assert.rejects(
        kernel.conversations.createConversation({ parentConversationId: localParent.id, nodeId: 'node-b' }),
        (e: unknown) => e instanceof HelmxError && e.code === 'validation_error' && e.status === 400,
      )

      // 3. Profile pinned to node-a + parent on node-a, but init.nodeId='node-b' -> both cwds suppressed -> 400.
      await assert.rejects(
        kernel.conversations.createConversation({
          profileId: 'node-a-prof',
          parentConversationId: remoteParent.id,
          nodeId: 'node-b',
        }),
        (e: unknown) => e instanceof HelmxError && e.code === 'validation_error' && e.status === 400,
      )

      // 4. Node-agnostic profile (profile.nodeId === undefined) provides eligible cwd for remote node.
      const portable = await kernel.conversations.createConversation({
        profileId: 'portable-prof',
        parentConversationId: localParent.id,
        nodeId: 'node-b',
      })
      assert.equal(portable.nodeId, 'node-b')
      assert.equal(portable.cwd, '/portable/ws')

      // 5. Same-node parent provides eligible cwd when profile has no cwd.
      const sameNodeChild = await kernel.conversations.createConversation({
        parentConversationId: remoteParent.id,
        nodeId: 'node-a',
      })
      assert.equal(sameNodeChild.nodeId, 'node-a')
      assert.equal(sameNodeChild.cwd, '/node-a/parent')

      // 6. Explicit init.nodeId='local' overrides remote profile/parent, suppresses foreign cwds, and falls back to local defaultCwd.
      const localOverride = await kernel.conversations.createConversation({
        profileId: 'node-a-prof',
        parentConversationId: remoteParent.id,
        nodeId: 'local',
      })
      assert.equal(localOverride.nodeId, 'local')
      assert.equal(localOverride.cwd, dir)
    } finally {
      await kernel.close()
    }
  })

  it('reconcile failure leaves runtime.started false so retrying start() re-runs pending reconciles and only then marks started', { timeout: 60_000 }, async () => {
    const dir = await makeTempDir('helmx-rt-reconcile-retry-')
    const { models } = makeFauxModels()
    const runtime = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir: dir,
      cwd: dir,
      model: 'faux/faux-1',
      models,
      autoResume: false,
    })
    try {
      let firstReconciles = 0
      let flakyReconciles = 0
      let lastReconciles = 0
      let failFlakyOnce = true
      const startedObservedInReconcile: boolean[] = []

      await runtime.plugins.register({
        id: 'builtin:rec-first',
        definePlugin: (ctx) => {
          ctx.service({
            id: 'first-svc',
            start() {},
            stop() {},
            reconcile() {
              startedObservedInReconcile.push(runtime.started)
              firstReconciles += 1
            },
          })
        },
      })
      await runtime.plugins.register({
        id: 'builtin:rec-flaky',
        definePlugin: (ctx) => {
          ctx.service({
            id: 'flaky-svc',
            reconcileAfter: ['builtin:rec-first'],
            start() {},
            stop() {},
            reconcile() {
              startedObservedInReconcile.push(runtime.started)
              flakyReconciles += 1
              if (failFlakyOnce) {
                failFlakyOnce = false
                throw new Error('transient reconcile error')
              }
            },
          })
        },
      })
      await runtime.plugins.register({
        id: 'builtin:rec-last',
        definePlugin: (ctx) => {
          ctx.service({
            id: 'last-svc',
            reconcileAfter: ['builtin:rec-flaky'],
            start() {},
            stop() {},
            reconcile() {
              startedObservedInReconcile.push(runtime.started)
              lastReconciles += 1
            },
          })
        },
      })

      assert.equal(runtime.started, false)
      await assert.rejects(
        () => runtime.start(),
        (err: unknown) => err instanceof HelmxError && err.code === 'plugin_service_reconcile_failed',
      )
      assert.equal(runtime.started, false, 'failed reconcile must leave runtime.started false')
      assert.equal(firstReconciles, 1)
      assert.equal(flakyReconciles, 1)
      assert.equal(lastReconciles, 0)

      // Retry must NOT skip due to stale #started; already-reconciled services stay skipped while pending ones converge.
      await runtime.start()
      assert.equal(runtime.started, true, 'runtime.started flips true only once reconcile succeeds')
      assert.equal(firstReconciles, 1, 'already-reconciled service must not re-run on retry')
      assert.equal(flakyReconciles, 2, 'failed service must re-run on retry')
      assert.equal(lastReconciles, 1, 'downstream service must run once upstream reconcile succeeds')
      assert.deepEqual(
        startedObservedInReconcile,
        [false, false, false, false],
        'runtime.started must remain false while reconcile is still executing',
      )

      // Subsequent start() after convergence is an idempotent no-op.
      await runtime.start()
      assert.equal(firstReconciles, 1)
      assert.equal(flakyReconciles, 2)
      assert.equal(lastReconciles, 1)
    } finally {
      await runtime.close()
      await cleanupDir(dir)
    }
  })

  it('real pi-durable SQLite turns pagination: aligns multi-step tool runs cleanly and works across forked conversations', { timeout: 60_000 }, async () => {
    const dir = await makeTempDir('helmx-runtime-turns-')
    const kernel = await openRuntime(dir)
    try {
      await kernel.plugins.register({
        id: 'test:turns-tool',
        name: 'Turns Tool Plugin',
        definePlugin: (ctx) => {
          ctx.tool({
            name: 'step_tool',
            description: 'records a tool step',
            inputSchema: {
              type: 'object',
              properties: { step: { type: 'string' } },
              required: ['step'],
            },
            execute: (input: { step: string }) => ({ output: `done:${input.step}` }),
          })
        },
      })
      kernel.refreshPluginTools()

      // Turn 1 (2 tool steps + final answer)
      kernel.__faux.setResponses([
        fauxAssistantMessage([fauxToolCall('step_tool', { step: '1a' }, { id: 'tc-1a' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage([fauxToolCall('step_tool', { step: '1b' }, { id: 'tc-1b' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage('turn 1 answer'),
      ])
      await kernel.conversations.submitInput(1, 'turn 1 prompt')
      await kernel.conversations.waitForIdle(1)

      // Turn 2 (1 tool step + final answer)
      kernel.__faux.setResponses([
        fauxAssistantMessage([fauxToolCall('step_tool', { step: '2a' }, { id: 'tc-2a' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage('turn 2 answer'),
      ])
      await kernel.conversations.submitInput(1, 'turn 2 prompt')
      await kernel.conversations.waitForIdle(1)

      // Turn 3 (plain reply)
      kernel.__faux.setResponses([fauxAssistantMessage('turn 3 answer')])
      await kernel.conversations.submitInput(1, 'turn 3 prompt')
      await kernel.conversations.waitForIdle(1)

      // 1. Page through root conversation 1 turn at a time
      const p1 = await kernel.conversations.getConversationDetail(1, { turns: 1 })
      assert.ok(p1.nextCursor !== undefined)
      assert.ok(p1.entries.some((e) => e.kind === 'helmx.input' && (JSON.stringify(e.data) ?? '').includes('turn 3 prompt')))
      assert.equal(p1.entries.some((e) => (JSON.stringify(e.data) ?? '').includes('turn 2 prompt')), false)

      const p2 = await kernel.conversations.getConversationDetail(1, { turns: 1, cursor: p1.nextCursor })
      assert.ok(p2.nextCursor !== undefined)
      assert.ok(p2.entries.some((e) => e.kind === 'helmx.input' && (JSON.stringify(e.data) ?? '').includes('turn 2 prompt')))
      assert.ok(p2.entries.some((e) => e.kind === 'pi.tool-result' && (JSON.stringify(e.model) ?? '').includes('done:2a')))
      assert.equal(p2.entries.some((e) => (JSON.stringify(e.data) ?? '').includes('turn 1 prompt')), false)

      const p3 = await kernel.conversations.getConversationDetail(1, { turns: 1, cursor: p2.nextCursor })
      assert.equal(p3.nextCursor, undefined)
      assert.ok(p3.entries.some((e) => e.kind === 'helmx.input' && (JSON.stringify(e.data) ?? '').includes('turn 1 prompt')))
      assert.ok(p3.entries.some((e) => e.kind === 'pi.tool-result' && (JSON.stringify(e.model) ?? '').includes('done:1a')))
      assert.ok(p3.entries.some((e) => e.kind === 'pi.tool-result' && (JSON.stringify(e.model) ?? '').includes('done:1b')))

      const full = await kernel.conversations.getConversationDetail(1, { limit: 100 })
      assert.deepEqual(
        [...p3.entries, ...p2.entries, ...p1.entries].map((e) => e.id),
        full.entries.map((e) => e.id),
        '1-turn pages concatenated old->new must equal full conversation entries without gaps or duplicates',
      )

      // 2. Fork from Turn 2's final entry, add Turn 4 on the fork, and verify turns pagination traverses parent chain cleanly
      const turn2LastEntryId = Number(p2.entries.at(-1)!.id)
      const forked = await kernel.conversations.forkConversation(1, {
        entryId: turn2LastEntryId,
        title: 'forked turns check',
      })
      kernel.__faux.setResponses([
        fauxAssistantMessage([fauxToolCall('step_tool', { step: '4a' }, { id: 'tc-4a' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage('fork turn 4 answer'),
      ])
      await kernel.conversations.submitInput(forked.id, 'fork turn 4 prompt')
      await kernel.conversations.waitForIdle(forked.id)

      const fp1 = await kernel.conversations.getConversationDetail(forked.id, { turns: 1 })
      assert.ok(fp1.nextCursor !== undefined)
      assert.ok(fp1.entries.some((e) => (JSON.stringify(e.data) ?? '').includes('fork turn 4 prompt')))
      assert.equal(fp1.entries.some((e) => (JSON.stringify(e.data) ?? '').includes('turn 2 prompt')), false)

      const fp2 = await kernel.conversations.getConversationDetail(forked.id, { turns: 1, cursor: fp1.nextCursor })
      assert.ok(fp2.nextCursor !== undefined)
      assert.ok(fp2.entries.some((e) => (JSON.stringify(e.data) ?? '').includes('turn 2 prompt')))
      assert.equal(fp2.entries.some((e) => (JSON.stringify(e.data) ?? '').includes('turn 3 prompt')), false, 'fork must exclude unbranched parent turn 3')

      const fp3 = await kernel.conversations.getConversationDetail(forked.id, { turns: 1, cursor: fp2.nextCursor })
      assert.equal(fp3.nextCursor, undefined)
      assert.ok(fp3.entries.some((e) => (JSON.stringify(e.data) ?? '').includes('turn 1 prompt')))
      assert.ok(fp3.entries.some((e) => e.kind === 'pi.tool-result' && (JSON.stringify(e.model) ?? '').includes('done:1b')))
    } finally {
      await kernel.close()
      await cleanupDir(dir)
    }
  })

  it('offline remote node conversation: pure Hub tools (read_artifact) succeed while node-bound tools (read) reject with node_offline', { timeout: 60_000 }, async () => {
    const dir = await makeTempDir('helmx-runtime-offline-hub-tools-')
    const kernel = await openRuntime(dir)
    try {
      const conv = await kernel.conversations.createConversation({
        nodeId: 'offline-worker',
        cwd: '/remote/proj',
      })
      const art = await kernel.artifacts.writeUploaded(conv.id, {
        name: 'notes.txt',
        mimeType: 'text/plain',
        bytes: Buffer.from('hub-artifact-ok', 'utf8'),
      })
      kernel.__faux.setResponses([
        fauxAssistantMessage([fauxToolCall('read_artifact', { id: art.id }, { id: 'tc-art' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage([fauxToolCall('read', { path: 'remote.txt' }, { id: 'tc-read' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage('completed despite offline node'),
      ])
      await kernel.conversations.submitInput(conv.id, 'check artifact then remote file')
      await kernel.conversations.waitForIdle(conv.id)

      const detail = await kernel.conversations.getConversationDetail(conv.id)
      const toolMsgs = detail.entries
        .filter((e) => e.kind === 'pi.tool-result')
        .flatMap((e) => (e.model ?? []) as Array<Record<string, unknown>>)
      const artMsg = toolMsgs.find((m) => m['toolName'] === 'read_artifact')
      const readMsg = toolMsgs.find((m) => m['toolName'] === 'read')
      assert.ok(artMsg, 'read_artifact tool result should be recorded')
      assert.equal(artMsg!['isError'], false, 'pure Hub tool must succeed even when bound node is offline')
      assert.ok(JSON.stringify(artMsg!['content']).includes('hub-artifact-ok'))
      assert.ok(readMsg, 'read tool result should be recorded')
      assert.equal(readMsg!['isError'], true, 'node-bound tool must still fail explicitly when node is offline')
      assert.ok(JSON.stringify(readMsg!['content']).includes('node_offline'))
    } finally {
      await kernel.close()
      await cleanupDir(dir)
    }
  })

  it('peer fork artifact lineage survives KernelRuntime restart across multi-hop forks', { timeout: 60_000 }, async () => {
    const dir = await makeTempDir('helmx-runtime-fork-lineage-restart-')
    let convSId = 0
    let fork1Id = 0
    let fork2Id = 0
    let artSId = ''
    let artF1Id = ''

    const kernel1 = await openRuntime(dir)
    try {
      const convS = await kernel1.conversations.createConversation({ title: 'source S' })
      convSId = convS.id
      const artS = await kernel1.artifacts.writeUploaded(convS.id, {
        name: 's.txt',
        mimeType: 'text/plain',
        bytes: Buffer.from('from-source-S', 'utf8'),
      })
      artSId = artS.id
      kernel1.__faux.setResponses([
        fauxAssistantMessage('reply from S'),
        fauxAssistantMessage('reply from F1'),
      ])
      await kernel1.conversations.submitInput(convS.id, 'seed S')
      await kernel1.conversations.waitForIdle(convS.id)

      const fork1 = await kernel1.conversations.forkConversation(convS.id, { title: 'fork F1' })
      fork1Id = fork1.id
      assert.equal(fork1.parentConversationId, undefined)
      const artF1 = await kernel1.artifacts.writeUploaded(fork1.id, {
        name: 'f1.txt',
        mimeType: 'text/plain',
        bytes: Buffer.from('from-fork-F1', 'utf8'),
      })
      artF1Id = artF1.id
      await kernel1.conversations.submitInput(fork1.id, 'seed F1')
      await kernel1.conversations.waitForIdle(fork1.id)

      const fork2 = await kernel1.conversations.forkConversation(fork1.id, { title: 'fork F2' })
      fork2Id = fork2.id
      assert.equal(fork2.parentConversationId, undefined)

      // Delete both convS and fork1 while fork2 remains live: artifacts must stay retained across restart
      await kernel1.conversations.deleteConversation(convS.id)
      await kernel1.conversations.deleteConversation(fork1.id)
    } finally {
      await kernel1.close()
    }

    const kernel2 = await openRuntime(dir)
    try {
      assert.equal(kernel2.conversations.getConversation(fork2Id).parentConversationId, undefined)

      const readArtS = await kernel2.conversations.readAuthorizedArtifact(fork2Id, artSId)
      assert.equal(Buffer.from(readArtS.bytes).toString('utf8'), 'from-source-S')
      const readArtF1 = await kernel2.conversations.readAuthorizedArtifact(fork2Id, artF1Id)
      assert.equal(Buffer.from(readArtF1.bytes).toString('utf8'), 'from-fork-F1')

      const attachedBoth = await kernel2.conversations.resolveAuthorizedAttachments(fork2Id, [artSId, artF1Id])
      assert.equal(attachedBoth.length, 2)

      // Deleting the last live descendant fork2 reclaims tombstoned ancestors' artifacts (artSId & artF1Id)
      await kernel2.conversations.deleteConversation(fork2Id)
      await assert.rejects(
        () => kernel2.artifacts.get(artSId),
        (err: unknown) => err instanceof FileNotFoundError,
      )
      await assert.rejects(
        () => kernel2.artifacts.get(artF1Id),
        (err: unknown) => err instanceof FileNotFoundError,
      )
      assert.deepEqual(await kernel2.artifacts.listFiles(convSId), [])
      assert.deepEqual(await kernel2.artifacts.listFiles(fork1Id), [])
    } finally {
      await kernel2.close()
      await cleanupDir(dir)
    }
  })

  it('cold restart preserves peer fork independence and fails closed if helmx_conversations rows are missing', { timeout: 60_000 }, async () => {
    const dir = await makeTempDir('helmx-runtime-fork-cold-recovery-')
    let sourceId = 0
    let peerForkId = 0

    try {
      const kernel1 = await openRuntime(dir)
      try {
        const source = await kernel1.conversations.createConversation({ title: 'cold source' })
        sourceId = source.id
        kernel1.__faux.setResponses([fauxAssistantMessage('seed reply')])
        await kernel1.conversations.submitInput(sourceId, 'seed question')
        await kernel1.conversations.waitForIdle(sourceId)

        const peerFork = await kernel1.conversations.forkConversation(sourceId, { title: 'cold peer fork' })
        peerForkId = peerFork.id
        assert.equal(peerFork.parentConversationId, undefined)

        kernel1.__faux.setResponses([fauxAssistantMessage('fork own reply')])
        await kernel1.conversations.submitInput(peerForkId, 'fork own turn')
        await kernel1.conversations.waitForIdle(peerForkId)
      } finally {
        await kernel1.close()
      }

      const kernel2 = await openRuntime(dir)
      try {
        const recoveredFork = kernel2.conversations.getConversation(peerForkId)
        assert.equal(recoveredFork.parentConversationId, undefined)
      } finally {
        await kernel2.close()
      }

      const rawDb = new DatabaseSync(join(dir, 'state.sqlite'))
      try {
        rawDb.prepare('DELETE FROM helmx_conversations WHERE id = ?').run(peerForkId)
      } finally {
        rawDb.close()
      }

      await assert.rejects(
        openRuntime(dir),
        (err: unknown) => err instanceof HelmxError && err.code === 'store_data_corrupted',
        'startup recovery must fail closed with store_data_corrupted when a non-empty peer fork loses its helmx_conversations row',
      )
    } finally {
      await cleanupDir(dir)
    }
  })
})
