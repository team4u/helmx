import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { deferred } from '@helmx/test-kit'
import { Activity } from 'react'
import { afterEach, test } from 'vitest'
import { usePluginAction } from '../src/ui/use-plugin-action.js'
import { actRender, e, makeStubPluginCtx, resetHappyDom, withMountedRoot, withPluginCtx } from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())
const attrs = (host: HTMLElement) => {
  const el = host.querySelector('div')
  return { pending: el?.getAttribute('data-pending'), key: el?.getAttribute('data-key'), err: el?.getAttribute('data-err') }
}
const renderState = (api: ReturnType<typeof usePluginAction>) =>
  e('div', { 'data-pending': String(api.pending), 'data-key': api.pendingKey ?? '', 'data-err': api.error ?? '' })

test('usePluginAction DOM: mutex prevents double submit, exposes pendingKey/error, forwards options', async () => {
  const calls: Array<{ actionId: string; input: unknown; options: unknown }> = []
  const notices: Array<{ msg: string; tone: string | undefined }> = []
  let resolveFirst: ((val: unknown) => void) | undefined, shouldFail = false
  const ctx = makeStubPluginCtx('builtin:act-demo', {
    callAction: async (actionId: string, input: unknown, options?: unknown) => {
      calls.push({ actionId, input, options })
      if (shouldFail) throw new Error('boom from server')
      return await new Promise((resolve) => { resolveFirst = resolve })
    },
    notify: (msg: string, tone?: string) => { notices.push({ msg, tone }) },
  })
  let api!: ReturnType<typeof usePluginAction>
  const Harness = () => {
    api = usePluginAction({ notifyError: true, formatError: (err, id) => `${id}: ${err instanceof Error ? err.message : String(err)}` })
    return renderState(api)
  }
  await withMountedRoot(withPluginCtx(ctx, e(Harness)), async ({ host }) => {
    let p1: Promise<unknown> | undefined, p2: Promise<unknown> | undefined
    await actRender(() => {
      p1 = api.run('refresh', { force: true }, { key: 'row:1', pluginId: 'ext:other', conversationId: 42 })
      p2 = api.run('refresh', { force: true }, { key: 'row:2' })
    })
    assert.deepEqual(calls, [{ actionId: 'refresh', input: { force: true }, options: { pluginId: 'ext:other', conversationId: 42 } }])
    assert.equal(await p2, undefined)
    assert.deepEqual(attrs(host), { pending: 'true', key: 'row:1', err: '' })

    await actRender(async () => { resolveFirst?.({ ok: true }); await p1 })
    assert.deepEqual(attrs(host), { pending: 'false', key: '', err: '' })

    shouldFail = true
    await actRender(async () => { assert.equal(await api.run('remove', { id: 'x' }), undefined) })
    assert.equal(attrs(host).err, 'remove: boom from server')
    assert.deepEqual(notices, [{ msg: 'remove: boom from server', tone: 'error' }])
    await actRender(() => api.clearError())
    assert.equal(attrs(host).err, '')
  })
})

test.each(['success', 'failure'])('usePluginAction Activity: hidden %s releases pending without replaying callbacks', async (outcome) => {
  const request = deferred<string>()
  const effects: string[] = []
  let calls = 0
  const ctx = makeStubPluginCtx('builtin:act-demo', {
    callAction: () => ++calls === 1 ? request.promise : Promise.resolve('retry'),
    notify: () => effects.push('notify'),
  })
  let api!: ReturnType<typeof usePluginAction>
  const Harness = () => {
    api = usePluginAction({
      notifyError: true,
      onSuccess: () => effects.push('hook success'),
      onError: () => effects.push('hook error'),
    })
    return renderState(api)
  }
  const view = (mode: 'visible' | 'hidden') => withPluginCtx(ctx, e(Activity, { mode, children: e(Harness) }))
  await withMountedRoot(view('visible'), async ({ host, rerender }) => {
    let result!: Promise<unknown>
    await actRender(() => {
      result = api.run('open', undefined, {
        key: 'resume', onSuccess: () => effects.push('navigate'), onError: () => effects.push('call error'),
      })
    })
    assert.deepEqual(attrs(host), { pending: 'true', key: 'resume', err: '' })
    await rerender(view('hidden'))
    await actRender(async () => {
      if (outcome === 'success') request.resolve('target')
      else request.reject(new Error('failed'))
      assert.equal(await result, outcome === 'success' ? 'target' : undefined)
    })
    assert.deepEqual(effects, [])
    await rerender(view('visible'))
    assert.deepEqual(attrs(host), { pending: 'false', key: '', err: '' })
    assert.deepEqual(effects, [])
    await actRender(async () => { assert.equal(await api.run('open'), 'retry') })
    assert.deepEqual(effects, ['hook success'])
  })
})

