import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import React from 'react'
import { renderToString } from 'react-dom/server'
import type { HelmxLocale } from '@helmx/protocol'
import type { SelectOption, SelectChangeEvent } from '../src/index.js'
import {
  actClick,
  actKey,
  actRender,
  actType,
  ensureHappyDom,
  flushMacrotask,
  resetHappyDom,
  withMountedRoot,
} from './helpers/dom-harness.js'

ensureHappyDom()
const { MultiSelect, Select, UiLocaleProvider } = await import('../src/index.js')

const e = React.createElement
const EMOJI_RE = /[\p{Emoji_Presentation}\p{Extended_Pictographic}]/u
const FIVE_OPTIONS: SelectOption<string>[] = [
  { value: 'a', label: 'Alpha' },
  { value: 'b', label: 'Beta', disabled: true },
  { value: 'c', label: 'Charlie' },
  { value: 'd', label: 'Delta' },
  { value: 'e', label: 'Echo' },
]

afterEach(() => {
  resetHappyDom()
})

test('Select SSR：基础触发器、前缀图标禁用态、placeholder/size 与空字符串值契约', () => {
  const html = renderToString(
    e(Select, {
      value: 'local',
      options: [
        { value: 'local', label: 'local (本机)', icon: 'monitor' },
        { value: 'node-1', label: 'node-1', icon: 'network', meta: '在线' },
      ],
      onChange: () => {},
      'aria-label': '会话执行节点',
      className: 'composer-env-select',
    }),
  )
  for (const re of [
    /class="helmx-select composer-env-select"/,
    /class="helmx-select-trigger"/,
    /aria-label="会话执行节点"/,
    /aria-haspopup="listbox"/,
    /aria-expanded="false"/,
    /<span class="helmx-select-label">local \(本机\)<\/span>/,
    /helmx-select-chevron/,
  ]) {
    assert.match(html, re)
  }
  assert.equal(EMOJI_RE.test(html), false)

  const disabledHtml = renderToString(
    e(Select, {
      value: 'a',
      options: [{ value: 'a', label: '选项 A' }],
      onChange: () => {},
      prefixIcon: 'network',
      disabled: true,
    }),
  )
  assert.match(disabledHtml, /disabled=""/)
  assert.match(disabledHtml, /helmx-select-prefix/)

  const placeholderHtml = renderToString(
    e(Select, {
      value: 'unmatched',
      placeholder: '请选择节点…',
      options: [{ value: 'a', label: '选项 A' }],
      onChange: () => {},
      size: 'sm',
    }),
  )
  assert.match(placeholderHtml, /class="helmx-select helmx-select-sm"/)
  assert.match(placeholderHtml, /<span class="helmx-select-label helmx-select-placeholder">请选择节点…<\/span>/)

  const emptyValHtml = renderToString(
    e(Select, {
      value: '',
      options: [
        { value: '', label: '跟随全局默认节点' },
        { value: 'node-worker', label: 'node-worker' },
      ],
      onChange: () => {},
      placeholder: '请选择节点',
    }),
  )
  assert.match(emptyValHtml, /<span class="helmx-select-label">跟随全局默认节点<\/span>/)
  assert.doesNotMatch(emptyValHtml, /helmx-select-placeholder/)
})

test('Select DOM：combobox/listbox 状态机、Typeahead + Enter 与单选触发器直接 span 包裹层契约', async () => {
  await withMountedRoot(
    e(Select, {
      value: 'node-local',
      options: [
        { value: 'node-local', label: '本机环境', icon: 'monitor' },
        { value: 'node-gpu', label: 'GPU 计算节点', icon: 'network', meta: '在线' },
        { value: 'node-offline', label: '离线节点', disabled: true },
      ],
      open: true,
      inline: true,
      onChange: () => {},
      'aria-label': '目标执行节点',
    }),
    ({ host }) => {
      const trigger = host.querySelector('[role="combobox"]')!
      assert.ok(trigger)
      assert.equal(trigger.getAttribute('aria-expanded'), 'true')
      assert.equal(trigger.getAttribute('aria-haspopup'), 'listbox')
      assert.equal(trigger.getAttribute('aria-label'), '目标执行节点')

      const listbox = host.querySelector('[role="listbox"]')!
      assert.ok(listbox)
      assert.equal(listbox.getAttribute('data-state'), 'open')

      const opts = host.querySelectorAll('[role="option"]')
      assert.equal(opts.length, 3)
      assert.equal(opts[0]?.getAttribute('data-state'), 'checked')
      assert.ok(opts[0]?.querySelector('.helmx-select-check'))
      assert.equal(opts[1]?.getAttribute('data-state'), 'unchecked')
      assert.ok(opts[1]?.querySelector('.helmx-select-check') === null)
      assert.ok(opts[2]?.hasAttribute('data-disabled'))
    },
  )
})

