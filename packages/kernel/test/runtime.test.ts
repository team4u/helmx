/**
 * KernelRuntime core lifecycle integration tests: completion/failure/abort states, busy followUp,
 * restart recovery, SSE snapshot + seq ordering, start/close concurrency, FTS migration,
 * node cwd isolation, SQLite turns pagination, fork lineage, and LateBound contract.
 */
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable'
import { FileNotFoundError } from '@helmx/env-io'
import { HelmxError, type HelmxEventFrame, type HelmxSnapshot } from '@helmx/protocol'
import { LateBound } from '../src/runtime/late-bound.js'
import { FTS_SCHEMA_VERSION, FTS_SCHEMA_VERSION_KEY, openHelmxDatabase } from '../src/runtime/sqlite.js'
import { withResource, fauxToolMsg, assertRejectsCode, deferred, useTempDir, waitFor } from './helpers.js'
import { collectSettled } from './helpers/conv-fixture.js'
import { RecordingEventSink, startStream } from './helpers/event-stream-sink.js'
import { openStoreAt, withRawDb } from './helpers/store-fixture.js'
import { submitAndWait, openRuntime, openTestRuntime } from './helpers/runtime-fixture.js'
import { makeTestPlugin } from './helpers/plugin-fixture.js'

describe('KernelRuntime basic lifecycle', () => {
  it('auto-creates root #1 (deletable), ensures assistant profile, handles completion/auto-title/attachments/error', async (t) => {
    const kernel = await openTestRuntime(t)
    const convs = kernel.conversations.listConversations()
    assert.equal(convs.length, 1)
    assert.deepEqual([convs[0]!.id, convs[0]!.profileId, convs[0]!.status], [1, 'assistant', 'idle'])
    assert.ok((await kernel.services.profiles.list()).some((p) => p.id === 'assistant'))

    // Completion, unread/done, auto-title
    kernel.__faux.setResponses([
      fauxAssistantMessage('你好, here is the answer.'),
      fauxAssistantMessage('new conversation answer'),
      fauxAssistantMessage('received image'),
      fauxAssistantMessage('x', { errorMessage: 'boom', stopReason: 'error' }),
    ])
    assert.equal((await kernel.conversations.submitInput(1, 'please say hello')).status, 'accepted')
    await kernel.conversations.waitForIdle(1)
    const conv1 = kernel.conversations.getConversation(1)
    assert.deepEqual([conv1.status, conv1.unread, conv1.title], ['done', true, 'please say hello'])
    assert.equal(await kernel.conversations.getLastAssistantText(1), '你好, here is the answer.')

    const fresh = await kernel.conversations.createConversation({})
    await submitAndWait(kernel.conversations, fresh.id, '```code```\nplease say hello\nline two')
    const freshConv = kernel.conversations.getConversation(fresh.id)
    assert.equal(freshConv.title, 'please say hello line two'.slice(0, 36))
    assert.equal(freshConv.completionSeq, 1)

    // Attachment-only first input derives title from filename
    const attConv = await kernel.conversations.createConversation({ title: '' })
    const art = await kernel.artifacts.writeUploaded(attConv.id, {
      name: 'screenshot-ux.png', mimeType: 'image/png', bytes: Uint8Array.from([137, 80, 78, 71]),
    })
    await submitAndWait(kernel.conversations, attConv.id, '', { attachments: [art.id] })
    assert.equal(kernel.conversations.getConversation(attConv.id)?.title, 'screenshot-ux.png')

    // Failure path maps to error status
    await kernel.conversations.submitInput(fresh.id, 'trigger failure')
    await kernel.conversations.waitForIdle(fresh.id).catch(() => {})
    assert.equal(kernel.conversations.getConversation(fresh.id).status, 'error')

    // Root #1 has no deletion exemption
    await kernel.conversations.deleteConversation(1)
    assert.equal(kernel.conversations.listConversations().some((c) => c.id === 1), false)
  })

  it('abort path settles once and idle abort is no-op; followUp while busy keeps inputs and FTS entryId', async (t) => {
    const kernel = await openTestRuntime(t)
    const settled = await collectSettled(kernel, 'test:abort')
    kernel.__faux.setResponses([
      fauxToolMsg('bash', { command: 'sleep 5 && echo done' }),
      fauxAssistantMessage('unneeded second answer'),
    ])
    void kernel.conversations.submitInput(1, 'question to abort').catch(() => {})
    await waitFor(() => kernel.conversations.getConversation(1).status === 'working', { timeoutMs: 5_000, intervalMs: 10 })
    await kernel.conversations.abortConversation(1)
    await kernel.conversations.waitForIdle(1).catch(() => {})
    assert.deepEqual([kernel.conversations.getConversation(1).status, kernel.conversations.getConversation(1).completionSeq], ['idle', 1])
    assert.equal(settled.length, 1)
    assert.equal(settled[0]?.outcome, 'aborted')

    await kernel.conversations.abortConversation(1)
    assert.equal(kernel.conversations.getConversation(1).completionSeq, 1)
    assert.equal(settled.length, 1)

    // followUp while busy never drops input & FTS records valid entryId
    kernel.__faux.setResponses([fauxAssistantMessage('answer a'), fauxAssistantMessage('answer second')])
    await kernel.conversations.submitInput(1, 'a', { origin: 'human' })
    assert.equal((await kernel.conversations.submitInput(1, 'second', { origin: 'agent' })).status, 'accepted')
    await kernel.conversations.waitForIdle(1)
    assert.equal(kernel.conversations.getConversation(1).status, 'done')
    const { hits } = await kernel.conversations.search('second')
    assert.ok(hits.length >= 1 && Number.isSafeInteger(hits[0]?.entryId) && hits[0]!.entryId! > 0)
  })
})

