import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import React from 'react'
import { renderToString } from 'react-dom/server'
import { afterEach, test } from 'vitest'
import { MultiSelect, Select, UiLocaleProvider, type SelectChangeEvent, type SelectOption } from '../src/index.js'
import { createLocaleStore, actClick, actKey, actRender, actType, flushMacrotask, resetHappyDom, waitForCondition, withMountedRoot } from './helpers/dom-harness.js'

const e = React.createElement
const noop = () => {}
const EMOJI_RE = /[\p{Emoji_Presentation}\p{Extended_Pictographic}]/u
const FIVE_OPTIONS: SelectOption<string>[] = [
  { value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta', disabled: true }, { value: 'c', label: 'Charlie' },
  { value: 'd', label: 'Delta' }, { value: 'e', label: 'Echo' },
]

afterEach(() => resetHappyDom())

test.each([
  [
    'single base',
    e(Select, { value: 'local', onChange: noop, 'aria-label': '会话执行节点', className: 'composer-env-select', options: [{ value: 'local', label: 'local (本机)', icon: 'monitor' }, { value: 'node-1', label: 'node-1', icon: 'network', meta: '在线' }] }),
    [/class="helmx-select composer-env-select"/, /class="helmx-select-trigger"/, /aria-label="会话执行节点"/, /aria-haspopup="listbox"/, /aria-expanded="false"/, /<span class="helmx-select-label">local \(本机\)<\/span>/, /helmx-select-chevron/],
    [EMOJI_RE],
  ],
  ['disabled + prefixIcon', e(Select, { value: 'a', options: [{ value: 'a', label: '选项 A' }], onChange: noop, prefixIcon: 'network', disabled: true }), [/disabled=""/, /helmx-select-prefix/], []],
  ['placeholder + sm', e(Select, { value: 'unmatched', placeholder: '请选择节点…', options: [{ value: 'a', label: '选项 A' }], onChange: noop, size: 'sm' }), [/class="helmx-select helmx-select-sm"/, /<span class="helmx-select-label helmx-select-placeholder">请选择节点…<\/span>/], []],
  ['empty string value', e(Select, { value: '', options: [{ value: '', label: '跟随全局默认节点' }, { value: 'node-worker', label: 'node-worker' }], onChange: noop, placeholder: '请选择节点' }), [/<span class="helmx-select-label">跟随全局默认节点<\/span>/], [/helmx-select-placeholder/]],
  [
    'multiple partial',
    e(Select, { multiple: true, value: ['m1', 'm2'], onChange: noop, inline: true, 'aria-label': '模型多选', options: [{ value: 'm1', label: 'Model 1', meta: '200K' }, { value: 'm2', label: 'Model 2', meta: '128K' }, { value: 'm3', label: 'Model 3' }] }),
    [/class="[^"]*helmx-select-multi[^"]*"/, /2 selected/, /aria-label="模型多选"/, /Select all/, /Clear/, /helmx-select-multi-check/, /Model 1/, /Model 2/, /200K/],
    [/role="checkbox"/, EMOJI_RE],
  ],
  ['multiple all selected', e(Select, { multiple: true, value: ['m1', 'm2'], options: [{ value: 'm1', label: 'Model 1' }, { value: 'm2', label: 'Model 2' }], onChange: noop }), [/All selected \(2\)/], []],
] as const)('Select SSR: %s', (_name, node, matches, excludes) => {
  const html = renderToString(node)
  for (const re of matches) assert.match(html, re)
  for (const re of excludes) assert.doesNotMatch(html, re)
})

test('Select DOM：combobox/listbox 状态机、Typeahead + Enter 与单选触发器直接 span 包裹层契约', async () => {
  await withMountedRoot(
    e(Select, {
      value: 'node-local', open: true, inline: true, onChange: noop, 'aria-label': '目标执行节点',
      options: [{ value: 'node-local', label: '本机环境', icon: 'monitor' }, { value: 'node-gpu', label: 'GPU 计算节点', icon: 'network', meta: '在线' }, { value: 'node-offline', label: '离线节点', disabled: true }],
    }),
    ({ host }) => {
      const trigger = host.querySelector('[role="combobox"]')!
      const listbox = host.querySelector('[role="listbox"]')!
      assert.deepEqual([trigger.getAttribute('aria-expanded'), trigger.getAttribute('aria-haspopup'), trigger.getAttribute('aria-label'), listbox.getAttribute('data-state')], ['true', 'listbox', '目标执行节点', 'open'])
      const opts = host.querySelectorAll('[role="option"]')
      assert.equal(opts.length, 3)
      assert.ok(opts[0]?.getAttribute('data-state') === 'checked' && opts[0]?.querySelector('.helmx-select-check'))
      assert.ok(opts[1]?.getAttribute('data-state') === 'unchecked' && opts[1]?.querySelector('.helmx-select-check') === null)
      assert.ok(opts[2]?.hasAttribute('data-disabled'))
    },
  )

  let changedEvent: SelectChangeEvent<string> | null = null
  await withMountedRoot(
    e(Select, { value: 'apple', name: 'fruitSelect', open: true, inline: true, options: [{ value: 'apple', label: 'Apple' }, { value: 'banana', label: 'Banana' }, { value: 'cherry', label: 'Cherry' }], onChange: (ev: SelectChangeEvent<string>) => { changedEvent = ev } }),
    async ({ host }) => {
      await actKey(host.querySelector('[role="listbox"]')!, 'b')
      await flushMacrotask(0)
      const banana = [...host.querySelectorAll('[role="option"]')].find((el) => el.textContent?.includes('Banana'))!
      assert.ok(banana?.hasAttribute('data-highlighted'))
      await actKey(banana, 'Enter')
      const ev = changedEvent as SelectChangeEvent<string> | null
      assert.deepEqual([ev?.target.value, ev?.target.name], ['banana', 'fruitSelect'])
    },
  )

  await withMountedRoot(
    e(Select, { value: 'node-gpu', options: [{ value: 'node-local', label: '本机环境' }, { value: 'node-gpu', label: 'GPU 计算节点' }], onChange: noop, prefixIcon: 'network', 'aria-label': '目标执行节点' }),
    ({ host }) => {
      const trigger = host.querySelector<HTMLButtonElement>('.helmx-select-trigger')!
      assert.equal([...trigger.children].map((el) => el.tagName.toLowerCase()).join(','), 'svg,span,svg')
      const directSpans = [...trigger.children].filter((el) => el.tagName === 'SPAN')
      assert.ok(directSpans.length === 1 && directSpans[0]!.querySelector('.helmx-select-label')?.textContent === 'GPU 计算节点' && trigger.title === 'GPU 计算节点')
    },
  )
})

test('Select multiple DOM：单击、键盘导航、activedescendant、多语言空态与 popover Escape 两段关闭', async () => {
  const changes: string[][] = []
  let current: string[] = []
  const { subscribe, getLocale, setLocale } = createLocaleStore()
  const renderSelect = () =>
    e(UiLocaleProvider, { subscribe, getLocale },
      e(Select, { multiple: true, inline: true, open: true, value: current, options: FIVE_OPTIONS, 'aria-label': 'Test multi select', onValuesChange: (next: string[]) => { current = next; changes.push(next) } }))

  await withMountedRoot(renderSelect(), async ({ host, rerender }) => {
    assert.equal(host.querySelectorAll('[role="option"] [role="checkbox"]').length, 0)
    const viewport = host.querySelector<HTMLElement>('.helmx-select-viewport')!
    const listbox = host.querySelector<HTMLElement>('[role="listbox"]')!
    const trigger = host.querySelector<HTMLButtonElement>('.helmx-select-trigger')!
    const searchCombobox = host.querySelector<HTMLInputElement>('.helmx-select-search input')!
    assert.ok(viewport && listbox.id.length > 0 && trigger.getAttribute('aria-controls') === listbox.id)
    assert.deepEqual([listbox.getAttribute('aria-multiselectable'), searchCombobox.getAttribute('role'), searchCombobox.getAttribute('aria-controls'), listbox.getAttribute('aria-activedescendant')], ['true', 'combobox', listbox.id, null])

    const optionRows = host.querySelectorAll<HTMLElement>('[role="option"]')
    assert.equal(optionRows.length, 5)
    const scrolled: string[] = []
    for (const option of optionRows) option.scrollIntoView = () => { scrolled.push(option.id) }
    const move = (target: HTMLElement, type: 'mouseover' | 'mousemove', x: number) => actRender(() => {
      target.dispatchEvent(new MouseEvent(type, { bubbles: true, clientX: x, clientY: 20 }))
    })
    await move(optionRows[0]!, 'mouseover', 40)
    await actClick(optionRows[0])
    assert.deepEqual(changes, [['a']])
    assert.deepEqual(scrolled, [])
    await rerender(renderSelect())
    assert.equal(listbox.getAttribute('aria-activedescendant'), optionRows[0]!.id)

    await actKey(viewport, 'ArrowDown')
    const highlighted = host.querySelector<HTMLElement>('[role="option"][data-highlighted]')!
    assert.ok(highlighted.textContent?.includes('Charlie') && highlighted.id.length > 0 && document.getElementById(highlighted.id) === highlighted)
    assert.deepEqual([listbox.getAttribute('aria-activedescendant'), searchCombobox.getAttribute('aria-activedescendant')], [highlighted.id, highlighted.id])
    assert.deepEqual(scrolled, [highlighted.id])
    await move(optionRows[3]!, 'mouseover', 40)
    await move(optionRows[3]!, 'mousemove', 40)
    assert.equal(listbox.getAttribute('aria-activedescendant'), highlighted.id)
    await move(optionRows[3]!, 'mousemove', 42)
    assert.equal(listbox.getAttribute('aria-activedescendant'), optionRows[3]!.id)
    assert.deepEqual(scrolled, [highlighted.id])

    await actKey(viewport, 'End')
    const endOption = host.querySelector<HTMLElement>('[role="option"][data-highlighted]')!
    assert.ok(endOption.textContent?.includes('Echo') && listbox.getAttribute('aria-activedescendant') === endOption.id)

    await actKey(viewport, 'ArrowUp')
    await actKey(viewport, 'ArrowUp')
    assert.equal(listbox.getAttribute('aria-activedescendant'), highlighted.id)

    await actKey(viewport, 'Enter')
    assert.deepEqual(changes.at(-1), ['a', 'c'])
    for (const [k, init] of [['ArrowDown', { ctrlKey: true }], ['ArrowDown', { altKey: true }], ['ArrowDown', { shiftKey: true }], ['Enter', { isComposing: true }]] as const) await actKey(viewport, k, init)
    assert.deepEqual([listbox.getAttribute('aria-activedescendant'), changes.at(-1)], [highlighted.id, ['a', 'c']])

    await actRender(() => searchCombobox.focus())
    assert.equal((await actKey(searchCombobox, 'Home')).defaultPrevented, false)
    assert.equal((await actKey(searchCombobox, 'End')).defaultPrevented, false)
    assert.equal((await actKey(searchCombobox, ' ')).defaultPrevented, false)
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
      assert.equal((await actKey(searchCombobox, 'Enter', modifier)).defaultPrevented, true)
    }
    assert.equal(listbox.getAttribute('aria-activedescendant'), highlighted.id)
    assert.deepEqual(changes.at(-1), ['a', 'c'])
    assert.ok(document.activeElement === searchCombobox)
    await actKey(listbox, ' ')
    assert.deepEqual(changes.at(-1), ['a', 'c'])

    await actType(searchCombobox, 'zzz-no-hit')
    assert.deepEqual([listbox.getAttribute('aria-activedescendant'), searchCombobox.getAttribute('aria-activedescendant')], [null, null])
    const emptyElEn = host.querySelector<HTMLElement>('.helmx-select-empty')!
    assert.ok(emptyElEn.textContent === 'No matching options' && !emptyElEn.classList.contains('text-xs'))

    await actRender(() => setLocale('zh-CN'))
    assert.equal(host.querySelector('.helmx-select-empty')?.textContent, '无匹配选项')
    await actKey(searchCombobox, 'Escape')
    assert.equal(searchCombobox.value, '')
  })

  await withMountedRoot(e(MultiSelect, { value: [], options: FIVE_OPTIONS, onChange: noop, 'aria-label': 'Filter tags' }), async ({ host }) => {
    const trigger = host.querySelector<HTMLButtonElement>('.helmx-select-trigger')!
    assert.equal(trigger.getAttribute('aria-expanded'), 'false')
    await actClick(trigger)
    assert.equal(trigger.getAttribute('aria-expanded'), 'true')
    const searchInput = document.body.querySelector<HTMLInputElement>('.helmx-select-search input')!
    await actRender(() => searchInput.focus())
    await actType(searchInput, 'alp')
    assert.equal(searchInput.value, 'alp')
    await actKey(searchInput, 'Escape')
    assert.deepEqual([searchInput.value, trigger.getAttribute('aria-expanded')], ['', 'true'])
    await actKey(searchInput, 'ArrowUp')
    assert.ok(searchInput.getAttribute('aria-activedescendant'))
    await actKey(searchInput, 'Escape')
    assert.equal(trigger.getAttribute('aria-expanded'), 'false')
    // Radix FocusScope restores focus after the closing render commits.
    await waitForCondition(() => document.activeElement === trigger)
    assert.ok(document.activeElement === trigger)
    await actClick(trigger)
    const reopenedSearch = document.body.querySelector<HTMLInputElement>('.helmx-select-search input')!
    assert.equal(reopenedSearch.getAttribute('aria-activedescendant'), null)
  })
})

