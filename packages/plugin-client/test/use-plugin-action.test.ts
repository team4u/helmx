import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { deferred } from '@helmx/test-kit'
import { Activity } from 'react'
import { afterEach, test } from 'vitest'
import { usePluginQuery } from '../src/ui/use-plugin-query.js'
import { usePluginAction, type UsePluginActionOptions } from '../src/ui/use-plugin-action.js'
import { actRender, e, makeStubPluginCtx, resetHappyDom, withMountedRoot, withPluginCtx } from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())
type Action = ReturnType<typeof usePluginAction>
function actionView(ctx: ReturnType<typeof makeStubPluginCtx>, options: UsePluginActionOptions) {
  let api!: Action
  function Harness() {
    api = usePluginAction({ notifyError: true, ...options })
    return e('div', { 'data-pending': String(api.pending), 'data-key': api.pendingKey ?? '', 'data-err': api.error ?? '' })
  }
  const view = (mode?: 'visible' | 'hidden') => withPluginCtx(ctx, mode ? e(Activity, { mode, children: e(Harness) }) : e(Harness))
  return { view, api: () => api }
}

function checkAction(host: HTMLElement, key = '', error = '') {
  const state = host.querySelector('div')!.dataset
  assert.deepEqual([state.pending, state.key, state.err], [String(key !== ''), key, error])
}

test('usePluginAction DOM: mutex prevents double submit, exposes pendingKey/error, forwards options', async () => {
  const calls: Array<{ actionId: string; input: unknown; options: unknown }> = []
  const notices: Array<{ msg: string; tone: string | undefined }> = []
  const first = deferred<unknown>()
  const ctx = makeStubPluginCtx('builtin:act-demo', {
    callAction: async (actionId: string, input: unknown, options?: unknown) => {
      calls.push({ actionId, input, options })
      if (actionId === 'remove') throw new Error('boom from server')
      return first.promise
    },
    notify: (msg: string, tone?: string) => { notices.push({ msg, tone }) },
  })
  const { view, api } = actionView(ctx, { formatError: (err, id) => `${id}: ${err instanceof Error ? err.message : String(err)}` })
  await withMountedRoot(view(), async ({ host }) => {
    let p1: Promise<unknown> | undefined, p2: Promise<unknown> | undefined
    await actRender(() => {
      p1 = api().run('refresh', { force: true }, { key: 'row:1', pluginId: 'ext:other', conversationId: 42 })
      p2 = api().run('refresh', { force: true }, { key: 'row:2' })
    })
    assert.deepEqual(calls, [{ actionId: 'refresh', input: { force: true }, options: { pluginId: 'ext:other', conversationId: 42 } }])
    assert.equal(await p2, undefined)
    checkAction(host, 'row:1')

    await actRender(async () => { first.resolve({ ok: true }); await p1 })
    checkAction(host)

    await actRender(async () => { assert.equal(await api().run('remove', { id: 'x' }), undefined) })
    checkAction(host, '', 'remove: boom from server')
    assert.deepEqual(notices, [{ msg: 'remove: boom from server', tone: 'error' }])
    await actRender(() => api().clearError())
    checkAction(host)
  })
})

test.each(['success', 'failure', 'in flight'])('usePluginAction Activity: restore %s without replay or duplicate calls', async outcome => {
  const request = deferred<string>()
  const effects: string[] = [], calls: string[] = []
  const ctx = makeStubPluginCtx('builtin:act-demo', {
    callAction: (id: string) => calls.push(id) === 1 ? request.promise : Promise.resolve('retry'),
    notify: () => effects.push('notify'),
  })
  const { view, api } = actionView(ctx, {
    onSuccess: () => effects.push('hook success'),
    onError: () => effects.push('hook error'),
  })
  await withMountedRoot(view('visible'), async ({ host, rerender }) => {
    let result!: Promise<unknown>
    await actRender(() => {
      result = api().run<string>('open', undefined, {
        key: 'resume', onSuccess: target => effects.push(target), onError: () => effects.push('call error'),
      })
    })
    checkAction(host, 'resume')
    await rerender(view('hidden'))
    const restored = outcome === 'in flight'
    if (restored) {
      await rerender(view('visible'))
      checkAction(host, 'resume')
      await actRender(async () => { assert.equal(await api().run('new'), undefined) })
      assert.deepEqual(calls, ['open'])
    }
    await actRender(async () => {
      if (outcome === 'failure') request.reject(new Error('failed'))
      else request.resolve('target')
      assert.equal(await result, outcome === 'failure' ? undefined : 'target')
    })
    assert.deepEqual(effects, restored ? ['target', 'hook success'] : [])
    if (!restored) await rerender(view('visible'))
    checkAction(host)
    assert.deepEqual(effects, restored ? ['target', 'hook success'] : [])
    await actRender(async () => { assert.equal(await api().run('open'), 'retry') })
    assert.deepEqual(effects, restored ? ['target', 'hook success', 'hook success'] : ['hook success'])
  })
})