describe('restart recovery & event stream', () => {
  it('reopening preserves conversations/titles/seq/FTS; deleted #1 stays tombstoned', async (t) => {
    const dir = useTempDir(t, 'helmx-runtime-restart-')
    const { fresh, seqBefore, eventSeqBefore } = await withResource(openRuntime(dir), async (k1) => {
      k1.__faux.setResponses([fauxAssistantMessage('pre-restart answer')])
      const fresh = await k1.conversations.createConversation({})
      await submitAndWait(k1.conversations, fresh.id, 'pre-restart question')
      const seqBefore = k1.conversations.getConversation(fresh.id).stateChangeSeq
      return { fresh, seqBefore, eventSeqBefore: k1.events.seq }
    })

    const k2 = await openTestRuntime(t, { dir })
    assert.equal(k2.conversations.getConversation(fresh.id).title, 'pre-restart question')
    assert.equal(k2.conversations.getConversation(fresh.id).stateChangeSeq, seqBefore)
    assert.ok(k2.events.seq >= eventSeqBefore)

    await k2.conversations.deleteConversation(1)
    await withResource(openRuntime(dir), async (k3) => {
      const ids = k3.conversations.listConversations().map((c) => c.id)
      assert.equal(ids.includes(1), false)
      assert.equal(ids.includes(fresh.id), true)
    })

    const { hits } = await k2.conversations.search('pre-restart question')
    assert.ok(hits.length >= 1 && Number.isSafeInteger(hits[0]?.entryId) && hits[0]!.entryId! > 0)
    k2.__faux.setResponses([fauxAssistantMessage('post-restart answer')])
    await submitAndWait(k2.conversations, fresh.id, 'post-restart question')
    assert.equal(await k2.conversations.getLastAssistantText(fresh.id), 'post-restart answer')
  })

  it('event stream handshake snapshot comes first followed strictly by deltas with seq > snapshot.seq', async (t) => {
    const kernel = await openTestRuntime(t)
    const sink = new RecordingEventSink()
    const handle = kernel.events.openStream(sink)
    kernel.events.publish('notification', { level: 'info', title: 'race event' })
    assert.equal(sink.frames.length, 0)
    assert.equal(startStream(handle, sink), true)
    assert.deepEqual(sink.names(), ['snapshot', 'notification'])
    const snapshot = sink.frames[0]!.data as HelmxSnapshot
    const delta = sink.frames[1]!.data as HelmxEventFrame
    assert.ok(Array.isArray(snapshot.conversations) && delta.seq > snapshot.seq && delta.event.type === 'notification')
    handle.close()
  })
})

