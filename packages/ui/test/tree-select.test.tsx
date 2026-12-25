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
const group = (label: string, children: Node[], disabledReason?: string): Node => ({
  id: `rack:${label}`, label, children, value: { serial: label }, disabledReason,
})
const retired = device('Modem', 'Retired')
const lab = rack('Lab', [retired, device('Monitor'), rack('Audio', [device('Speaker'), device('Mixer')])])
const inventory = [lab, device('Tablet')]

function Inventory({ nodes = inventory, initial = [], filterKey, multiple = true, selectionMode }: {
  nodes?: Node[]; initial?: string[]; filterKey?: string; multiple?: boolean; selectionMode?: 'leaves' | 'nodes'
}) {
  const [devices, setDevices] = useState(() => initial.map(serial => ({ serial })))
  return <>
    <TreeSelect aria-label="Devices" nodes={nodes} value={devices} onChange={setDevices} getId={serial}
      multiple={multiple} selectionMode={selectionMode} filterKey={filterKey} />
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

test('nodes mode replaces selected descendants by value, keeps unrelated selections and locks only covered items', async () => {
  const audio = group('Audio', [device('Speaker'), device('Mixer')])
  const nodes = [group('Lab', [retired, device('Monitor'), audio]), device('Tablet')]
  await withMountedRoot(<Inventory nodes={nodes} selectionMode="nodes" initial={['External', 'Tablet', 'Modem', 'Mixer']} />, async ({ host }) => {
    const { item, button, checked, selection, focused } = controls(host)
    assert.equal(item('Lab').getAttribute('aria-checked'), 'mixed')
    await actClick(button('Lab'))
    assert.equal(checked('Select Audio'), 'mixed')
    await actClick(button('Select Audio'))
    assert.equal(selection(), 'External,Tablet,Modem,Audio')
    assert.equal(checked('Select Lab'), 'mixed')
    await actClick(button('Select Lab'))
    assert.equal(selection(), 'External,Tablet,Lab')
    assert.equal(checked('Select Lab'), 'true')
    assert.equal(checked('Monitor'), 'true')
    assert.ok(button('Monitor').disabled && button('Select Audio').disabled)
    assert.equal(item('Monitor').getAttribute('aria-disabled'), 'true')
    assert.equal(item('Audio').getAttribute('aria-checked'), 'true')
    assert.match(document.getElementById(button('Select Audio').getAttribute('aria-describedby')!)!.textContent!, /Included/)
    await actClick(button('Monitor'))
    await actRender(() => item('Lab').focus())
    await actKey(item('Lab'), 'ArrowRight')
    focused('Audio')
    await actKey(item('Audio'), ' ')
    await actKey(item('Audio'), 'Enter')
    assert.equal(item('Audio').getAttribute('aria-expanded'), 'true')
    assert.ok(button('Mixer').disabled && checked('Mixer') === 'true')
    await actKey(item('Audio'), 'ArrowDown')
    focused('Tablet')
    assert.equal(selection(), 'External,Tablet,Lab')
    await actClick(button('Select Lab'))
    assert.equal(selection(), 'External,Tablet')
    assert.equal(checked('Select Audio'), 'false')
    assert.ok(!button('Mixer').disabled && button('Modem').disabled)
    await actClick(button('Mixer'))
    assert.equal(selection(), 'External,Tablet,Mixer')
  })
})

test('selecting every child stays mixed until the branch itself is chosen, including after new children arrive', async () => {
  const view = (...names: string[]) => <Inventory selectionMode="nodes" nodes={[group('Lab', names.map(name => device(name)))]} />
  await withMountedRoot(view('A', 'B'), async ({ host, rerender }) => {
    const { button, item, selection, checked } = controls(host)
    await actClick(button('Lab'))
    await actClick(button('A'))
    assert.equal(checked('Select Lab'), 'mixed')
    await actClick(button('B'))
    assert.equal(selection(), 'A,B')
    assert.equal(item('Lab').getAttribute('aria-checked'), 'mixed')
    await rerender(view('A', 'B', 'C'))
    assert.ok(!button('C').disabled && checked('C') === 'false')
    await actKey(item('Lab'), ' ')
    assert.equal(selection(), 'Lab')
    await rerender(view('A', 'B', 'C', 'D'))
    assert.ok(button('D').disabled && checked('D') === 'true')
    assert.equal(selection(), 'Lab')
  })
})

test('single node selection supports disclosure, replacement and clearing even on a branch without children', async () => {
  const nodes = [group('Lab', [device('Monitor')]), group('Empty', [])]
  await withMountedRoot(<Inventory nodes={nodes} selectionMode="nodes" multiple={false} initial={['Empty']} />, async ({ host }) => {
    const { item, button, checked, selection, stops } = controls(host)
    assert.ok(stops()[0] === item('Empty'))
    assert.equal(item('Empty').getAttribute('aria-selected'), 'true')
    assert.ok(!item('Empty').hasAttribute('aria-expanded'))
    await actKey(item('Empty'), 'Enter')
    assert.equal(selection(), '')
    await actClick(button('Select Empty'))
    assert.equal(selection(), 'Empty')
    await actKey(item('Lab'), 'Enter')
    assert.equal(selection(), 'Empty')
    await actClick(button('Monitor'))
    assert.equal(selection(), 'Monitor')
    assert.equal(checked('Select Lab'), 'mixed')
    assert.match(document.getElementById(item('Lab').getAttribute('aria-describedby')!)!.textContent!, /Contains the selected item.*Space/)
    await actKey(item('Lab'), ' ')
    assert.equal(selection(), 'Lab')
    assert.equal(item('Lab').getAttribute('aria-selected'), 'true')
    assert.equal(item('Monitor').getAttribute('aria-selected'), 'false')
    assert.ok(button('Monitor').disabled)
    await actClick(button('Select Lab'))
    assert.equal(selection(), '')
    assert.ok(!button('Monitor').disabled)
  })
})

test('nodes without values only disclose matches and disabled branches can still be inspected', async () => {
  const matches = [rack('Lab', [group('Audio', [device('Mixer', 'Unavailable')], 'Locked'), device('Monitor')])]
  await withMountedRoot(<Inventory selectionMode="nodes" nodes={matches} initial={['External']} filterKey="m" />, async ({ host }) => {
    const { item, button, selection, names } = controls(host)
    assert.ok(!item('Lab').querySelector('[role="checkbox"]') && !item('Lab').hasAttribute('aria-checked'))
    await actKey(item('Lab'), ' ')
    assert.deepEqual(names(), ['Lab'])
    await actKey(item('Lab'), 'Enter')
    assert.ok(button('Select Audio').disabled && !button('Audio').disabled)
    assert.equal(document.getElementById(item('Audio').getAttribute('aria-describedby')!)?.textContent, 'Locked')
    await actKey(item('Audio'), ' ')
    await actClick(button('Audio'))
    assert.deepEqual(names(), ['Lab', 'Audio', 'Monitor'])
    await actClick(button('Audio'))
    assert.equal(document.getElementById(button('Mixer').getAttribute('aria-describedby')!)?.textContent, 'Unavailable')
    await actClick(button('Mixer'))
    assert.equal(selection(), 'External')
    await actClick(button('Monitor'))
    assert.equal(selection(), 'External,Monitor')
  })
})

test('omitting filtered branch values preserves the selection and restores its coverage when browsing', async () => {
  const browse = <Inventory selectionMode="nodes" nodes={[group('Lab', [device('Monitor')]), device('Mouse')]} />
  const matches = [{ ...rack('Lab', [device('Monitor')]), included: true }, device('Mouse')]
  await withMountedRoot(browse, async ({ host, rerender }) => {
    const { item, button, selection, checked } = controls(host)
    await actClick(button('Select Lab'))
    await rerender(<Inventory selectionMode="nodes" nodes={matches} filterKey="mo" />)
    assert.ok(!item('Lab').querySelector('[role="checkbox"]'))
    assert.ok(button('Monitor').disabled && checked('Monitor') === 'true')
    await actClick(button('Mouse'))
    assert.equal(selection(), 'Lab,Mouse')
    await rerender(browse)
    assert.equal(item('Lab').getAttribute('aria-expanded'), 'false')
    await actClick(button('Lab'))
    assert.ok(button('Monitor').disabled && checked('Monitor') === 'true')
    await actClick(button('Select Lab'))
    assert.equal(selection(), 'Mouse')
    assert.ok(!button('Monitor').disabled)
  })
})

test('default leaf batches ignore branch values', async () => {
  const nodes = [group('Lab', [device('Monitor'), retired])]
  await withMountedRoot(<Inventory nodes={nodes} initial={['Lab']} />, async ({ host }) => {
    const { checked, selection, button } = controls(host)
    assert.equal(checked('Select Lab'), 'false')
    await actClick(button('Select Lab'))
    assert.equal(selection(), 'Lab,Monitor')
  })
})

test('an empty branch with a zero value supports multi-selection', async () => {
  const changes: number[][] = []
  await withMountedRoot(<TreeSelect aria-label="Groups" selectionMode="nodes" multiple nodes={[
    { id: 'empty', label: 'Empty', value: 0, children: [] },
  ]} value={[]} getId={String} onChange={value => changes.push(value)} />, async ({ host }) => {
    await actClick(controls(host).button('Select Empty'))
    assert.deepEqual(changes, [[0]])
  })
})