test('Remote Select keeps search available without local matches and preserves the selected label across pages', async () => {
  const searches: string[] = []
  const selected = { value: 'selected', label: 'Previous selection' }
  const renderSelect = (value: string, options: SelectOption<string>[]) => e(Select, {
    value: selected.value, selectedOption: selected, open: true, inline: true, options, onChange: noop,
    remoteSearch: { value, onChange: (term: string) => searches.push(term), empty: e('div', { role: 'status' }, 'Loading'), footer: e('button', null, 'Load more') },
  })
  await withMountedRoot(renderSelect('', []), async ({ host, rerender }) => {
    const input = host.querySelector<HTMLInputElement>('input[role="combobox"]')!
    assert.equal(host.querySelector('button[role="combobox"]')?.textContent, selected.label)
    assert.equal(host.querySelector('[role="status"]')?.textContent, 'Loading')
    await actType(input, 'project')
    assert.deepEqual(searches, ['project'])
    await rerender(renderSelect('project', [{ value: '1', label: 'Server result' }]))
    assert.equal(host.querySelector('[role="option"]')?.textContent, 'Server result')
    assert.ok(host.querySelector('[role="listbox"] + button'))
    await actKey(input, 'Escape')
    assert.deepEqual(searches, ['project', ''])
  })
})