test.each([true, false])('usePluginQuery Activity, revision, retry and identity with retainData=%s', async retainData => {
  const reads: ReturnType<typeof deferred<string>>[] = []
  const ctx = makeStubPluginCtx('builtin:act-demo', {
    callAction: () => {
      const read = deferred<string>()
      reads.push(read)
      return read.promise
    },
  })
  let query!: ReturnType<typeof usePluginQuery<string>>
  function Results({ page, revision, enabled }: { page: number; revision: number; enabled: boolean }) {
    query = usePluginQuery<string>('list', { page }, { revision, enabled, retainData })
    return e('output', null, query.data)
  }
  const view = (revision = 0, page = 1, enabled = true, mode: 'hidden' | 'visible' = 'visible') =>
    withPluginCtx(ctx, e(Activity, { mode, children: e(Results, { page, revision, enabled }) }))
  await withMountedRoot(view(), async ({ host, rerender }) => {
    const expect = (count: number, data?: string, ready = false, error?: string) => {
      assert.deepEqual([reads.length, host.textContent, query.data, query.ready, query.error], [count, data ?? '', data, ready, error])
    }
    expect(1)
    await rerender(view(0, 1, true, 'hidden'))
    await actRender(() => reads[0]!.resolve('first'))
    await rerender(view())
    const n = retainData ? 1 : 2
    if (!retainData) {
      expect(n)
      await actRender(() => reads[1]!.resolve('first'))
    }
    expect(n, 'first', true)
    await rerender(view(1))
    expect(n + 1, 'first')
    await actRender(() => reads[n]!.reject(new Error('offline')))
    expect(n + 1, retainData ? 'first' : undefined, false, 'offline')
    await actRender(query.retry)
    expect(n + 2, retainData ? 'first' : undefined)
    await actRender(() => reads[n + 1]!.resolve('updated'))
    expect(n + 2, 'updated', true)
    await rerender(view(1, 1, false))
    expect(n + 2, retainData ? 'updated' : undefined)
    await rerender(view(1))
    expect(retainData ? n + 2 : n + 3, retainData ? 'updated' : undefined, retainData)
    await rerender(view(2))
    const late = reads.at(-1)!
    await rerender(view(2, 2))
    const total = retainData ? n + 4 : n + 5
    expect(total)
    await actRender(() => reads.at(-1)!.resolve('second'))
    await actRender(() => late.resolve('stale'))
    expect(total, 'second', true)
  })
})

test.each([true, false])('usePluginQuery ignores same-input responses from a previous host or conversation, retainData=%s', async retainData => {
  const previous = deferred<string>(), next = deferred<string>(), moved = deferred<string>()
  const reads = [next, moved]
  const currentHost = () => reads.shift()!.promise
  const view = (conversationId: number, callAction: () => Promise<string>) =>
    withPluginCtx(makeStubPluginCtx('test:resource', { conversationId, callAction }), e(Results))
  function Results() {
    const { data, ready } = usePluginQuery<string>('list', {}, { retainData })
    return e('output', null, `${ready}/${data ?? ''}`)
  }
  await withMountedRoot(view(1, () => previous.promise), async ({ host, rerender }) => {
    await rerender(view(1, currentHost))
    await actRender(() => previous.resolve('old host'))
    assert.equal(host.textContent, 'false/')
    await actRender(() => next.resolve('current'))
    assert.equal(host.textContent, 'true/current')
    await rerender(view(2, currentHost))
    assert.equal(host.textContent, 'false/')
    await actRender(() => moved.resolve('other conversation'))
    assert.equal(host.textContent, 'true/other conversation')
  })
})

test('usePluginAction DOM: exception inside onSuccess does not wedge mutex or report request failure', async () => {
  const notices: Array<{ msg: string; tone: string | undefined }> = [], hookErrors: string[] = [], callErrors: string[] = []
  let throwInHookSuccess = false, callCount = 0
  const ctx = makeStubPluginCtx('builtin:act-demo', {
    callAction: async (actionId: string) => ({ ok: true, actionId, seq: (callCount += 1) }),
    notify: (msg: string, tone?: string) => { notices.push({ msg, tone }) },
  })
  const { view, api } = actionView(ctx, {
    onError: message => hookErrors.push(message),
    onSuccess: () => { if (throwInHookSuccess) throw new Error('hook callback bug') },
  })
  await withMountedRoot(view(), async ({ host }) => {
    const runExpectThrow = async (fn: () => Promise<unknown>, expectedMsg: string) => {
      let caught: unknown
      await actRender(async () => { try { await fn() } catch (err) { caught = err } })
      assert.ok(caught instanceof Error && caught.message === expectedMsg)
      checkAction(host)
      assert.deepEqual([notices, callErrors, hookErrors], [[], [], []])
    }
    await runExpectThrow(
      () => api().run('save', { id: 1 }, { onSuccess: () => { throw new Error('per-call callback bug') }, onError: (m) => { callErrors.push(m) } }),
      'per-call callback bug',
    )
    throwInHookSuccess = true
    await runExpectThrow(() => api().run('save', { id: 2 }), 'hook callback bug')

    throwInHookSuccess = false
    let thirdResult: unknown
    await actRender(async () => { thirdResult = await api().run('save', { id: 3 }) })
    assert.deepEqual([thirdResult, callCount], [{ ok: true, actionId: 'save', seq: 3 }, 3])
  })
})
