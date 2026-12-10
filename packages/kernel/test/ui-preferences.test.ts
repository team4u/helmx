/**
 * Server-persisted UI preferences (`UiPreferencesStore`, `/api/preferences/ui`,
 * `core:preferences.{ui_get,ui_update}`, SSE `snapshot.uiPreferences`, and
 * `ui_preferences.changed` live / hot-reload broadcast) tests.
 */
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'vitest'
import { JsonConfigFile } from '@helmx/env-io'
import { createEnvFabric } from '@helmx/envfabric'
import { createPlatform } from '@helmx/platform'
import { HelmxError, type HelmxEvent, type UiPreferences } from '@helmx/protocol'
import { assembleHelmxEvent } from '../src/runtime/event-validation.js'
import { KernelRuntime, UiPreferencesStore, type EventStreamFrame } from '../src/runtime/index.js'
import { cleanupDir, makeFauxModels, makeTempDir } from './helpers.js'
import { apiCall } from './helpers/http-api.js'

const DECODER = new TextDecoder()

function decodeFrame(frame: EventStreamFrame): { name: string; payload: Record<string, unknown> } {
  return {
    name: frame.name,
    payload: JSON.parse(DECODER.decode(frame.data)) as Record<string, unknown>,
  }
}

describe('UiPreferencesStore, HTTP /api/preferences/ui, core:preferences actions, and SSE sync', () => {
  it('UiPreferencesStore validates strictly, persists cleanly to config.json, enforces writability, and emits only on diff', async (t) => {
    const dir = await makeTempDir('helmx-ui-prefs-store-')
    t.onTestFinished(() => cleanupDir(dir))

    const configPath = join(dir, 'config.json')
    const config = new JsonConfigFile(configPath)
    let writable = true
    const events: HelmxEvent[] = []

    const store = new UiPreferencesStore({
      config,
      assertWritable: () => {
        if (!writable) throw new HelmxError('storage_read_only', 'read-only host', 503)
      },
      events: {
        publish: (type, payload) => {
          events.push(assembleHelmxEvent(type, payload, (s) => s))
        },
      },
    })

    // Default snapshot before any disk data
    assert.deepEqual(await store.load(), {
      sidebarViews: { pinnedOverrides: {}, pinnedOrder: [] },
    })
    assert.equal(events.length, 0)

    // Strict input rejections
    await assert.rejects(
      () => store.update({ sidebarViews: { pinnedOverrides: { badKeyNoSlash: true }, pinnedOrder: [] } }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    await assert.rejects(
      () =>
        store.update({
          sidebarViews: {
            pinnedOverrides: {},
            pinnedOrder: ['builtin:notes/library', 'builtin:notes/library'],
          },
        }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )
    await assert.rejects(
      () => store.update({ sidebarViews: { pinnedOverrides: {}, pinnedOrder: [] }, extra: 1 }),
      (err: unknown) => err instanceof HelmxError && err.code === 'validation_error' && err.status === 400,
    )

    // Valid update persists under config.json.uiPreferences and emits event
    const nextPrefs: UiPreferences = {
      sidebarViews: {
        pinnedOverrides: {
          'builtin:triggers/triggers': true,
          'builtin:notes/library': false,
        },
        pinnedOrder: ['builtin:triggers/triggers', 'builtin:terminal/main'],
      },
    }
    const saved = await store.update(nextPrefs)
    assert.deepEqual(saved, nextPrefs)
    assert.deepEqual(store.getSnapshot(), nextPrefs)
    assert.equal(events.length, 1)
    assert.equal(events[0]?.type, 'ui_preferences.changed')

    const onDisk = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>
    assert.deepEqual(onDisk['uiPreferences'], nextPrefs)

    // Unrelated config.json write + load({ emitOnChange: true }) must NOT emit spurious ui_preferences.changed
    await config.updateBy((cur) => ({ ...cur, unrelatedFlag: true }))
    await store.load({ emitOnChange: true })
    assert.equal(events.length, 1, 'unrelated config.json edit must not broadcast ui_preferences.changed')

    // External config.json edit to uiPreferences + load({ emitOnChange: true }) DOES broadcast
    const externalPrefs: UiPreferences = {
      sidebarViews: {
        pinnedOverrides: { 'builtin:acp/agents': true },
        pinnedOrder: ['builtin:acp/agents'],
      },
    }
    await writeFile(configPath, JSON.stringify({ ...onDisk, uiPreferences: externalPrefs }, null, 2), 'utf8')
    await config.invalidateCache()
    await store.load({ emitOnChange: true })
    assert.deepEqual(store.getSnapshot(), externalPrefs)
    assert.equal(events.length, 2)

    // Resetting to defaults deletes the config.json.uiPreferences key cleanly
    await store.update({ sidebarViews: { pinnedOverrides: {}, pinnedOrder: [] } })
    const afterReset = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>
    assert.equal('uiPreferences' in afterReset, false, 'default preferences omit uiPreferences key on disk')
    assert.equal(events.length, 3)

    // Read-only guard rejects writes
    writable = false
    await assert.rejects(
      () => store.update(nextPrefs),
      (err: unknown) => err instanceof HelmxError && err.code === 'storage_read_only' && err.status === 503,
    )
  })

  it('KernelRuntime exposes GET/PUT /api/preferences/ui, core:preferences actions, and SSE snapshot + live frames', async (t) => {
    const dir = await makeTempDir('helmx-ui-prefs-runtime-')
    const { models } = makeFauxModels()
    const rt = await KernelRuntime.open({
      dataDir: join(dir, 'data'),
      cwd: dir,
      platform: createPlatform,
      execution: createEnvFabric,
      model: 'faux/faux-1',
      models,
    })
    t.onTestFinished(async () => {
      try {
        await rt.close()
      } finally {
        await cleanupDir(dir)
      }
    })

    // Initial GET returns default preferences
    const initialRes = await apiCall(rt, 'GET', '/api/preferences/ui')
    assert.equal(initialRes.status, 200)
    assert.deepEqual(initialRes.body, {
      sidebarViews: { pinnedOverrides: {}, pinnedOrder: [] },
    })

    // Open SSE stream before update to verify both first-frame snapshot and live incremental event
    const frames: Array<{ name: string; payload: Record<string, unknown> }> = []
    const stream = rt.events.openStream({
      send(frame) {
        frames.push(decodeFrame(frame))
        return true
      },
      close() {},
    })
    t.onTestFinished(() => stream.close())
    assert.equal(stream.handshake.length, 1)
    const initialSnap = decodeFrame(stream.handshake[0]!)
    assert.equal(initialSnap.name, 'snapshot')
    assert.deepEqual(initialSnap.payload['uiPreferences'], {
      sidebarViews: { pinnedOverrides: {}, pinnedOrder: [] },
    })
    stream.goLive()

    // PUT /api/preferences/ui persists and emits ui_preferences.changed
    const updated: UiPreferences = {
      sidebarViews: {
        pinnedOverrides: {
          '@acme/desk/board': true,
          'builtin:workflow/library': false,
        },
        pinnedOrder: ['@acme/desk/board', 'builtin:terminal/main'],
      },
    }
    const putRes = await apiCall(rt, 'PUT', '/api/preferences/ui', updated)
    assert.equal(putRes.status, 200)
    assert.deepEqual(putRes.body, updated)

    const liveEvent = frames.find((f) => f.name === 'ui_preferences.changed')
    assert.ok(liveEvent !== undefined, 'PUT /api/preferences/ui must broadcast ui_preferences.changed on SSE')
    assert.deepEqual((liveEvent.payload['event'] as { preferences: UiPreferences }).preferences, updated)

    // Subsequent SSE connection receives updated preferences synchronously in first-frame snapshot
    const stream2 = rt.events.openStream({
      send() {
        return true
      },
      close() {},
    })
    t.onTestFinished(() => stream2.close())
    const snap2 = decodeFrame(stream2.handshake[0]!)
    assert.deepEqual(snap2.payload['uiPreferences'], updated)

    // core:preferences.ui_get and core:preferences.ui_update work symmetrically via PluginHost actions
    const viaActionGet = await rt.plugins.invokeAction('core:preferences', 'ui_get', {}, { conversationId: 0 })
    assert.deepEqual(viaActionGet, updated)

    const resetPrefs: UiPreferences = { sidebarViews: { pinnedOverrides: {}, pinnedOrder: [] } }
    const viaActionPut = await rt.plugins.invokeAction('core:preferences', 'ui_update', resetPrefs, { conversationId: 0 })
    assert.deepEqual(viaActionPut, resetPrefs)

    const afterActionGet = await apiCall(rt, 'GET', '/api/preferences/ui')
    assert.equal(afterActionGet.status, 200)
    assert.deepEqual(afterActionGet.body, resetPrefs)
  })
})
