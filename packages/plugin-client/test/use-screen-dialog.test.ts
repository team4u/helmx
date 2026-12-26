import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { PLUGIN_CLIENT_SHARED_EXPORTS } from '@helmx/protocol'
import { ModalDialog } from '@helmx/ui'
import { ScreenParamsContext, useScreenDialog } from '../src/index.js'
import { actClick, actRender, e, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

test('useScreenDialog: manifest locked, syncs push/replace/close, hasItem guard, explicit & local', async () => {
  assert.ok((PLUGIN_CLIENT_SHARED_EXPORTS as readonly string[]).includes('useScreenDialog'))
  type Call = { patch: Record<string, string | undefined>; options?: { push?: boolean } }
  const calls: Call[] = [], items = new Set(['a', 'b'])
  let currentParams: Record<string, string> = {}, latest!: ReturnType<typeof useScreenDialog>

  function HostedProbe() {
    latest = useScreenDialog({ createParam: 'create', hasItem: (id) => items.has(id) })
    return e(ModalDialog, { ...latest.dialogProps, inline: true, title: latest.creating ? 'Create' : (latest.itemId ?? 'Closed'), children: e('div', null, 'drawer body') })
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
    assert.ok(host.querySelector('.helmx-modal') === null)
    latest.openItem('')
    assert.equal(calls.length, 0)

    const transition = async (patch: Call['patch'], mode: typeof latest.mode, itemId?: string, push = false) => {
      assert.deepEqual(calls.at(-1), { patch, options: push ? { push: true } : undefined })
      await rerender(hostedTree())
      assert.deepEqual([latest.open, latest.creating, latest.mode, latest.itemId], [mode !== 'closed', mode === 'create', mode, itemId])
      assert.equal(host.querySelector('.helmx-modal') !== null, latest.open)
    }
    latest.openItem('a', { extra: '1' })
    await transition({ extra: '1', create: undefined, edit: 'a' }, 'edit', 'a', true)
    latest.openItem('b')
    await transition({ create: undefined, edit: 'b' }, 'edit', 'b')
    latest.openCreate({ tab: 'tiers' })
    await transition({ tab: 'tiers', edit: undefined, create: '1' }, 'create')
    await actClick(host.querySelector('button[aria-label="Close"]'))
    await transition({ edit: undefined, create: undefined }, 'closed')
    latest.openCreate()
    await transition({ edit: undefined, create: '1' }, 'create', undefined, true)

    currentParams = { edit: 'deleted-id' }
    await rerender(hostedTree())
    assert.deepEqual([latest.itemId, latest.open, latest.mode], ['deleted-id', false, 'closed'])
    latest.openItem('a')
    assert.deepEqual(calls.at(-1), { patch: { create: undefined, edit: 'a' }, options: { push: true } })

    const scopeCalls: Call[] = []
    let scopeResult!: ReturnType<typeof useScreenDialog>
    await rerender(e(() => {
      scopeResult = useScreenDialog({ param: 'wf', scope: { params: {}, setParams: (patch, options) => scopeCalls.push({ patch, options }) } })
      return e('div')
    }))
    scopeResult.openItem('release')
    assert.deepEqual(scopeCalls[0], { patch: { wf: 'release' }, options: { push: true } })

    let localResult!: ReturnType<typeof useScreenDialog>
    await rerender(e(() => { localResult = useScreenDialog({ createParam: 'create' }); return e('div') }))
    assert.equal(localResult.open, false)
    await actRender(() => localResult.openItem('local-1'))
    assert.deepEqual([localResult.open, localResult.itemId], [true, 'local-1'])
    await actRender(() => localResult.openCreate())
    assert.deepEqual([localResult.creating, localResult.itemId], [true, undefined])
    await actRender(() => localResult.close())
    assert.equal(localResult.open, false)
  })
})