test('Remote Select returns keyboard focus to search when load more disappears on the final page', async () => {
  const first = { value: 'first', label: 'First owner' }
  const last = { value: 'last', label: 'Last owner' }
  const changed: string[] = []
  let requests = 0
  const select = (options: SelectOption<string>[], loadMore: boolean) => e(Select, {
    value: '', open: true, inline: true, options, onChange: (event: SelectChangeEvent<string>) => changed.push(event.target.value),
    remoteSearch: { value: '', onChange: noop, loadMore: loadMore ? { label: 'Load more', onLoad: () => { requests++ } } : undefined },
  })
  await withMountedRoot(select([first], true), async ({ host, rerender }) => {
    const input = host.querySelector<HTMLInputElement>('input[role="combobox"]')!
    const load = [...host.querySelectorAll('button')].find(button => button.textContent === 'Load more')!
    await actRender(() => load.focus())
    assert.ok(document.activeElement === load)
    assert.equal((await actKey(load, 'Enter')).defaultPrevented, false)
    await actClick(load)
    assert.equal(requests, 1)
    await rerender(select([first, last], false))
    assert.ok(!load.isConnected)
    assert.ok(document.activeElement === input)
    await actKey(input, 'ArrowDown')
    assert.equal(document.getElementById(input.getAttribute('aria-activedescendant')!)?.textContent, last.label)
    await actKey(input, 'Enter')
    assert.deepEqual(changed, [last.value])
  })
})