test('Select DOM：键盘首字母跳转（Typeahead Search）与 Enter 键选择触发 onChange', async () => {
  let changedEvent: SelectChangeEvent<string> | null = null
  await withMountedRoot(
    e(Select, {
      value: 'apple',
      name: 'fruitSelect',
      options: [
        { value: 'apple', label: 'Apple' },
        { value: 'banana', label: 'Banana' },
        { value: 'cherry', label: 'Cherry' },
      ],
      open: true,
      inline: true,
      onChange: (event: SelectChangeEvent<string>) => {
        changedEvent = event
      },
    }),
    async ({ host }) => {
      const listbox = host.querySelector('[role="listbox"]')!
      assert.ok(listbox)
      await actKey(listbox, 'b')
      await flushMacrotask(0)
      const banana = Array.from(host.querySelectorAll('[role="option"]')).find((el) =>
        el.textContent?.includes('Banana'),
      )!
      assert.ok(banana && banana.hasAttribute('data-highlighted'))
      await actKey(banana, 'Enter')
      assert.ok(changedEvent)
      assert.equal((changedEvent as SelectChangeEvent<string>).target.value, 'banana')
      assert.equal((changedEvent as SelectChangeEvent<string>).target.name, 'fruitSelect')
    },
  )

  // Radix Select.Value 丢弃 className，锁定 `.helmx-select-trigger > span` 单一直接子元素与 title 契约
  await withMountedRoot(
    e(Select, {
      value: 'node-gpu',
      options: [
        { value: 'node-local', label: '本机环境' },
        { value: 'node-gpu', label: 'GPU 计算节点' },
      ],
      onChange: () => {},
      prefixIcon: 'network',
      'aria-label': '目标执行节点',
    }),
    ({ host }) => {
      const trigger = host.querySelector<HTMLButtonElement>('.helmx-select-trigger')!
      assert.ok(trigger !== null)
      const childTags = Array.from(trigger.children, (el) => el.tagName.toLowerCase())
      assert.ok(childTags.join(',') === 'svg,span,svg')
      const directSpans = Array.from(trigger.children).filter((el) => el.tagName === 'SPAN')
      assert.ok(directSpans.length === 1)
      const label = directSpans[0]!.querySelector('.helmx-select-label')
      assert.ok(label !== null && label.textContent === 'GPU 计算节点')
      assert.ok(trigger.title === 'GPU 计算节点')
    },
  )
})

test('Select multiple SSR：多选触发器、操作栏、零嵌套 checkbox、零 Emoji 及全选摘要', () => {
  const html = renderToString(
    e(Select, {
      multiple: true,
      value: ['m1', 'm2'],
      options: [
        { value: 'm1', label: 'Model 1', meta: '200K' },
        { value: 'm2', label: 'Model 2', meta: '128K' },
        { value: 'm3', label: 'Model 3' },
      ],
      onChange: () => {},
      inline: true,
      'aria-label': '模型多选',
    }),
  )
  for (const re of [
    /class="[^"]*helmx-select-multi[^"]*"/,
    /2 selected/,
    /aria-label="模型多选"/,
    /Select all/,
    /Clear/,
    /helmx-select-multi-check/,
    /Model 1/,
    /Model 2/,
    /200K/,
  ]) {
    assert.match(html, re)
  }
  assert.doesNotMatch(html, /role="checkbox"/)
  assert.equal(EMOJI_RE.test(html), false)

  const allHtml = renderToString(
    e(Select, {
      multiple: true,
      value: ['m1', 'm2'],
      options: [
        { value: 'm1', label: 'Model 1' },
        { value: 'm2', label: 'Model 2' },
      ],
      onChange: () => {},
    }),
  )
  assert.match(allHtml, /All selected \(2\)/)
})

