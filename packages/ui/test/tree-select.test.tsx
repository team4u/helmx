import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { useState } from 'react'
import { afterEach, test } from 'vitest'
import { TreeSelect, type TreeSelectNode, UiLocaleProvider } from '../src/index.js'
import { actClick, actKey, actRender, mustQuery, resetHappyDom, withMountedRoot } from './helpers/dom-harness.js'

afterEach(() => resetHappyDom())

type Device = { serial: string }
type Node = TreeSelectNode<Device>
const serial = (device: Device) => device.serial
const device = (label: string, disabledReason?: string): Node => ({ label, value: { serial: label }, disabledReason })
const rack = (label: string, children: Node[], defaultExpanded = false): Node => ({ id: label, label, children, defaultExpanded })
const retired = device('Modem', 'Retired')
const lab = rack('Lab', [retired, device('Monitor'), rack('Audio', [device('Speaker'), device('Mixer')])])
const inventory = [lab, device('Tablet')]

function Inventory({ nodes = inventory, initial = [], filterKey, multiple = true }: {
  nodes?: Node[]; initial?: string[]; filterKey?: string; multiple?: boolean
}) {
  const [devices, setDevices] = useState(() => initial.map(serial => ({ serial })))
  return <>
    <TreeSelect aria-label="Devices" nodes={nodes} value={devices} onChange={setDevices} getId={serial} multiple={multiple} filterKey={filterKey} />
    <output>{devices.map(serial).join(',')}</output>
  </>
}

function controls(host: HTMLElement) {
  const item = (label: string) => mustQuery<HTMLElement>(host, `[role="treeitem"][aria-label="${label}"]`)
  const button = (label: string) => mustQuery<HTMLButtonElement>(host, `button[aria-label="${label}"]`)
  const checked = (label: string) => button(label).getAttribute('aria-checked')
  const names = () => [...host.querySelectorAll('[role="treeitem"]')].map(el => el.getAttribute('aria-label'))
  const selection = () => mustQuery(host, 'output').textContent
  const stops = () => [...host.querySelectorAll<HTMLElement>('button,[tabindex]')].filter(el => el.tabIndex === 0)
  const focused = (label: string) => {
    assert.ok(document.activeElement === item(label), `expected focus on ${label}`)
    assert.ok(stops().length === 1 && stops()[0] === item(label))
  }
  return { item, button, checked, names, selection, stops, focused }
}

test('a collapsed group selects enabled descendants in order, with mixed state and disabled selections preserved', async () => {
  await withMountedRoot(<Inventory initial={['Tablet', 'Modem', 'Speaker']} />, async ({ host }) => {
    const { button, item, checked, names, selection } = controls(host)
    assert.deepEqual(names(), ['Lab', 'Tablet'])
    assert.equal(checked('Select Lab'), 'mixed')
    assert.equal(item('Lab').getAttribute('aria-checked'), 'mixed')
    assert.match(document.getElementById(item('Lab').getAttribute('aria-describedby')!)!.textContent!, /^1\/3 .*Space/)
    await actClick(button('Select Lab'))
    assert.equal(selection(), 'Tablet,Modem,Speaker,Monitor,Mixer')
    assert.equal(checked('Select Lab'), 'true')
    assert.equal(item('Lab').getAttribute('aria-expanded'), 'false')
    await actClick(button('Lab'))
    assert.equal(checked('Select Audio'), 'true')
    assert.ok(button('Modem').disabled)
    assert.equal(checked('Modem'), 'true')
    assert.equal(document.getElementById(button('Modem').getAttribute('aria-describedby')!)?.textContent, 'Retired')
    await actClick(button('Modem'))
    await actClick(button('Select Audio'))
    assert.equal(selection(), 'Tablet,Modem,Monitor')
    assert.equal(checked('Select Lab'), 'mixed')
    await actClick(button('Monitor'))
    assert.equal(checked('Select Lab'), 'false')
    await actClick(button('Select Lab'))
    await actClick(button('Select Lab'))
    assert.equal(selection(), 'Tablet,Modem')
  })
})