test('usePluginAction Activity: restoring an in-flight action preserves its key and mutex until settlement', async () => {
  const request = deferred<string>()
  const calls: string[] = [], opened: string[] = []
  const ctx = makeStubPluginCtx('builtin:act-demo', {
    callAction: (id: string) => { calls.push(id); return request.promise },
  })
  let api!: ReturnType<typeof usePluginAction>
  const Harness = () => {
    api = usePluginAction()
    return renderState(api)
  }
  const view = (mode: 'visible' | 'hidden') => withPluginCtx(ctx, e(Activity, { mode, children: e(Harness) }))
  await withMountedRoot(view('visible'), async ({ host, rerender }) => {
    let result!: Promise<unknown>, duplicate!: Promise<unknown>
    await actRender(() => {
      result = api.run<string>('open', undefined, { key: 'resume', onSuccess: target => opened.push(target) })
    })
    await rerender(view('hidden'))
    await rerender(view('visible'))
    assert.deepEqual(attrs(host), { pending: 'true', key: 'resume', err: '' })
    await actRender(() => { duplicate = api.run('new') })
    assert.deepEqual(calls, ['open'])
    assert.equal(await duplicate, undefined)
    await actRender(async () => { request.resolve('target'); assert.equal(await result, 'target') })
    assert.deepEqual(opened, ['target'])
    assert.deepEqual(attrs(host), { pending: 'false', key: '', err: '' })
  })
})

test('usePluginAction DOM: exception inside onSuccess does not wedge mutex or report request failure', async () => {
  const notices: Array<{ msg: string; tone: string | undefined }> = [], hookErrors: string[] = [], callErrors: string[] = []
  let throwInHookSuccess = false, callCount = 0
  const ctx = makeStubPluginCtx('builtin:act-demo', {
    callAction: async (actionId: string) => ({ ok: true, actionId, seq: (callCount += 1) }),
    notify: (msg: string, tone?: string) => { notices.push({ msg, tone }) },
  })
  let api!: ReturnType<typeof usePluginAction>
  const Harness = () => {
    api = usePluginAction({
      notifyError: true, onError: (msg) => { hookErrors.push(msg) },
      onSuccess: () => { if (throwInHookSuccess) throw new Error('hook callback bug') },
    })
    return renderState(api)
  }
  await withMountedRoot(withPluginCtx(ctx, e(Harness)), async ({ host }) => {
    const runExpectThrow = async (fn: () => Promise<unknown>, expectedMsg: string) => {
      let caught: unknown
      await actRender(async () => { try { await fn() } catch (err) { caught = err } })
      assert.ok(caught instanceof Error && caught.message === expectedMsg)
      assert.deepEqual(attrs(host), { pending: 'false', key: '', err: '' })
      assert.deepEqual([notices, callErrors, hookErrors], [[], [], []])
    }
    await runExpectThrow(
      () => api.run('save', { id: 1 }, { onSuccess: () => { throw new Error('per-call callback bug') }, onError: (m) => { callErrors.push(m) } }),
      'per-call callback bug',
    )
    throwInHookSuccess = true
    await runExpectThrow(() => api.run('save', { id: 2 }), 'hook callback bug')

    throwInHookSuccess = false
    let thirdResult: unknown
    await actRender(async () => { thirdResult = await api.run('save', { id: 3 }) })
    assert.deepEqual([thirdResult, callCount], [{ ok: true, actionId: 'save', seq: 3 }, 3])
  })
})
