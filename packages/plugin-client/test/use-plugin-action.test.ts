import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { afterEach, test } from 'vitest'
import { PluginClientContext } from '../src/plugin-context.js'
import { usePluginAction } from '../src/ui/use-plugin-action.js'
import { actRender, makeStubPluginCtx, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

const e = React.createElement
afterEach(() => resetHappyDom())

test('usePluginAction DOM: mutex prevents double submit, exposes pendingKey/error, forwards options', async () => {
  const calls: Array<{ actionId: string; input: unknown; options: unknown }> = []
  const notices: Array<{ msg: string; tone: string | undefined }> = []
  let resolveFirst: ((val: unknown) => void) | undefined
  let shouldFail = false

  const pluginCtx = makeStubPluginCtx('builtin:act-demo', {
    callAction: async (actionId: string, input: unknown, options?: unknown) => {
      calls.push({ actionId, input, options })
      if (shouldFail) throw new Error('boom from server')
      return await new Promise((resolve) => { resolveFirst = resolve })
    },
    notify: (msg: string, tone?: string) => { notices.push({ msg, tone }) },
  })

  let api!: ReturnType<typeof usePluginAction>
  function Harness() {
    api = usePluginAction({
      notifyError: true,
      formatError: (err, id) => `${id}: ${err instanceof Error ? err.message : String(err)}`,
    })
    return e('div', {
      'data-pending': String(api.pending),
      'data-key': api.pendingKey ?? '',
      'data-err': api.error ?? '',
    })
  }

  await withMountedRoot(e(PluginClientContext.Provider, { value: pluginCtx }, e(Harness)), async ({ host }) => {
    let p1: Promise<unknown> | undefined
    let p2: Promise<unknown> | undefined
    await actRender(() => {
      p1 = api.run('refresh', { force: true }, { key: 'row:1', pluginId: 'ext:other', conversationId: 42 })
      p2 = api.run('refresh', { force: true }, { key: 'row:2' })
    })
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0], {
      actionId: 'refresh',
      input: { force: true },
      options: { pluginId: 'ext:other', conversationId: 42 },
    })
    assert.equal(await p2, undefined)
    assert.equal(host.querySelector('div')?.getAttribute('data-pending'), 'true')
    assert.equal(host.querySelector('div')?.getAttribute('data-key'), 'row:1')

    await actRender(async () => {
      resolveFirst?.({ ok: true })
      await p1
    })
    assert.equal(host.querySelector('div')?.getAttribute('data-pending'), 'false')
    assert.equal(host.querySelector('div')?.getAttribute('data-key'), '')

    shouldFail = true
    await actRender(async () => { assert.equal(await api.run('remove', { id: 'x' }), undefined) })
    assert.equal(host.querySelector('div')?.getAttribute('data-err'), 'remove: boom from server')
    assert.deepEqual(notices, [{ msg: 'remove: boom from server', tone: 'error' }])

    await actRender(() => api.clearError())
    assert.equal(host.querySelector('div')?.getAttribute('data-err'), '')
  })
})

test('usePluginAction DOM: exception inside onSuccess does not wedge mutex or report request failure', async () => {
  const notices: Array<{ msg: string; tone: string | undefined }> = []
  const hookErrors: string[] = []
  const callErrors: string[] = []
  let throwInHookSuccess = false
  let callCount = 0

  const pluginCtx = makeStubPluginCtx('builtin:act-demo', {
    callAction: async (actionId: string) => ({ ok: true, actionId, seq: (callCount += 1) }),
    notify: (msg: string, tone?: string) => { notices.push({ msg, tone }) },
  })

  let api!: ReturnType<typeof usePluginAction>
  function Harness() {
    api = usePluginAction({
      notifyError: true,
      onSuccess: () => { if (throwInHookSuccess) throw new Error('hook callback bug') },
      onError: (msg) => { hookErrors.push(msg) },
    })
    return e('div', {
      'data-pending': String(api.pending),
      'data-key': api.pendingKey ?? '',
      'data-err': api.error ?? '',
    })
  }

  await withMountedRoot(e(PluginClientContext.Provider, { value: pluginCtx }, e(Harness)), async ({ host }) => {
    let caughtCallErr: unknown
    await actRender(async () => {
      try {
        await api.run('save', { id: 1 }, {
          onSuccess: () => { throw new Error('per-call callback bug') },
          onError: (msg) => { callErrors.push(msg) },
        })
      } catch (err) {
        caughtCallErr = err
      }
    })
    assert.ok(caughtCallErr instanceof Error && caughtCallErr.message === 'per-call callback bug')
    assert.equal(host.querySelector('div')?.getAttribute('data-err'), '')
    assert.equal(host.querySelector('div')?.getAttribute('data-pending'), 'false')
    assert.equal(host.querySelector('div')?.getAttribute('data-key'), '')
    assert.deepEqual(notices, [])
    assert.deepEqual(callErrors, [])
    assert.deepEqual(hookErrors, [])

    throwInHookSuccess = true
    let caughtHookErr: unknown
    await actRender(async () => {
      try {
        await api.run('save', { id: 2 })
      } catch (err) {
        caughtHookErr = err
      }
    })
    assert.ok(caughtHookErr instanceof Error && caughtHookErr.message === 'hook callback bug')
    assert.equal(host.querySelector('div')?.getAttribute('data-err'), '')
    assert.equal(host.querySelector('div')?.getAttribute('data-pending'), 'false')
    assert.deepEqual(notices, [])
    assert.deepEqual(hookErrors, [])

    throwInHookSuccess = false
    let thirdResult: unknown
    await actRender(async () => { thirdResult = await api.run('save', { id: 3 }) })
    assert.deepEqual(thirdResult, { ok: true, actionId: 'save', seq: 3 })
    assert.equal(callCount, 3)
  })
})
