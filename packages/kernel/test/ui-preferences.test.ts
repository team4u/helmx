/**
 * Server-persisted UI preferences (`UiPreferencesStore`, `/api/preferences/ui`,
 * `core:preferences.{ui_get,ui_update}`, SSE `snapshot.uiPreferences` & `ui_preferences.changed`).
 */
import { rejectsCode } from './helpers/errors.js'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { JsonConfigFile } from '@helmx/env-io'
import { HelmxError, type HelmxEvent, type UiPreferences } from '@helmx/protocol'
import { assembleHelmxEvent } from '../src/runtime/event-validation.js'
import { UiPreferencesStore, type EventStreamFrame } from '../src/runtime/index.js'
import { useTempDir } from './helpers.js'
import { apiCall } from './helpers/http-api.js'
import { openTestRuntime } from './helpers/runtime-fixture.js'

const DECODER = new TextDecoder()
const DEFAULT_PREFS: UiPreferences = { sidebarViews: { pinnedOverrides: {}, pinnedOrder: [] } }
const decodeFrame = (f: EventStreamFrame) => ({ name: f.name, payload: JSON.parse(DECODER.decode(f.data)) as Record<string, unknown> })

describe('UiPreferencesStore, HTTP /api/preferences/ui, core:preferences actions, and SSE sync', () => {
  it('two concurrent navigation edits commit one default and never store the expected snapshot', async t => {
    const config = new JsonConfigFile(join(useTempDir(t, 'helmx-prefs-race-'), 'config.json'))
    const store = new UiPreferencesStore({ config, assertWritable() {}, assertHomeConversation() {} })
    const expected = await store.load()
    const results = await Promise.allSettled([7, 8].map(assistantHomeConversationId => store.update({ ...expected, assistantHomeConversationId, expected })))
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
    const rejected = results.find(r => r.status === 'rejected')
    assert.equal(rejected?.reason.code, 'ui_preferences_conflict')
    const winner = store.getSnapshot()
    assert.ok(winner.assistantHomeConversationId)
    assert.deepEqual((await config.get()).uiPreferences, winner)
    await rejectsCode(() => store.update({ ...winner, expected }), 'ui_preferences_conflict', 409)
    assert.deepEqual(await store.update({ ...DEFAULT_PREFS, expected: winner }), DEFAULT_PREFS)
  })

  it('UiPreferencesStore validates strictly, persists cleanly to config.json, enforces writability, and emits only on diff', async (t) => {
    const configPath = join(useTempDir(t, 'helmx-ui-prefs-store-'), 'config.json')
    const config = new JsonConfigFile(configPath)
    let writable = true
    const events: HelmxEvent[] = []
    const store = new UiPreferencesStore({
      config,
      assertHomeConversation: id => assert.equal(id, 27),
      assertWritable: () => { if (!writable) throw new HelmxError('storage_read_only', 'read-only host', 503) },
      events: { publish: (type, payload) => { events.push(assembleHelmxEvent(type, payload, (s) => s)) } },
    })

    assert.deepEqual(await store.load(), DEFAULT_PREFS)
    assert.equal(events.length, 0)
    for (const bad of [
      ...[0, -1, 1.5, "2", null].map(assistantHomeConversationId => ({ ...DEFAULT_PREFS, assistantHomeConversationId })),
      { sidebarViews: { pinnedOverrides: { badKeyNoSlash: true }, pinnedOrder: [] } },
      { sidebarViews: { pinnedOverrides: {}, pinnedOrder: ['builtin:notes/library', 'builtin:notes/library'] } },
      { sidebarViews: { pinnedOverrides: {}, pinnedOrder: [] }, extra: 1 },
    ]) {
      await rejectsCode(() => store.update(bad), 'validation_error', 400)
    }

    const nextPrefs: UiPreferences = {
      sidebarViews: {
        pinnedOverrides: { 'builtin:triggers/triggers': true, 'builtin:notes/library': false },
        pinnedOrder: ['builtin:triggers/triggers', 'builtin:terminal/main'],
      },
    }
    assert.deepEqual(await store.update(nextPrefs), nextPrefs)
    assert.deepEqual(store.getSnapshot(), nextPrefs)
    assert.equal(events.length, 1)
    assert.equal(events[0]?.type, 'ui_preferences.changed')

    const onDisk = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>
    assert.deepEqual(onDisk['uiPreferences'], nextPrefs)

    await config.updateBy((cur) => ({ ...cur, unrelatedFlag: true }))
    await store.load({ emitOnChange: true })
    assert.equal(events.length, 1)

    const externalPrefs: UiPreferences = { sidebarViews: { pinnedOverrides: { 'builtin:acp/agents': true }, pinnedOrder: ['builtin:acp/agents'] } }
    await writeFile(configPath, JSON.stringify({ ...onDisk, uiPreferences: externalPrefs }, null, 2), 'utf8')
    await config.invalidateCache()
    await store.load({ emitOnChange: true })
    assert.deepEqual(store.getSnapshot(), externalPrefs)
    assert.equal(events.length, 2)

    await store.update(DEFAULT_PREFS)
    assert.equal('uiPreferences' in (JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>), false)
    assert.equal(events.length, 3)
    const assistantOnly = { ...DEFAULT_PREFS, assistantHomeConversationId: 27 }
    await store.update(assistantOnly)
    assert.deepEqual(await store.load(), assistantOnly)

    writable = false
    await rejectsCode(() => store.update(nextPrefs), 'storage_read_only', 503)
  })

  it('KernelRuntime exposes GET/PUT /api/preferences/ui, core:preferences actions, and SSE snapshot + live frames', async (t) => {
    const rt = await openTestRuntime(t, { prefix: 'helmx-ui-prefs-runtime-' })

    const initialRes = await apiCall(rt, 'GET', '/api/preferences/ui')
    assert.equal(initialRes.status, 200)
    assert.deepEqual(initialRes.body, DEFAULT_PREFS)

    const frames: Array<{ name: string; payload: Record<string, unknown> }> = []
    const stream = rt.events.openStream({ send: (f) => { frames.push(decodeFrame(f)); return true }, close() {} })
    t.onTestFinished(() => stream.close())
    const handshake = [...stream.handshake]
    assert.equal(handshake.length, 1)
    const initialSnap = decodeFrame(handshake[0]!)
    assert.equal(initialSnap.name, 'snapshot')
    assert.deepEqual(initialSnap.payload['uiPreferences'], DEFAULT_PREFS)
    stream.goLive()

    const updated: UiPreferences = {
      assistantHomeConversationId: (await rt.conversations.createConversation({ title: 'Personal' })).id,
      sidebarViews: { pinnedOverrides: { '@acme/desk/board': true, 'builtin:workflow/library': false }, pinnedOrder: ['@acme/desk/board', 'builtin:terminal/main'] },
    }
    assert.equal((await apiCall(rt, 'PUT', '/api/preferences/ui', { ...updated, assistantHomeConversationId: 999999 })).status, 404)
    await apiCall(rt, 'POST', '/api/profiles', { id: 'coder', name: 'Coder' })
    const otherProfile = await rt.conversations.createConversation({ profileId: 'coder' })
    const automated = await rt.conversations.createConversation({ ownedBy: 'helmx' })
    const archived = await rt.conversations.createConversation({ tags: ['helmx:archived'] })
    const child = await rt.conversations.createConversation({ parentConversationId: updated.assistantHomeConversationId })
    for (const c of [otherProfile, automated, archived, child]) {
      assert.equal((await apiCall(rt, 'PUT', '/api/preferences/ui', { ...updated, assistantHomeConversationId: c.id })).status, 400)
    }
    const putRes = await apiCall(rt, 'PUT', '/api/preferences/ui', updated)
    assert.equal(putRes.status, 200)
    assert.deepEqual(putRes.body, updated)

    const liveEvent = frames.find((f) => f.name === 'ui_preferences.changed')
    assert.ok(liveEvent !== undefined)
    assert.deepEqual((liveEvent.payload['event'] as { preferences: UiPreferences }).preferences, updated)

    const stream2 = rt.events.openStream({ send: () => true, close() {} })
    t.onTestFinished(() => stream2.close())
    assert.deepEqual(decodeFrame([...stream2.handshake][0]!).payload['uiPreferences'], updated)

    assert.deepEqual(await rt.plugins.invokeAction('core:preferences', 'ui_get', {}, { conversationId: 0 }), updated)
    assert.deepEqual(await rt.plugins.invokeAction('core:preferences', 'ui_update', DEFAULT_PREFS, { conversationId: 0 }), DEFAULT_PREFS)
    const afterReset = await apiCall(rt, 'GET', '/api/preferences/ui')
    assert.equal(afterReset.status, 200)
    assert.deepEqual(afterReset.body, DEFAULT_PREFS)
  })
})