test('search selects only matches, restores browse overrides and starts each new query fully expanded', async () => {
  const browse = <Inventory initial={['External', 'Monitor']} />
  const matches = [rack('Lab', [rack('Audio', [device('Mixer')])])]
  const search = (filterKey: string) => <Inventory filterKey={filterKey} nodes={matches} />
  await withMountedRoot(browse, async ({ host, rerender }) => {
    const { button, checked, names, selection, stops } = controls(host)
    await actClick(button('Lab'))
    await rerender(search('mix'))
    assert.deepEqual(names(), ['Lab', 'Audio', 'Mixer'])
    assert.equal(checked('Select Lab'), 'false')
    assert.equal(button('Select Lab').title, 'Select matching items in this group')
    await actClick(button('Select Lab'))
    assert.equal(selection(), 'External,Monitor,Mixer')
    await actClick(button('Audio'))
    await actClick(button('Select Lab'))
    assert.equal(selection(), 'External,Monitor')
    assert.deepEqual(names(), ['Lab', 'Audio'])
    await rerender(search('mixer'))
    assert.deepEqual(names(), ['Lab', 'Audio', 'Mixer'])
    await actClick(button('Mixer'))
    await actClick(button('Lab'))
    await rerender(browse)
    assert.deepEqual(names(), ['Lab', 'Modem', 'Monitor', 'Audio', 'Tablet'])
    assert.equal(checked('Select Audio'), 'mixed')
    assert.equal(checked('Monitor'), 'true')
    await rerender(search('mixer'))
    assert.deepEqual(names(), ['Lab', 'Audio', 'Mixer'])
    await rerender(<Inventory nodes={[]} filterKey="missing" />)
    assert.equal(stops().length, 0)
    await rerender(browse)
    assert.equal(stops().length, 1)
    assert.equal(selection(), 'External,Monitor,Mixer')
  })
})

test('one Tab stop follows visible rows and parent links, Space selects, Enter expands, modifiers and IME pass through', async () => {
  await withMountedRoot(<Inventory />, async ({ host }) => {
    const { item, focused, selection, checked } = controls(host)
    const key = (key: string) => actKey(document.activeElement, key)
    assert.equal(mustQuery(host, '[role="tree"][aria-label="Devices"]').getAttribute('aria-multiselectable'), 'true')
    await actRender(() => item('Lab').focus())
    focused('Lab')
    for (const options of [{ altKey: true }, { metaKey: true }, { shiftKey: true }, { ctrlKey: true }, { isComposing: true }]) {
      assert.ok(!(await actKey(item('Lab'), 'ArrowDown', options)).defaultPrevented)
    }
    assert.ok(!(await actKey(item('Lab'), ' ', { isComposing: true })).defaultPrevented)
    assert.ok(!(await key('Tab')).defaultPrevented)
    focused('Lab')
    await key('ArrowRight')
    focused('Lab')
    await key('ArrowRight')
    focused('Monitor')
    assert.equal(item('Monitor').getAttribute('aria-level'), '2')
    assert.equal(item('Monitor').getAttribute('aria-posinset'), '2')
    assert.equal(item('Monitor').getAttribute('aria-setsize'), '3')
    assert.equal(selection(), '')
    await key(' ')
    assert.equal(checked('Select Lab'), 'mixed')
    await key('ArrowDown')
    focused('Audio')
    await key(' ')
    assert.equal(selection(), 'Monitor,Speaker,Mixer')
    assert.equal(checked('Select Lab'), 'true')
    await key('Enter')
    await key('ArrowRight')
    focused('Speaker')
    await key('Enter')
    assert.equal(selection(), 'Monitor,Mixer')
    await key('ArrowLeft')
    focused('Audio')
    await key('ArrowLeft')
    assert.equal(item('Audio').getAttribute('aria-expanded'), 'false')
    await key('ArrowLeft')
    focused('Lab')
    await key('End')
    focused('Tablet')
    await key('ArrowUp')
    focused('Audio')
    await key('Home')
    focused('Lab')
  })
})