describe('KernelRuntime start/close concurrency, FTS rebuild, orphans & node isolation', () => {
  it('start() clears single-flight promise on failure; close() awaits in-flight start()', async (t) => {
    const k1 = await openTestRuntime(t, { useFaux: false, autoResume: false })
    let startCalls = 0
    const host = k1.plugins as unknown as { start: () => Promise<void> }
    const origStart = host.start.bind(k1.plugins)
    host.start = async () => {
      if (++startCalls === 1) throw new Error('first startup failure')
      await origStart()
    }
    await assert.rejects(k1.start(), /first startup failure/)
    await k1.start()
    assert.equal(startCalls, 2)

    const k2 = await openTestRuntime(t, { useFaux: false, autoResume: false })
    const order: string[] = []
    const startEntered = deferred(), startGate = deferred()
    await k2.plugins.register(makeTestPlugin('test:slow-start', (ctx) => {
      ctx.service({
        id: 'svc',
        async start() { order.push('start-begin'); startEntered.resolve(); await startGate.promise; order.push('start-end') },
        stop() { order.push('stop') },
      })
    }))
    const starting = k2.start()
    await startEntered.promise
    const closing = k2.close()
    startGate.resolve()
    await assertRejectsCode(() => starting, 'runtime_closed', 503)
    await closing
    assert.equal(k2.started, false)
    assert.deepEqual(order, ['start-begin', 'start-end', 'stop'])
  })

  it('startup auto-rebuilds FTS once on legacy DDL, skips steady-state rebuild, and fails closed on missing mirror', async (t) => {
    const dir = useTempDir(t, 'helmx-runtime-fts-')
    const dbPath = join(dir, 'state.sqlite')
    const convId = await withResource(openRuntime(dir), async (k1) => {
      const convId = (await k1.conversations.createConversation({ title: '数据库排障指南' })).id
      k1.__faux.setResponses([fauxAssistantMessage('排查确认是数据库连接池超时导致登录失败，建议调大上限。')])
      await submitAndWait(k1.conversations, convId, '帮我定位数据库连接池和登录报错原因')
      return convId
    })

    withRawDb(dbPath, (raw) => {
      raw.exec('DROP TABLE helmx_conversation_fts')
      raw.exec(`DELETE FROM helmx_seq WHERE key = '${FTS_SCHEMA_VERSION_KEY}'`)
    })

    await withResource(openRuntime(dir), async (k2) => {
      const { hits: triHits } = await k2.conversations.search('连接池')
      const firstHit = triHits.find((h) => h.conversationId === convId)!
      assert.ok(firstHit && firstHit.title === '数据库排障指南' && Array.isArray(firstHit.highlights) && firstHit.highlights.length >= 1)
      assert.equal(firstHit.snippet.slice(firstHit.highlights[0]!.start, firstHit.highlights[0]!.end), '连接池')
      assert.ok((await k2.conversations.search('登录')).hits.some((h) => h.conversationId === convId))
      assert.ok((await k2.conversations.search('数据库 登录')).hits.some((h) => h.conversationId === convId))
      assert.equal((await k2.conversations.search('数据库 绝无')).hits.length, 0)

      withRawDb(dbPath, (db) => {
        const ver = db.prepare(`SELECT value FROM helmx_seq WHERE key = '${FTS_SCHEMA_VERSION_KEY}'`).get() as { value: number } | undefined
        assert.equal(ver?.value, FTS_SCHEMA_VERSION)
        const ddl = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'helmx_conversation_fts'").get() as { sql: string } | undefined
        assert.match(ddl?.sql ?? '', /tokenize\s*=\s*['"]?trigram/i)
        const rows = db.prepare('SELECT entry_id, body FROM helmx_conversation_fts WHERE conversation_id = ?').all(convId) as Array<{ entry_id: number; body: string }>
        assert.equal(rows.length, 2)
        assert.ok(rows.every((r) => Number.isSafeInteger(r.entry_id) && r.entry_id > 0))
        const u = rows.find((r) => r.body.includes('连接池')), a = rows.find((r) => r.body.includes('登录失败'))
        assert.ok(u && a && u.entry_id !== a.entry_id)
      }, true)
    })

    // Sentinel row confirms steady-state restart skips redundant rebuild
    withRawDb(dbPath, (db) => {
      db.prepare('INSERT INTO helmx_conversation_fts (conversation_id, entry_id, title, body) VALUES (?, ?, ?, ?)').run(
        convId, 999999, 'probe', 'sentinel_no_repeat_rebuild_marker',
      )
    })
    await withResource(openRuntime(dir), async (k3) => {
      const { hits } = await k3.conversations.search('sentinel_no_repeat_rebuild_marker')
      assert.equal(hits.length, 1)
      assert.equal(hits[0]?.entryId, 999999)
    })

    // Missing FTS + empty mirror + existing pi history fails closed until mirror restored
    const backupRows = withRawDb(dbPath, (raw) => {
      const rows = raw.prepare('SELECT * FROM helmx_conversations').all() as Array<Record<string, unknown>>
      raw.exec('DROP TABLE helmx_conversation_fts; DELETE FROM helmx_conversations; DELETE FROM helmx_seq')
      return rows
    })
    await withResource(openStoreAt(dir), async ({ store }) => {
      assert.equal(store.needsFtsRebuild, true)
    })
    await assertRejectsCode(() => openRuntime(dir), 'store_data_corrupted')

    withRawDb(dbPath, (db) => {
      for (const row of backupRows) {
        const cols = Object.keys(row)
        db.prepare(`INSERT OR REPLACE INTO helmx_conversations (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(
          ...cols.map((c) => row[c] as never),
        )
      }
    })
    const k4 = await openTestRuntime(t, { dir })
    assert.ok((await k4.conversations.search('连接池')).hits.some((h) => h.conversationId === convId))
  })

  it.for(['history', 'membership'])('refuses to recreate missing #1 metadata with only persisted %s', async (evidence, t) => {
    const dir = useTempDir(t, 'helmx-root-corruption-')
    await withResource(openRuntime(dir), async kernel => {
      if (evidence === 'history') {
        kernel.__faux.setResponses([fauxAssistantMessage('root answer')])
        await submitAndWait(kernel.conversations, 1, 'root question')
      }
    })
    const membership = '{"group":"original"}'
    await withResource(openStoreAt(dir), async ({ store, database }) => {
      const page = await database.storage.scanEntries({ conversationId: ROOT_CONVERSATION_ID }, 1, undefined, BACKGROUND_CONTEXT)
      assert.equal(page.items.length, evidence === 'history' ? 1 : 0)
      await database.db.exec(`DELETE FROM helmx_conversations WHERE id = 1;
        DELETE FROM helmx_conversation_fts; DELETE FROM helmx_fts_map; DELETE FROM helmx_conversation_requests;
        DELETE FROM helmx_plugin_session_docs`)
      if (evidence === 'membership') store.putPluginSessionDoc('test:inactive', 'member', 1, membership)
      await store.flushPublic()
    })
    await assertRejectsCode(() => withResource(openRuntime(dir), async () => {}), 'store_data_corrupted', 500)
    await withResource(openStoreAt(dir), async ({ store }) => {
      assert.equal(store.getConv(1), undefined)
      assert.equal(store.isDeleted(1), false)
      assert.equal(store.getPluginSessionDoc('test:inactive', 'member', 1), evidence === 'membership' ? membership : undefined)
    })
  })

  it('recoverExistingConversations tombstones 0-own-entry unmirrored orphan SDK conversations', async (t) => {
    const dir = useTempDir(t, 'helmx-runtime-orphan-')
    const { orphanId, forkOrphanId } = await withResource(openRuntime(dir), async (k1) => {
      const parent = await k1.conversations.createConversation({ title: 'Parent with turn', ownedBy: 'helmx' })
      k1.__faux.setResponses([fauxAssistantMessage('parent turn ok')])
      await submitAndWait(k1.conversations, parent.id, 'seed parent')

      const orphanId = (await k1.conversations.createConversation({ title: 'Remote Helmx Orphan', nodeId: 'remote-orphan', cwd: '/remote/work', ownedBy: 'helmx' })).id
      const forkOrphanId = (await k1.conversations.forkConversation(parent.id, { title: 'Forked Zero Own Entry Orphan', ownedBy: 'helmx' })).id
      return { orphanId, forkOrphanId }
    })

    withRawDb(join(dir, 'state.sqlite'), (raw) => {
      raw.prepare('DELETE FROM helmx_conversations WHERE id IN (?, ?)').run(orphanId, forkOrphanId)
    })
    const k2 = await openTestRuntime(t, { dir })
    const listedIds = k2.conversations.listConversations().map((c) => c.id)
    assert.equal(listedIds.includes(orphanId), false)
    assert.equal(listedIds.includes(forkOrphanId), false)
    const deletedRows = withRawDb(
      join(dir, 'state.sqlite'),
      (db) => db.prepare('SELECT id FROM helmx_tombstones WHERE id IN (?, ?)').all(orphanId, forkOrphanId) as Array<{ id: number }>,
      true,
    )
    assert.deepEqual(deletedRows.map((r) => r.id).sort((a, b) => a - b), [orphanId, forkOrphanId].sort((a, b) => a - b))
  })

  it('createConversation inherits only same-node parent directories, independent of profile', async (t) => {
    const dir = useTempDir(t, 'helmx-runtime-cross-node-')
    const kernel = await openTestRuntime(t, { dir })
    await kernel.services.profiles.save({ id: 'worker', restrictToCwd: true })
    const localParent = await kernel.conversations.createConversation({ title: 'local parent', cwd: dir })
    const remoteParent = await kernel.conversations.createConversation({ title: 'remote parent', nodeId: 'node-a', cwd: '/node-a/parent' })

    for (const badInit of [
      { nodeId: '../bad', cwd: '/work' },
      { parentConversationId: localParent.id, nodeId: 'node-b' },
      { profileId: 'worker', parentConversationId: remoteParent.id, nodeId: 'node-b' },
    ]) {
      await assertRejectsCode(() => kernel.conversations.createConversation(badInit), 'validation_error', 400)
    }

    for (const target of [
      { parentConversationId: localParent.id, nodeId: 'node-b', cwd: '/node-b/ws' },
      { parentConversationId: remoteParent.id, nodeId: 'node-a' },
      { parentConversationId: remoteParent.id, cwd: '/node-a/parent' },
    ]) {
      await assertRejectsCode(() => kernel.conversations.createConversation(target), 'node_offline', 409)
    }
    const checks: Array<[Parameters<typeof kernel.conversations.createConversation>[0], string, string]> = [
      [{ profileId: 'worker' }, 'local', dir],
      [{ profileId: 'worker', parentConversationId: remoteParent.id }, 'node-a', '/node-a/parent'],
      [{ profileId: 'worker', parentConversationId: remoteParent.id, nodeId: 'local' }, 'local', dir],
    ]
    for (const [init, nodeId, cwd] of checks) {
      const c = await kernel.conversations.createConversation(init)
      assert.deepEqual([c.nodeId, c.cwd], [nodeId, cwd])
    }
  })

  it('reconcile failure leaves runtime.started false until retry converges', async (t) => {
    const runtime = await openTestRuntime(t, { autoResume: false })
    let first = 0, flaky = 0, last = 0, failOnce = true
    const observed: boolean[] = []
    const registerRec = (id: string, svcId: string, reconcileAfter: string[] | undefined, onRec: () => void) =>
      runtime.plugins.register(makeTestPlugin(id, (ctx) => {
        ctx.service({
          id: svcId, ...(reconcileAfter ? { reconcileAfter } : {}), start() {}, stop() {},
          reconcile() { observed.push(runtime.started); onRec() },
        })
      }))
    await registerRec('builtin:rec-first', 'first-svc', undefined, () => { first += 1 })
    await registerRec('builtin:rec-flaky', 'flaky-svc', ['builtin:rec-first'], () => {
      flaky += 1
      if (failOnce) { failOnce = false; throw new Error('transient reconcile error') }
    })
    await registerRec('builtin:rec-last', 'last-svc', ['builtin:rec-flaky'], () => { last += 1 })

    assert.equal(runtime.started, false)
    await assertRejectsCode(() => runtime.start(), 'plugin_service_reconcile_failed')
    assert.deepEqual([runtime.started, first, flaky, last], [false, 1, 1, 0])

    await runtime.start()
    assert.deepEqual([runtime.started, first, flaky, last], [true, 1, 2, 1])
    assert.deepEqual(observed, [false, false, false, false])

    await runtime.start()
    assert.deepEqual([first, flaky, last], [1, 2, 1])
  })

  it('SQLite turns pagination aligns multi-step tool runs and forked chains', async (t) => {
    const kernel = await openTestRuntime(t)
    await kernel.plugins.register(makeTestPlugin('test:turns-tool', (ctx) => {
      ctx.tool({
        name: 'step_tool', description: 'records a tool step',
        inputSchema: { type: 'object', properties: { step: { type: 'string' } }, required: ['step'] },
        execute: (input: { step: string }) => ({ output: `done:${input.step}` }),
      })
    }))
    kernel.refreshPluginTools()
    const hasData = (entries: Array<{ kind: string; data?: unknown }>, text: string, kind?: string) =>
      entries.some((e) => (kind === undefined || e.kind === kind) && (JSON.stringify(e.data) ?? '').includes(text))
    const hasToolOut = (entries: Array<{ kind: string; model?: unknown }>, text: string) =>
      entries.some((e) => e.kind === 'pi.tool-result' && (JSON.stringify(e.model) ?? '').includes(text))

    const runTurn = async (convId: number, prompt: string, responses: ReturnType<typeof fauxAssistantMessage>[]) => {
      kernel.__faux.setResponses(responses)
      await submitAndWait(kernel.conversations, convId, prompt)
    }
    await runTurn(1, 'turn 1 prompt', [
      fauxToolMsg('step_tool', { step: '1a' }, { id: 'tc-1a' }),
      fauxToolMsg('step_tool', { step: '1b' }, { id: 'tc-1b' }),
      fauxAssistantMessage('turn 1 answer'),
    ])
    await runTurn(1, 'turn 2 prompt', [
      fauxToolMsg('step_tool', { step: '2a' }, { id: 'tc-2a' }),
      fauxAssistantMessage('turn 2 answer'),
    ])
    await runTurn(1, 'turn 3 prompt', [fauxAssistantMessage('turn 3 answer')])

    const p1 = await kernel.conversations.getConversationDetail(1, { turns: 1 })
    const p2 = await kernel.conversations.getConversationDetail(1, { turns: 1, cursor: p1.nextCursor })
    const p3 = await kernel.conversations.getConversationDetail(1, { turns: 1, cursor: p2.nextCursor })
    assert.ok(p1.nextCursor && p2.nextCursor && p3.nextCursor === undefined)
    assert.ok(hasData(p1.entries, 'turn 3 prompt', 'helmx.input') && !hasData(p1.entries, 'turn 2 prompt'))
    assert.ok(hasData(p2.entries, 'turn 2 prompt', 'helmx.input') && hasToolOut(p2.entries, 'done:2a') && !hasData(p2.entries, 'turn 1 prompt'))
    assert.ok(hasData(p3.entries, 'turn 1 prompt', 'helmx.input') && hasToolOut(p3.entries, 'done:1a') && hasToolOut(p3.entries, 'done:1b'))

    const full = await kernel.conversations.getConversationDetail(1, { limit: 100 })
    assert.deepEqual([...p3.entries, ...p2.entries, ...p1.entries].map((e) => e.id), full.entries.map((e) => e.id))

    const forked = await kernel.conversations.forkConversation(1, { entryId: Number(p2.entries.at(-1)!.id), title: 'forked turns check' })
    await runTurn(forked.id, 'fork turn 4 prompt', [
      fauxToolMsg('step_tool', { step: '4a' }, { id: 'tc-4a' }),
      fauxAssistantMessage('fork turn 4 answer'),
    ])
    const fp1 = await kernel.conversations.getConversationDetail(forked.id, { turns: 1 })
    const fp2 = await kernel.conversations.getConversationDetail(forked.id, { turns: 1, cursor: fp1.nextCursor })
    const fp3 = await kernel.conversations.getConversationDetail(forked.id, { turns: 1, cursor: fp2.nextCursor })
    assert.ok(fp1.nextCursor && fp2.nextCursor && fp3.nextCursor === undefined)
    assert.ok(hasData(fp1.entries, 'fork turn 4 prompt') && !hasData(fp1.entries, 'turn 2 prompt'))
    assert.ok(hasData(fp2.entries, 'turn 2 prompt') && !hasData(fp2.entries, 'turn 3 prompt'))
    assert.ok(hasData(fp3.entries, 'turn 1 prompt') && hasToolOut(fp3.entries, 'done:1b'))
  })

  it('offline remote node: Hub tools (read_artifact) succeed while node-bound tools (read) reject', async (t) => {
    const kernel = await openTestRuntime(t)
    const conv = await kernel.conversations.createConversation({ nodeId: 'offline-worker', cwd: '/remote/proj' })
    const art = await kernel.artifacts.writeUploaded(conv.id, {
      name: 'notes.txt', mimeType: 'text/plain', bytes: Buffer.from('hub-artifact-ok', 'utf8'),
    })
    kernel.__faux.setResponses([
      fauxToolMsg('read_artifact', { id: art.id }, { id: 'tc-art' }),
      fauxToolMsg('read', { path: 'remote.txt' }, { id: 'tc-read' }),
      fauxAssistantMessage('completed despite offline node'),
    ])
    await submitAndWait(kernel.conversations, conv.id, 'check artifact then remote file')

    const toolMsgs = (await kernel.conversations.getConversationDetail(conv.id)).entries
      .filter((e) => e.kind === 'pi.tool-result')
      .flatMap((e) => (e.model ?? []) as Array<Record<string, unknown>>)
    const artMsg = toolMsgs.find((m) => m['toolName'] === 'read_artifact')!
    const readMsg = toolMsgs.find((m) => m['toolName'] === 'read')!
    assert.ok(artMsg && artMsg['isError'] === false && JSON.stringify(artMsg['content']).includes('hub-artifact-ok'))
    assert.ok(readMsg && readMsg['isError'] === true && JSON.stringify(readMsg['content']).includes('node_offline'))
  })

  it('peer fork artifact lineage survives restart & GC on last live descendant; missing fork mirror fails closed', async (t) => {
    const dir = useTempDir(t, 'helmx-runtime-fork-lineage-')
    const { convSId, fork1Id, fork2Id, artSId, artF1Id } = await withResource(openRuntime(dir), async (k1) => {
      const convS = await k1.conversations.createConversation({ title: 'source S' })
      const artSId = (await k1.artifacts.writeUploaded(convS.id, { name: 's.txt', mimeType: 'text/plain', bytes: Buffer.from('from-source-S', 'utf8') })).id
      k1.__faux.setResponses([fauxAssistantMessage('reply from S'), fauxAssistantMessage('reply from F1'), fauxAssistantMessage('fork2 reply')])
      await submitAndWait(k1.conversations, convS.id, 'seed S')

      const fork1 = await k1.conversations.forkConversation(convS.id, { title: 'fork F1' })
      assert.equal(fork1.parentConversationId, undefined)
      const artF1Id = (await k1.artifacts.writeUploaded(fork1.id, { name: 'f1.txt', mimeType: 'text/plain', bytes: Buffer.from('from-fork-F1', 'utf8') })).id
      await submitAndWait(k1.conversations, fork1.id, 'seed F1')

      const fork2 = await k1.conversations.forkConversation(fork1.id, { title: 'fork F2' })
      assert.equal(fork2.parentConversationId, undefined)
      await submitAndWait(k1.conversations, fork2.id, 'seed F2')

      await k1.conversations.deleteConversation(convS.id)
      await k1.conversations.deleteConversation(fork1.id)
      return { convSId: convS.id, fork1Id: fork1.id, fork2Id: fork2.id, artSId, artF1Id }
    })

    await withResource(openRuntime(dir), async (k2) => {
      assert.equal(k2.conversations.getConversation(fork2Id).parentConversationId, undefined)
      assert.equal(Buffer.from((await k2.conversations.readAuthorizedArtifact(fork2Id, artSId)).bytes).toString('utf8'), 'from-source-S')
      assert.equal(Buffer.from((await k2.conversations.readAuthorizedArtifact(fork2Id, artF1Id)).bytes).toString('utf8'), 'from-fork-F1')
      assert.equal((await k2.conversations.resolveAuthorizedAttachments(fork2Id, [artSId, artF1Id])).length, 2)
    })

    // Missing mirror row for live peer fork fails closed
    const backup = withRawDb(join(dir, 'state.sqlite'), (db) => {
      const row = db.prepare('SELECT * FROM helmx_conversations WHERE id = ?').get(fork2Id) as Record<string, unknown>
      db.prepare('DELETE FROM helmx_conversations WHERE id = ?').run(fork2Id)
      return row
    })
    await assertRejectsCode(() => openRuntime(dir), 'store_data_corrupted')

    // Restore mirror and confirm deleting last live descendant reclaims tombstoned ancestors' artifacts
    withRawDb(join(dir, 'state.sqlite'), (db) => {
      const cols = Object.keys(backup)
      db.prepare(`INSERT INTO helmx_conversations (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(
        ...cols.map((c) => backup[c] as never),
      )
    })
    const k3 = await openTestRuntime(t, { dir })
    await k3.conversations.deleteConversation(fork2Id)
    for (const id of [artSId, artF1Id]) {
      await assert.rejects(() => k3.artifacts.get(id), (err: unknown) => err instanceof FileNotFoundError)
    }
    assert.deepEqual(await k3.artifacts.listFiles(convSId), [])
    assert.deepEqual(await k3.artifacts.listFiles(fork1Id), [])
  })
})

describe('LateBound forward-reference contract', () => {
  interface Probe { readonly id: string }
  const isInternal = (err: unknown, slot: string, pat: RegExp) =>
    err instanceof HelmxError && err.code === 'internal_error' && err.status === 500 && err.message.includes(`'${slot}'`) && pat.test(err.message)

  it('fails before bind, binds once stably, and resolves forward closures', () => {
    const s1 = new LateBound<Probe>('nodes')
    assert.throws(() => s1.get(), (e: unknown) => isInternal(e, 'nodes', /read before bind/))

    const s2 = new LateBound<Probe>('tracker')
    const first: Probe = { id: 'first' }
    const forwardRead = (): string => s2.get().id
    assert.ok(s2.bind(first) === first && s2.get() === first && forwardRead() === 'first')
    assert.throws(() => s2.bind({ id: 'second' }), (e: unknown) => isInternal(e, 'tracker', /already bound/))
    assert.ok(s2.get() === first)
  })
})
