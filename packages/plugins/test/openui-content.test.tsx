import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import * as React from 'react'
import { afterEach, test } from 'vitest'
import { createReactDomHarness, ensureHappyDom, mustQuery, resetHappyDom } from '@helmx/test-kit/dom'
import { contentSchemas } from '../src/openui/content-contract.js'
import { Content, type ContentProps } from '../src/openui/client/content.tsx'

ensureHappyDom()
const dom = createReactDomHarness({ react: React, act: fn => React.act(fn), loadCreateRoot: async () => (await import('react-dom/client')).createRoot })
afterEach(() => resetHappyDom())

const options = [
  { label: '使用原工作目录', value: 'shared', description: '适合讨论' },
  { label: '使用独立 Worktree', value: 'isolated', description: '并行开发', badge: '推荐', tone: 'ok' },
]

function content(name: ContentProps['name'], props: ContentProps['props'], overrides: Partial<ContentProps> = {}) {
  return <Content name={name} props={props} readOnly={false} render={children => children as React.ReactNode}
    setValue={() => assert.fail('Unexpected write')} {...overrides} />
}

test('OpenUI content keeps positional argument order and limits layout options to Stack settings', () => {
  for (const schema of Object.values(contentSchemas)) assert.ok(schema.description)
  assert.deepEqual(Object.keys(contentSchemas.Card.shape), ['children', 'title'])
  assert.deepEqual(Object.keys(contentSchemas.ChoiceGroup.shape), ['options', 'value', 'multiple'])
  assert.deepEqual(Object.keys(contentSchemas.ListItem.shape), ['title', 'description', 'iconName', 'badgeText', 'tone'])
  assert.deepEqual(Object.keys(contentSchemas.Accordion.shape), ['children', 'title', 'defaultOpen'])
  const config = { gap: 'lg', align: 'center', justify: 'between', grow: true, wrap: true }
  for (const schema of [contentSchemas.Row, contentSchemas.Column]) {
    assert.ok(schema.safeParse({ children: [], config }).success)
    assert.ok(!schema.safeParse({ children: [], config: { ...config, style: { color: 'red' } } }).success)
    assert.ok(!schema.safeParse({ children: [], config: { gap: '100vw' } }).success)
  }
  assert.ok(!contentSchemas.Grid.safeParse({ children: [], columns: 1.5 }).success)
  assert.ok(!contentSchemas.Tabs.safeParse({ tabs: [] }).success)
  assert.ok(!contentSchemas.ChoiceGroup.safeParse({ options, value: 'shared', multiple: true }).success)
  assert.ok(!contentSchemas.ChoiceGroup.safeParse({ options: [options[0], options[0]], value: [] }).success)
})

test('OpenUI named icons render real glyphs, and invalid names identify the offending icon', async () => {
  const icons = contentSchemas.Icon.shape.name.options
  const children = icons.map(name => <React.Fragment key={name}>{content('Icon', { name })}</React.Fragment>)
  await dom.withMountedRoot(content('Row', { children }), async ({ container }) => {
    assert.equal(container.querySelectorAll('svg').length, icons.length)
    assert.ok(container.querySelector('svg.lucide-map'))
    assert.ok(!container.querySelector('svg.lucide-circle'))
  })
  assert.throws(() => contentSchemas.Icon.parse({ name: 'not-an-icon' }), /Unknown OpenUI icon.*not-an-icon/)
  assert.throws(() => contentSchemas.ListItem.parse({ title: '任务', iconName: 'unknown' }), /Unknown OpenUI icon/)
  assert.throws(() => contentSchemas.Tile.parse({ title: '任务', description: '', iconName: 'unknown' }), /Unknown OpenUI icon/)
})

test('OpenUI cards render evaluated child slots, list details, badges and grid tiles', async () => {
  const slots: Record<string, React.ReactNode> = {
    list: content('ListItem', { title: '项目规划与协调', description: '架构方向与决策', iconName: 'star', badgeText: '主会话', tone: 'accent' }),
    grid: content('Grid', { columns: 2, children: content('Tile', { title: '直接回答', description: '简单问题', iconName: 'message-circle' }) }),
  }
  const children = ['list', 'grid']
  const card = content('Card', { title: 'Helmx', children }, { render: slot => {
    assert.ok(slot === children)
    return children.map(key => <React.Fragment key={key}>{slots[key]}</React.Fragment>)
  } })
  await dom.withMountedRoot(card, async ({ container }) => {
    assert.equal(container.textContent, 'Helmx项目规划与协调架构方向与决策主会话直接回答简单问题')
    assert.equal(container.querySelectorAll('svg').length, 2)
  })
})

test('OpenUI radio choices share a group only within one instance and keep recommendations independent of selection', async () => {
  const writes: unknown[] = []
  const choices = (value: string, readOnly = false) => content('ChoiceGroup', { options, value }, { readOnly, setValue: next => writes.push(next) })
  const view = (value: string) => <>{choices(value)}{choices('isolated', true)}</>
  await dom.withMountedRoot(view('isolated'), async ({ container, rerender }) => {
    const radios = container.querySelectorAll<HTMLInputElement>('input[type=radio]')
    assert.equal(radios.length, 4)
    assert.equal(radios[0]!.name, radios[1]!.name)
    assert.notEqual(radios[0]!.name, radios[2]!.name)
    assert.ok(radios[1]!.checked && radios[3]!.checked && radios[2]!.disabled)
    await dom.actClick(radios[0])
    await rerender(view('shared'))
    assert.ok(radios[0]!.checked && !radios[1]!.checked && radios[3]!.checked)
    assert.ok(radios[1]!.closest('label')?.textContent?.includes('推荐'))
    await dom.actClick(radios[2])
    assert.deepEqual(writes, ['shared'])
  })
})

test('OpenUI checklist updates are immutable and read-only previews cannot write', async () => {
  const writes: unknown[] = []
  const choices = (value: readonly string[], readOnly = false) => content('ChoiceGroup', { options, value, multiple: true }, {
    readOnly, setValue: next => writes.push(next),
  })
  await dom.withMountedRoot(choices(Object.freeze(['shared', 'isolated'])), async ({ container, rerender }) => {
    const first = mustQuery<HTMLButtonElement>(container, '[role=checkbox]')
    assert.equal(first.getAttribute('aria-checked'), 'true')
    await dom.actClick(first)
    await rerender(choices(['isolated']))
    assert.equal(first.getAttribute('aria-checked'), 'false')
    await dom.actClick(first)
    await rerender(choices([], true))
    assert.ok(first.disabled)
    await dom.actClick(first)
    assert.deepEqual(writes, [['isolated'], ['isolated', 'shared']])
  })
})

test('OpenUI tabs and accordions stay navigable in read-only previews without changing bound values', async () => {
  const tabs = [
    { label: '待验收', children: content('Accordion', { title: '项目搜索优化', children: '移动端' }, { readOnly: true }) },
    { label: '进行中', children: content('Accordion', { title: '侧栏重构', children: '前端角色', defaultOpen: true }, { readOnly: true }) },
  ]
  await dom.withMountedRoot(content('Tabs', { tabs }, { readOnly: true }), async ({ container }) => {
    const toggle = mustQuery(container, '[aria-expanded]')
    assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    await dom.actClick(toggle)
    assert.equal(toggle.getAttribute('aria-expanded'), 'true')
    assert.ok(container.textContent?.includes('移动端'))
    await dom.actClick(container.querySelectorAll<HTMLElement>('[role=tab]')[1])
    assert.equal(mustQuery(container, '[role=tabpanel]:not([hidden])').textContent, '侧栏重构前端角色')
  })
})
