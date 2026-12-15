import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { PLUGIN_CLIENT_SHARED_EXPORTS } from '@helmx/protocol'
import { DetailDrawer } from '@helmx/ui'
import { ScreenParamsContext, useScreenDrawer } from '../src/index.js'
import { actClick, actRender, e, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

test('useScreenDrawer: manifest locked, syncs push/replace/close, hasItem guard, explicit & local', async () => {
  assert.ok((PLUGIN_CLIENT_SHARED_EXPORTS as readonly string[]).includes('useScreenDrawer'))
  type Call = { patch: Record<string, string | undefined>; options?: { push?: boolean } }
  const calls: Call[] = [], items = new Set(['a', 'b'])
  let currentParams: Record<string, string> = {}, latest!: ReturnType<typeof useScreenDrawer>

  function HostedProbe() {
    latest = useScreenDrawer({ createParam: 'create', hasItem: (id) => items.has(id) })
    return e(DetailDrawer, { ...latest.drawerProps, inline: true, title: latest.creating ? 'Create' : (latest.itemId ?? 'Closed'), children: e('div', null, 'drawer body') })
  }
  const hostedTree = () => e(ScreenParamsContext.Provider, {
    value: {
      isSplit: false, params: currentParams,
      setParams: (patch, options) => {
        calls.push({ patch, options })
        const next = { ...currentParams }
        for (const [k, v] of Object.entries(patch)) { if (v === undefined) delete next[k]; else next[k] = v }
        currentParams = next
      },
    },
  }, e(HostedProbe))

  await withMountedRoot(hostedTree(), async ({ host, rerender }) => {
    assert.deepEqual([latest.open, latest.mode], [false, 'closed'])
    assert.ok(host.querySelector('.primary-drawer-content') === null)
    latest.openItem('')
    assert.equal(calls.length, 0)

    latest.openItem('a', { extra: '1' })
    assert.deepEqual(calls.at(-1), { patch: { extra: '1', create: undefined, edit: 'a' }, options: { push: true } })
    await rerender(hostedTree())
    assert.deepEqual([latest.open, latest.mode, latest.itemId], [true, 'edit', 'a'])
    assert.ok(host.querySelector('.primary-drawer-content') !== null)

    latest.openItem('b')
    assert.deepEqual(calls.at(-1), { patch: { create: undefined, edit: 'b' }, options: undefined })
    await rerender(hostedTree())
    assert.equal(latest.itemId, 'b')

    latest.openCreate({ tab: 'tiers' })
    assert.deepEqual(calls.at(-1), { patch: { tab: 'tiers', edit: undefined, create: '1' }, options: undefined })
    await rerender(hostedTree())
    assert.deepEqual([latest.open, latest.creating, latest.mode, latest.itemId], [true, true, 'create', undefined])

    await actClick(host.querySelector('button[aria-label="Close"]'))
    assert.deepEqual(calls.at(-1), { patch: { edit: undefined, create: undefined }, options: undefined })
    await rerender(hostedTree())
    assert.equal(latest.open, false)

    latest.openCreate()
    assert.deepEqual(calls.at(-1), { patch: { edit: undefined, create: '1' }, options: { push: true } })
    await rerender(hostedTree())
    assert.equal(latest.open, true)

    currentParams = { edit: 'deleted-id' }
    await rerender(hostedTree())
    assert.deepEqual([latest.itemId, latest.open, latest.mode], ['deleted-id', false, 'closed'])
    latest.openItem('a')
    assert.deepEqual(calls.at(-1), { patch: { create: undefined, edit: 'a' }, options: { push: true } })

    const scopeCalls: Call[] = []
    let scopeResult!: ReturnType<typeof useScreenDrawer>
    await rerender(e(() => {
      scopeResult = useScreenDrawer({ param: 'wf', scope: { params: {}, setParams: (patch, options) => scopeCalls.push({ patch, options }) } })
      return e('div')
    }))
    scopeResult.openItem('release')
    assert.deepEqual(scopeCalls[0], { patch: { wf: 'release' }, options: { push: true } })

    let localResult!: ReturnType<typeof useScreenDrawer>
    await rerender(e(() => { localResult = useScreenDrawer({ createParam: 'create' }); return e('div') }))
    assert.equal(localResult.open, false)
    await actRender(() => localResult.openItem('local-1'))
    assert.deepEqual([localResult.open, localResult.itemId], [true, 'local-1'])
    await actRender(() => localResult.openCreate())
    assert.deepEqual([localResult.creating, localResult.itemId], [true, undefined])
    await actRender(() => localResult.close())
    assert.equal(localResult.open, false)
  })
})
