import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { useState, type ReactElement } from 'react'
import { afterEach, test } from 'vitest'
import { TreeSelect, type TreeSelectNode, UiLocaleProvider } from '../src/index.js'
import { actClick, actKey, actRender, mustQuery, resetHappyDom, withMountedRoot, type MountedDomRoot } from './helpers/dom-harness.js'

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
  const click = async (label: string, expected?: string) => {
    await actClick(button(label))
    if (expected !== undefined) assert.equal(selection(), expected, `selection after clicking ${label}`)
  }
  const press = async (label: string, key: string, expected?: string) => {
    await actKey(item(label), key)
    if (expected !== undefined) assert.equal(selection(), expected, `selection after ${key} on ${label}`)
  }
  return { item, button, checked, names, selection, stops, focused, click, press }
}

function withTree(view: ReactElement, check: (tree: MountedDomRoot & ReturnType<typeof controls>) => Promise<void>) {
  return withMountedRoot(view, root => check({ ...root, ...controls(root.host) }))
}

test('a collapsed group selects enabled descendants in order, with mixed state and disabled selections preserved', async () => {
  await withTree(<Inventory initial={['Tablet', 'Modem', 'Speaker']} />, async ({ button, item, checked, names, click }) => {
    assert.deepEqual(names(), ['Lab', 'Tablet'])
    assert.equal(checked('Select Lab'), 'mixed')
    assert.equal(item('Lab').getAttribute('aria-checked'), 'mixed')
    assert.match(document.getElementById(item('Lab').getAttribute('aria-describedby')!)!.textContent!, /^1\/3 .*Space/)
    await click('Select Lab', 'Tablet,Modem,Speaker,Monitor,Mixer')
    assert.equal(checked('Select Lab'), 'true')
    assert.equal(item('Lab').getAttribute('aria-expanded'), 'false')
    await click('Lab')
    assert.equal(checked('Select Audio'), 'true')
    assert.ok(button('Modem').disabled)
    assert.equal(checked('Modem'), 'true')
    assert.equal(document.getElementById(button('Modem').getAttribute('aria-describedby')!)?.textContent, 'Retired')
    await click('Modem')
    await click('Select Audio', 'Tablet,Modem,Monitor')
    assert.equal(checked('Select Lab'), 'mixed')
    await click('Monitor')
    assert.equal(checked('Select Lab'), 'false')
    await click('Select Lab')
    await click('Select Lab', 'Tablet,Modem')
  })
})