test('Select multiple DOM：单击仅触发一次 onChange、键盘导航、activedescendant、多语言空态与 Escape 清空', async () => {
  const changes: string[][] = []
  let current: string[] = []
  let locale: HelmxLocale = 'en'
  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  const setLocale = (next: HelmxLocale) => {
    locale = next
    for (const listener of listeners) listener()
  }

  const renderSelect = () =>
    e(
      UiLocaleProvider,
      { subscribe, getLocale: () => locale },
      e(Select, {
        multiple: true,
        inline: true,
        open: true,
        value: current,
        options: FIVE_OPTIONS,
        onValuesChange: (next: string[]) => {
          current = next
          changes.push(next)
        },
        'aria-label': 'Test multi select',
      }),
    )

  await withMountedRoot(renderSelect(), async ({ host, rerender }) => {
    assert.equal(host.querySelectorAll('[role="option"] [role="checkbox"]').length, 0)
    const viewport = host.querySelector<HTMLElement>('.helmx-select-viewport')!
    const listbox = host.querySelector<HTMLElement>('[role="listbox"]')!
    const trigger = host.querySelector<HTMLButtonElement>('.helmx-select-trigger')!
    const searchCombobox = host.querySelector<HTMLInputElement>('.helmx-select-search input')!
    assert.ok(viewport && listbox && trigger && searchCombobox)
    assert.equal(listbox.getAttribute('aria-multiselectable'), 'true')
    assert.ok(listbox.id.length > 0)
    assert.equal(trigger.getAttribute('aria-controls'), listbox.id)
    assert.equal(searchCombobox.getAttribute('role'), 'combobox')
    assert.equal(searchCombobox.getAttribute('aria-controls'), listbox.id)
    assert.equal(listbox.getAttribute('aria-activedescendant'), null)

    const optionRows = host.querySelectorAll<HTMLElement>('[role="option"]')
    assert.equal(optionRows.length, 5)
    await actClick(optionRows[0])
    assert.deepEqual(changes, [['a']])

    await rerender(renderSelect())
    assert.equal(listbox.getAttribute('aria-activedescendant'), optionRows[0]!.id)

    await actKey(viewport, 'ArrowDown')
    const highlighted = host.querySelector<HTMLElement>('[role="option"][data-highlighted]')!
    assert.ok(highlighted && highlighted.textContent?.includes('Charlie') && highlighted.id.length > 0)
    assert.equal(listbox.getAttribute('aria-activedescendant'), highlighted.id)
    assert.equal(searchCombobox.getAttribute('aria-activedescendant'), highlighted.id)
    assert.ok(document.getElementById(highlighted.id) === highlighted)

    await actKey(viewport, 'End')
    const endOption = host.querySelector<HTMLElement>('[role="option"][data-highlighted]')!
    assert.ok(endOption && endOption.textContent?.includes('Echo'))
    assert.equal(listbox.getAttribute('aria-activedescendant'), endOption.id)

    await actKey(viewport, 'ArrowUp')
    await actKey(viewport, 'ArrowUp')
    assert.equal(listbox.getAttribute('aria-activedescendant'), highlighted.id)

    await actKey(viewport, 'Enter')
    assert.deepEqual(changes.at(-1), ['a', 'c'])

    for (const [k, init] of [
      ['ArrowDown', { ctrlKey: true }],
      ['ArrowDown', { altKey: true }],
      ['ArrowDown', { shiftKey: true }],
      ['Enter', { isComposing: true }],
    ] as const) {
      await actKey(viewport, k, init)
    }
    assert.equal(listbox.getAttribute('aria-activedescendant'), highlighted.id)
    assert.deepEqual(changes.at(-1), ['a', 'c'])

    await actType(searchCombobox, 'zzz-no-hit')
    assert.equal(listbox.getAttribute('aria-activedescendant'), null)
    assert.equal(searchCombobox.getAttribute('aria-activedescendant'), null)
    const emptyElEn = host.querySelector<HTMLElement>('.helmx-select-empty')!
    assert.ok(emptyElEn !== null)
    assert.equal(emptyElEn.textContent, 'No matching options')
    assert.equal(emptyElEn.classList.contains('text-xs'), false)

    await actRender(() => setLocale('zh-CN'))
    assert.equal(host.querySelector('.helmx-select-empty')?.textContent, '无匹配选项')

    await actKey(searchCombobox, 'Escape')
    assert.equal(searchCombobox.value, '')
  })
})

test('MultiSelect (non-inline popover): 1st Escape clears query & stays open; 2nd Escape closes popover', async () => {
  await withMountedRoot(
    e(MultiSelect, { value: [], options: FIVE_OPTIONS, onChange: () => {}, 'aria-label': 'Filter tags' }),
    async ({ host }) => {
      const trigger = host.querySelector<HTMLButtonElement>('.helmx-select-trigger')!
      assert.equal(trigger.getAttribute('aria-expanded'), 'false')
      await actClick(trigger)
      assert.equal(trigger.getAttribute('aria-expanded'), 'true')

      const searchInput = document.body.querySelector<HTMLInputElement>('.helmx-select-search input')!
      assert.ok(searchInput !== null)
      await actRender(() => searchInput.focus())
      await actType(searchInput, 'alp')
      assert.equal(searchInput.value, 'alp')

      await actKey(searchInput, 'Escape')
      assert.equal(searchInput.value, '')
      assert.equal(trigger.getAttribute('aria-expanded'), 'true')

      await actKey(searchInput, 'Escape')
      assert.equal(trigger.getAttribute('aria-expanded'), 'false')
    },
  )
})