test('Searchable Select requires a new highlight when options shrink past the active index', async () => {
  const options = [...FIVE_OPTIONS, { value: 'f', label: 'Foxtrot' }]
  const changed: string[] = []
  const renderSelect = (available: SelectOption<string>[]) => e(Select, {
    open: true, searchable: true, value: '', 'aria-label': 'Choose an option', options: available,
    onChange: (event: SelectChangeEvent<string>) => changed.push(event.target.value),
  })

  await withMountedRoot(renderSelect(options), async ({ rerender }) => {
    const listbox = document.querySelector<HTMLElement>('.helmx-select-popover [role="listbox"]')!
    const search = document.querySelector<HTMLInputElement>('.helmx-select-search input')!
    const active = () => search.getAttribute('aria-activedescendant')
    await actKey(listbox, 'End')
    assert.match(document.getElementById(active()!)?.textContent ?? '', /Foxtrot/)

    await rerender(renderSelect(FIVE_OPTIONS))
    assert.equal(active(), null)
    assert.equal(listbox.getAttribute('aria-activedescendant'), null)
    assert.equal((await actKey(search, 'Enter')).defaultPrevented, false)
    assert.deepEqual(changed, [])

    await actKey(search, 'ArrowDown')
    assert.match(document.getElementById(active()!)?.textContent ?? '', /Alpha/)
    assert.equal(listbox.getAttribute('aria-activedescendant'), active())
    assert.equal((await actKey(search, 'Enter')).defaultPrevented, true)
    assert.deepEqual(changed, ['a'])
  })
})