test('single selection starts on the checked leaf, replaces by id and can clear without selecting a branch', async () => {
  const nodes = [rack('Lab', [device('Keyboard'), device('Mouse')], true)]
  await withMountedRoot(<Inventory nodes={nodes} multiple={false} initial={['Mouse']} />, async ({ host }) => {
    const { item, button, stops, selection, checked, focused } = controls(host)
    assert.ok(stops()[0] === item('Mouse'))
    assert.equal(item('Mouse').getAttribute('aria-selected'), 'true')
    assert.ok(!item('Lab').querySelector('[role="checkbox"]'))
    await actRender(() => item('Mouse').focus())
    await actKey(item('Mouse'), 'ArrowLeft')
    focused('Lab')
    await actKey(item('Lab'), ' ')
    assert.equal(item('Lab').getAttribute('aria-expanded'), 'false')
    assert.equal(selection(), 'Mouse')
    await actKey(item('Lab'), 'Enter')
    await actClick(button('Keyboard'))
    assert.equal(checked('Mouse'), 'false')
    assert.equal(selection(), 'Keyboard')
    await actKey(item('Keyboard'), 'Enter')
    assert.equal(selection(), '')
  })
})

test('empty and unavailable groups do not emit changes but disabled reasons remain discoverable', async () => {
  const nodes = [rack('Empty', []), rack('Storage', [retired]), device('Printer')]
  await withMountedRoot(<UiLocaleProvider locale="zh-CN"><TreeSelect aria-label="设备" nodes={nodes} value={[]} multiple
    getId={serial} onChange={() => assert.fail('unexpected selection')} /></UiLocaleProvider>, async ({ host }) => {
    const { button, item, focused } = controls(host)
    assert.ok(button('Empty').disabled && button('选择「Empty」').disabled)
    assert.ok(!button('Storage').disabled && button('选择「Storage」').disabled)
    await actClick(button('选择「Storage」'))
    await actRender(() => item('Storage').focus())
    await actKey(item('Storage'), ' ')
    await actKey(item('Storage'), 'ArrowRight')
    assert.equal(item('Modem').getAttribute('aria-disabled'), 'true')
    await actKey(item('Storage'), 'ArrowRight')
    focused('Storage')
    await actKey(item('Storage'), 'ArrowDown')
    focused('Printer')
  })
})

test('live availability changes move a disabled Tab stop while keeping focus outside the tree untouched', async () => {
  const view = (offline: boolean) => <><input aria-label="Search" /><Inventory nodes={[
    device('Camera', offline ? 'Offline' : undefined), device('Sensor'),
  ]} /></>
  await withMountedRoot(view(false), async ({ host, rerender }) => {
    const { item, focused, stops } = controls(host)
    const search = mustQuery<HTMLInputElement>(host, 'input')
    await actRender(() => item('Camera').focus())
    await rerender(view(true))
    focused('Sensor')
    await actRender(() => search.focus())
    await rerender(view(false))
    assert.ok(document.activeElement === search)
    assert.ok(stops().length === 1 && stops()[0] === item('Sensor'))
  })
})

test('deep, wide inventories batch collapsed devices without mounting descendants or rescanning ids at every level', async () => {
  const devices = Array.from({ length: 5000 }, (_, i) => device(`Sensor ${i}`))
  let root = rack('Sensors', devices)
  for (let depth = 10000; depth > 0; depth--) root = rack(`Level ${depth}`, [root])
  let lookups = 0
  const batches: Device[][] = []
  await withMountedRoot(<TreeSelect aria-label="Sensors" nodes={[root]} value={[]} multiple
    getId={device => { lookups++; return device.serial }} onChange={batch => batches.push(batch)} />, async ({ host }) => {
    const { names, button } = controls(host)
    assert.deepEqual(names(), ['Level 1'])
    await actClick(button('Select Level 1'))
    assert.equal(batches.length, 1)
    assert.equal(batches[0]!.length, devices.length)
    assert.equal(batches[0]!.at(-1)?.serial, 'Sensor 4999')
    await actClick(button('Level 1'))
    assert.deepEqual(names(), ['Level 1', 'Level 2'])
    assert.ok(lookups <= devices.length * 2)
  })
})