test('search selects only matches, restores browse overrides and starts each new query fully expanded', async () => {
  const browse = <Inventory initial={['External', 'Monitor']} />
  const matches = [rack('Lab', [rack('Audio', [device('Mixer')])])]
  const search = (filterKey: string) => <Inventory filterKey={filterKey} nodes={matches} />
  await withTree(browse, async ({ button, checked, names, selection, stops, rerender, click }) => {
    await click('Lab')
    await rerender(search('mix'))
    assert.deepEqual(names(), ['Lab', 'Audio', 'Mixer'])
    assert.equal(checked('Select Lab'), 'false')
    assert.equal(button('Select Lab').title, 'Select matching items in this group')
    await click('Select Lab', 'External,Monitor,Mixer')
    await click('Audio')
    await click('Select Lab', 'External,Monitor')
    assert.deepEqual(names(), ['Lab', 'Audio'])
    await rerender(search('mixer'))
    assert.deepEqual(names(), ['Lab', 'Audio', 'Mixer'])
    await click('Mixer')
    await click('Lab')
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
  await withTree(<Inventory />, async ({ item, focused, selection, checked, host }) => {
    const key = async (key: string, expectedFocus?: string) => {
      const event = await actKey(document.activeElement, key)
      if (expectedFocus) focused(expectedFocus)
      return event
    }
    assert.equal(mustQuery(host, '[role="tree"][aria-label="Devices"]').getAttribute('aria-multiselectable'), 'true')
    await actRender(() => item('Lab').focus())
    focused('Lab')
    for (const options of [{ altKey: true }, { metaKey: true }, { shiftKey: true }, { ctrlKey: true }, { isComposing: true }]) {
      assert.ok(!(await actKey(item('Lab'), 'ArrowDown', options)).defaultPrevented)
    }
    assert.ok(!(await actKey(item('Lab'), ' ', { isComposing: true })).defaultPrevented)
    assert.ok(!(await key('Tab')).defaultPrevented)
    focused('Lab')
    await key('ArrowRight', 'Lab')
    await key('ArrowRight', 'Monitor')
    assert.equal(item('Monitor').getAttribute('aria-level'), '2')
    assert.equal(item('Monitor').getAttribute('aria-posinset'), '2')
    assert.equal(item('Monitor').getAttribute('aria-setsize'), '3')
    assert.equal(selection(), '')
    await key(' ')
    assert.equal(checked('Select Lab'), 'mixed')
    await key('ArrowDown', 'Audio')
    await key(' ')
    assert.equal(selection(), 'Monitor,Speaker,Mixer')
    assert.equal(checked('Select Lab'), 'true')
    await key('Enter')
    await key('ArrowRight', 'Speaker')
    await key('Enter')
    assert.equal(selection(), 'Monitor,Mixer')
    await key('ArrowLeft', 'Audio')
    await key('ArrowLeft')
    assert.equal(item('Audio').getAttribute('aria-expanded'), 'false')
    await key('ArrowLeft', 'Lab')
    await key('End', 'Tablet')
    await key('ArrowUp', 'Audio')
    await key('Home', 'Lab')
  })
})

test('single selection starts on the checked leaf, replaces by id and can clear without selecting a branch', async () => {
  const nodes = [rack('Lab', [device('Keyboard'), device('Mouse')], true)]
  await withTree(<Inventory nodes={nodes} multiple={false} initial={['Mouse']} />, async ({ item, stops, selection, checked, focused, click, press }) => {
    assert.ok(stops()[0] === item('Mouse'))
    assert.equal(item('Mouse').getAttribute('aria-selected'), 'true')
    assert.ok(!item('Lab').querySelector('[role="checkbox"]'))
    await actRender(() => item('Mouse').focus())
    await press('Mouse', 'ArrowLeft')
    focused('Lab')
    await press('Lab', ' ')
    assert.equal(item('Lab').getAttribute('aria-expanded'), 'false')
    assert.equal(selection(), 'Mouse')
    await press('Lab', 'Enter')
    await click('Keyboard')
    assert.equal(checked('Mouse'), 'false')
    assert.equal(selection(), 'Keyboard')
    await press('Keyboard', 'Enter', '')
  })
})

test('empty and unavailable groups do not emit changes but disabled reasons remain discoverable', async () => {
  const nodes = [rack('Empty', []), rack('Storage', [retired]), device('Printer')]
  await withTree(<UiLocaleProvider locale="zh-CN"><TreeSelect aria-label="设备" nodes={nodes} value={[]} multiple
    getId={serial} onChange={() => assert.fail('unexpected selection')} /></UiLocaleProvider>, async ({ button, item, focused, click, press }) => {
    assert.ok(button('Empty').disabled && button('选择「Empty」').disabled)
    assert.ok(!button('Storage').disabled && button('选择「Storage」').disabled)
    await click('选择「Storage」')
    await actRender(() => item('Storage').focus())
    await press('Storage', ' ')
    await press('Storage', 'ArrowRight')
    assert.equal(item('Modem').getAttribute('aria-disabled'), 'true')
    await press('Storage', 'ArrowRight')
    focused('Storage')
    await press('Storage', 'ArrowDown')
    focused('Printer')
  })
})

test('live availability changes move a disabled Tab stop while keeping focus outside the tree untouched', async () => {
  const view = (offline: boolean) => <><input aria-label="Search" /><Inventory nodes={[
    device('Camera', offline ? 'Offline' : undefined), device('Sensor'),
  ]} /></>
  await withTree(view(false), async ({ item, focused, stops, host, rerender }) => {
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
  await withTree(<TreeSelect aria-label="Sensors" nodes={[root]} value={[]} multiple
    getId={device => { lookups++; return device.serial }} onChange={batch => batches.push(batch)} />, async ({ names, click }) => {
    assert.deepEqual(names(), ['Level 1'])
    await click('Select Level 1')
    assert.equal(batches.length, 1)
    assert.equal(batches[0]!.length, devices.length)
    assert.equal(batches[0]!.at(-1)?.serial, 'Sensor 4999')
    await click('Level 1')
    assert.deepEqual(names(), ['Level 1', 'Level 2'])
    assert.ok(lookups <= devices.length * 2)
  })
})

test('nodes mode replaces selected descendants by value, keeps unrelated selections and locks only covered items', async () => {
  const audio = group('Audio', [device('Speaker'), device('Mixer')])
  const nodes = [group('Lab', [retired, device('Monitor'), audio]), device('Tablet')]
  await withTree(<Inventory nodes={nodes} selectionMode="nodes" initial={['External', 'Tablet', 'Modem', 'Mixer']} />, async ({ item, button, checked, selection, focused, click, press }) => {
    assert.equal(item('Lab').getAttribute('aria-checked'), 'mixed')
    await click('Lab')
    assert.equal(checked('Select Audio'), 'mixed')
    await click('Select Audio', 'External,Tablet,Modem,Audio')
    assert.equal(checked('Select Lab'), 'mixed')
    await click('Select Lab', 'External,Tablet,Lab')
    assert.equal(checked('Select Lab'), 'true')
    assert.equal(checked('Monitor'), 'true')
    assert.ok(button('Monitor').disabled && button('Select Audio').disabled)
    assert.equal(item('Monitor').getAttribute('aria-disabled'), 'true')
    assert.equal(item('Audio').getAttribute('aria-checked'), 'true')
    assert.match(document.getElementById(button('Select Audio').getAttribute('aria-describedby')!)!.textContent!, /Included/)
    await click('Monitor')
    await actRender(() => item('Lab').focus())
    await press('Lab', 'ArrowRight')
    focused('Audio')
    await press('Audio', ' ')
    await press('Audio', 'Enter')
    assert.equal(item('Audio').getAttribute('aria-expanded'), 'true')
    assert.ok(button('Mixer').disabled && checked('Mixer') === 'true')
    await press('Audio', 'ArrowDown')
    focused('Tablet')
    assert.equal(selection(), 'External,Tablet,Lab')
    await click('Select Lab', 'External,Tablet')
    assert.equal(checked('Select Audio'), 'false')
    assert.ok(!button('Mixer').disabled && button('Modem').disabled)
    await click('Mixer', 'External,Tablet,Mixer')
  })
})

test('selecting every child stays mixed until the branch itself is chosen, including after new children arrive', async () => {
  const view = (...names: string[]) => <Inventory selectionMode="nodes" nodes={[group('Lab', names.map(name => device(name)))]} />
  await withTree(view('A', 'B'), async ({ button, item, selection, checked, rerender, click, press }) => {
    await click('Lab')
    await click('A')
    assert.equal(checked('Select Lab'), 'mixed')
    await click('B', 'A,B')
    assert.equal(item('Lab').getAttribute('aria-checked'), 'mixed')
    await rerender(view('A', 'B', 'C'))
    assert.ok(!button('C').disabled && checked('C') === 'false')
    await press('Lab', ' ', 'Lab')
    await rerender(view('A', 'B', 'C', 'D'))
    assert.ok(button('D').disabled && checked('D') === 'true')
    assert.equal(selection(), 'Lab')
  })
})

test('single node selection supports disclosure, replacement and clearing even on a branch without children', async () => {
  const nodes = [group('Lab', [device('Monitor')]), group('Empty', [])]
  await withTree(<Inventory nodes={nodes} selectionMode="nodes" multiple={false} initial={['Empty']} />, async ({ item, button, checked, stops, click, press }) => {
    assert.ok(stops()[0] === item('Empty'))
    assert.equal(item('Empty').getAttribute('aria-selected'), 'true')
    assert.ok(!item('Empty').hasAttribute('aria-expanded'))
    await press('Empty', 'Enter', '')
    await click('Select Empty', 'Empty')
    await press('Lab', 'Enter', 'Empty')
    await click('Monitor', 'Monitor')
    assert.equal(checked('Select Lab'), 'mixed')
    assert.match(document.getElementById(item('Lab').getAttribute('aria-describedby')!)!.textContent!, /Contains the selected item.*Space/)
    await press('Lab', ' ', 'Lab')
    assert.equal(item('Lab').getAttribute('aria-selected'), 'true')
    assert.equal(item('Monitor').getAttribute('aria-selected'), 'false')
    assert.ok(button('Monitor').disabled)
    await click('Select Lab', '')
    assert.ok(!button('Monitor').disabled)
  })
})

test('nodes without values only disclose matches and disabled branches can still be inspected', async () => {
  const matches = [rack('Lab', [group('Audio', [device('Mixer', 'Unavailable')], 'Locked'), device('Monitor')])]
  await withTree(<Inventory selectionMode="nodes" nodes={matches} initial={['External']} filterKey="m" />, async ({ item, button, names, click, press }) => {
    assert.ok(!item('Lab').querySelector('[role="checkbox"]') && !item('Lab').hasAttribute('aria-checked'))
    await press('Lab', ' ')
    assert.deepEqual(names(), ['Lab'])
    await press('Lab', 'Enter')
    assert.ok(button('Select Audio').disabled && !button('Audio').disabled)
    assert.equal(document.getElementById(item('Audio').getAttribute('aria-describedby')!)?.textContent, 'Locked')
    await press('Audio', ' ')
    await click('Audio')
    assert.deepEqual(names(), ['Lab', 'Audio', 'Monitor'])
    await click('Audio')
    assert.equal(document.getElementById(button('Mixer').getAttribute('aria-describedby')!)?.textContent, 'Unavailable')
    await click('Mixer', 'External')
    await click('Monitor', 'External,Monitor')
  })
})

test('omitting filtered branch values preserves the selection and restores its coverage when browsing', async () => {
  const browse = <Inventory selectionMode="nodes" nodes={[group('Lab', [device('Monitor')]), device('Mouse')]} />
  const matches = [{ ...rack('Lab', [device('Monitor')]), included: true }, device('Mouse')]
  await withTree(browse, async ({ item, button, checked, rerender, click }) => {
    await click('Select Lab')
    await rerender(<Inventory selectionMode="nodes" nodes={matches} filterKey="mo" />)
    assert.ok(!item('Lab').querySelector('[role="checkbox"]'))
    assert.ok(button('Monitor').disabled && checked('Monitor') === 'true')
    await click('Mouse', 'Lab,Mouse')
    await rerender(browse)
    assert.equal(item('Lab').getAttribute('aria-expanded'), 'false')
    await click('Lab')
    assert.ok(button('Monitor').disabled && checked('Monitor') === 'true')
    await click('Select Lab', 'Mouse')
    assert.ok(!button('Monitor').disabled)
  })
})

test('default leaf batches ignore branch values', async () => {
  const nodes = [group('Lab', [device('Monitor'), retired])]
  await withTree(<Inventory nodes={nodes} initial={['Lab']} />, async ({ checked, click }) => {
    assert.equal(checked('Select Lab'), 'false')
    await click('Select Lab', 'Lab,Monitor')
  })
})

test('an empty branch with a zero value supports multi-selection', async () => {
  const changes: number[][] = []
  await withTree(<TreeSelect aria-label="Groups" selectionMode="nodes" multiple nodes={[
    { id: 'empty', label: 'Empty', value: 0, children: [] },
  ]} value={[]} getId={String} onChange={value => changes.push(value)} />, async ({ click }) => {
    await click('Select Empty')
    assert.deepEqual(changes, [[0]])
  })
})
