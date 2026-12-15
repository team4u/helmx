/**
 * builtin:json-render 交互控件行为测试（真实 esbuild 编译 bundle）：
 * bind 读写 $state、乐观更新与失败回滚、原位报错重试、在途防重、只读预览禁交互、
 * 数字预算输入、危险动作确认、CheckboxGroup 延后统一提交、Tabs/Accordion 草稿保活、visible、secret 不绑定。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'vitest'
import { fileURLToPath, pathToFileURL } from 'node:url'
import './helpers/register-happy-dom.js'
import { ensureHappyDom, resetHappyDom } from '@helmx/test-kit/dom'
import type { EvalScope } from '../src/json-render/client/evaluator.js'
import type { SpecActionOutcome, SpecRenderContext } from '../src/json-render/client/primitive-context.js'
import { isDegradedNode, normalizeSpec, type NormalizedSpecNode } from '../src/json-render/client/spec-normalize.js'
import {
  parseNumericInput, resolveCheckboxSubmitMode, resolveDangerConfirm, evalVisibleProp,
} from '../src/json-render/client/control-model.js'

ensureHappyDom()

const { CLIENT_SHARED_GLOBALS, compilePluginClientModule } = await import('@helmx/plugin-build')
const HelmxUi = await import('@helmx/ui')
const HelmxPluginClient = await import('@helmx/plugin-client')
const req = createRequire(new URL('../../plugin-client/package.json', import.meta.url))
const React = req('react') as typeof import('react')
const ReactDOMClient = req('react-dom/client') as { createRoot: (c: Element) => { render(n: import('react').ReactNode): void; unmount(): void } }

const g = globalThis as Record<string, unknown>
g[CLIENT_SHARED_GLOBALS['react']!] = React
g[CLIENT_SHARED_GLOBALS['react/jsx-runtime']!] = req('react/jsx-runtime')
g[CLIENT_SHARED_GLOBALS['@helmx/ui']!] = HelmxUi
g[CLIENT_SHARED_GLOBALS['@helmx/plugin-client']!] = HelmxPluginClient
g[CLIENT_SHARED_GLOBALS['lucide-react']!] = req('lucide-react')
g['IS_REACT_ACT_ENVIRONMENT'] = true

const clientRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../src/json-render/client')
const cacheDir = mkdtempSync(join(tmpdir(), 'helmx-jr-controls-'))
const compiled = await compilePluginClientModule('builtin:json-render', clientRoot, 'spec-primitives.tsx', cacheDir)
const modPath = join(cacheDir, 'spec-primitives.mjs')
writeFileSync(modPath, compiled.code, 'utf8')
const { SpecNodeList } = (await import(pathToFileURL(modPath).href)) as {
  SpecNodeList: React.ComponentType<{ nodes: Array<Record<string, unknown>>; ctx: Record<string, unknown> }>
}
// The real chat entry (index.tsx -> JsonCardView -> primitives) for end-to-end binding tests (#207).
const compiledIndex = await compilePluginClientModule('builtin:json-render', clientRoot, 'index.tsx', cacheDir)
const indexPath = join(cacheDir, 'index.mjs')
writeFileSync(indexPath, compiledIndex.code, 'utf8')
const { JsonRenderCodeBlock } = (await import(pathToFileURL(indexPath).href)) as {
  JsonRenderCodeBlock: React.ComponentType<{ language: string; code: string; conversationId?: number; chrome?: 'standalone' | 'embedded'; readOnlyPreview?: boolean }>
}
process.on('exit', () => { try { rmSync(cacheDir, { recursive: true, force: true }) } catch { /* ignore */ } })

const EN = 'en' as const
const ZH = 'zh-CN' as const

interface HarnessOptions {
  locale?: 'en' | 'zh-CN'
  scope?: EvalScope
  readOnly?: boolean
  state?: Record<string, unknown>
  /** Control the outcome of each dispatched action (in call order); default resolves ok. */
  outcomes?: Array<SpecActionOutcome>
}

function mount(t: { onTestFinished: (fn: () => void | Promise<void>) => void }, spec: unknown, options: HarnessOptions = {}) {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  t.onTestFinished(() => { React.act(() => root.unmount()); container.remove() })

  const dispatched: Array<{ raw: unknown; scope: EvalScope; key: string }> = []
  const stateWrites: Array<{ key: string; value: unknown }> = []
  const notices: Array<{ message: string; tone: string }> = []
  const state = { ...(options.state ?? {}) }
  let lastSpec: unknown = spec
  let rerender: (() => void) | undefined
  const pendingKeys = new Set<string>()
  const errors = new Map<string, string>()
  const lastDispatch = new Map<string, { raw: unknown; scope: EvalScope }>()
  let outcomeIdx = 0

  // The runtime injects `$state`/`$result` into the evaluation scope; mirror that so `{$state.x}` resolves.
  const baseScope: EvalScope = { $state: state, $result: {}, ...(options.scope ?? {}) }
  const ctx: SpecRenderContext = {
    scope: baseScope,
    locale: options.locale ?? EN,
    readOnly: options.readOnly === true,
    renderChildren: (children) => React.createElement(SpecNodeList, { nodes: children as Array<Record<string, unknown>>, ctx: ctx as unknown as Record<string, unknown> }),
    runAction: (raw, scope, key) => {
      // Mirror the runtime: read-only preview hard-blocks every dispatch and explains itself (#35/#19).
      if (ctx.readOnly === true) { notices.push({ message: 'Preview only: interactive actions are disabled while editing.', tone: 'info' }); return }
      dispatched.push({ raw, scope, key })
      lastDispatch.set(key, { raw, scope })
      pendingKeys.add(key); errors.delete(key)
      const outcome = options.outcomes?.[Math.min(outcomeIdx++, (options.outcomes?.length ?? 1) - 1)] ?? { ok: true }
      void Promise.resolve().then(() => { pendingKeys.delete(key); if (!outcome.ok) errors.set(key, outcome.error) })
    },
    runActionAsync: async (raw, scope, key) => {
      if (ctx.readOnly === true) { notices.push({ message: 'Preview only: interactive actions are disabled while editing.', tone: 'info' }); return { ok: false, error: 'Preview only' } }
      dispatched.push({ raw, scope, key })
      lastDispatch.set(key, { raw, scope })
      pendingKeys.add(key); errors.delete(key)
      const outcome = options.outcomes?.[Math.min(outcomeIdx++, (options.outcomes?.length ?? 1) - 1)] ?? { ok: true }
      await Promise.resolve()
      pendingKeys.delete(key)
      if (!outcome.ok) errors.set(key, outcome.error)
      rerender?.()
      return outcome
    },
    isPending: (key) => pendingKeys.has(key),
    isSucceeded: () => false,
    actionError: (key) => errors.get(key),
    clearActionError: (key) => { errors.delete(key) },
    retryAction: (key) => { const last = lastDispatch.get(key); if (last) void (ctx.runActionAsync as NonNullable<SpecRenderContext['runActionAsync']>)(last.raw, last.scope, key) },
    getState: (key) => state[key],
    // Mirror the runtime store: a bind write updates $state and re-renders the card (#35).
    setState: (key, value) => {
      if (!/^[A-Za-z_][\w-]{0,63}$/.test(key)) return false
      state[key] = value
      stateWrites.push({ key, value })
      rerender?.()
      return true
    },
    notify: (message, tone) => { notices.push({ message, tone }) },
  }
  // Specs are given in tree shorthand and normalized exactly like the card view does.
  const render = (nextSpec: unknown, nextScope?: EvalScope) => React.act(() => {
    lastSpec = nextSpec
    if (nextScope) (ctx as { scope: EvalScope }).scope = nextScope
    // Accept either a raw spec (normalized exactly once, like the card view) or an already-normalized node
    // (re-normalizing a node would run the tree-shorthand path and strip `type` as the component alias).
    const isNormalized = nextSpec !== null && typeof nextSpec === 'object' && 'children' in (nextSpec as object) && 'props' in (nextSpec as object)
    const node = isNormalized ? (nextSpec as unknown as NormalizedSpecNode) : normalizeSpec(nextSpec, options.locale ?? EN).root as NormalizedSpecNode
    root.render(React.createElement(SpecNodeList, { nodes: [node], ctx: ctx as unknown as Record<string, unknown> }))
  })
  rerender = () => render(lastSpec)
  render(spec)
  return { container, root, render, ctx, dispatched, stateWrites, notices, state }
}

const setReactInputValue = (input: HTMLInputElement | HTMLTextAreaElement, value: string): void => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')?.set?.call(input, value)
  const key = Object.keys(input).find((k) => k.startsWith('__reactProps$'))
  assert.ok(key !== undefined)
  const props = (input as unknown as Record<string, Record<string, unknown>>)[key]!
  ;(props['onChange'] as (ev: { target: Element; currentTarget: Element }) => void)({ target: input, currentTarget: input })
}

const buttonByText = (container: HTMLElement, text: string): HTMLButtonElement =>
  [...container.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim().includes(text))!

const clickConfirm = (container: HTMLElement): void => {
  const confirm = document.body.querySelector('.helmx-modal-footer button.btn-danger, .helmx-modal button.btn-danger, [role="alertdialog"] button.btn-danger') as HTMLButtonElement | null
  assert.ok(confirm !== null, 'danger confirm dialog should render a danger confirm button')
  React.act(() => confirm.click())
  void container
}

const messages = {
  required: 'Enter a number', nan: 'Not a valid number', integer: 'Must be an integer',
  min: (min: number, unit: string) => `Must be at least ${min}${unit}`, max: (max: number, unit: string) => `Must be at most ${max}${unit}`,
  step: (step: number, unit: string) => `Must be a multiple of ${step}${unit}`,
}

test('control-model 纯函数：数字预算输入、勾选提交模式、危险确认与 visible 求值', () => {
  assert.deepEqual(parseNumericInput('', { integer: true }, messages), { ok: false, reason: 'empty', message: 'Enter a number' })
  assert.deepEqual(parseNumericInput('abc', {}, messages), { ok: false, reason: 'nan', message: 'Not a valid number' })
  assert.deepEqual(parseNumericInput('2.5', { integer: true }, messages), { ok: false, reason: 'integer', message: 'Must be an integer' })
  assert.deepEqual(parseNumericInput('0.5', { min: 1, max: 10, unit: 'GB' }, messages), { ok: false, reason: 'min', message: 'Must be at least 1GB' })
  assert.deepEqual(parseNumericInput('11', { min: 1, max: 10, unit: 'GB' }, messages), { ok: false, reason: 'max', message: 'Must be at most 10GB' })
  assert.deepEqual(parseNumericInput('7', { min: 0, step: 5 }, messages), { ok: false, reason: 'step', message: 'Must be a multiple of 5' })
  assert.deepEqual(parseNumericInput('10', { min: 1, max: 10 }, messages), { ok: true, value: 10 })
  assert.deepEqual(parseNumericInput(' 4.25 ', {}, messages), { ok: true, value: 4.25 })

  assert.equal(resolveCheckboxSubmitMode(undefined), 'deferred')
  assert.equal(resolveCheckboxSubmitMode('change'), 'change')
  assert.equal(resolveCheckboxSubmitMode('other'), 'deferred')

  assert.equal(resolveDangerConfirm({ variant: 'secondary', action: { type: 'helmx:send', text: 'x' } }, 't'), undefined)
  assert.deepEqual(resolveDangerConfirm({ variant: 'danger', action: { type: 'helmx:send', text: 'x' } }, 'Confirm'), { title: 'Confirm' })
  assert.deepEqual(resolveDangerConfirm({ variant: 'primary', action: { type: 'helmx:send', text: 'x', confirm: 'Delete 3 items?' } }, 'Confirm'), { title: 'Confirm', description: 'Delete 3 items?' })
  assert.equal(resolveDangerConfirm({ variant: 'danger', action: { type: 'helmx:send', text: 'x', confirm: false } }, 'Confirm'), undefined)

  const evaluate = (expr: unknown): unknown => expr
  const vis = (raw: unknown) => evalVisibleProp(raw, {}, evaluate)
  assert.deepEqual(vis(undefined), { visible: true })
  assert.deepEqual(vis(null), { visible: true })
  assert.deepEqual(vis(true), { visible: true })
  assert.deepEqual(vis(false), { visible: false })
  assert.deepEqual(vis(0), { visible: false })
  assert.deepEqual(vis('false'), { visible: false })
  assert.deepEqual(vis('off'), { visible: false })
  assert.deepEqual(vis('show'), { visible: true })
  assert.deepEqual(vis([]), { visible: false })
  // A throwing condition object reports the failure instead of guessing (#176).
  const failed = evalVisibleProp({ op: 'nope' }, {}, evaluate, () => { throw new Error('unknown operator nope') })
  assert.equal(failed.visible, false)
  assert.equal(failed.error, 'unknown operator nope')
  const resolved = evalVisibleProp({ op: 'eq' }, {}, evaluate, () => true)
  assert.deepEqual(resolved, { visible: true })
})

test('Select bind：读写 $state、乐观更新失败回滚并原位报错可重试、在途防重', async (t) => {
  const h = mount(t, {
    component: 'Select', label: 'Mode', bind: 'mode', options: [{ label: 'A', value: 'a' }, { label: 'B', value: 'b' }, { label: 'C', value: 'c' }],
    action: { type: 'state:set', key: 'mode', value: '{$value}' },
  }, { state: { mode: 'a' }, outcomes: [{ ok: false, error: 'node offline' }, { ok: true }] })

  const trigger = () => h.container.querySelector('button.helmx-select-trigger') as HTMLButtonElement
  assert.match(trigger().textContent ?? '', /A/)

  // Radix Select opens on pointerdown (mouse) / Enter or ArrowDown (keyboard); use both so the listbox
  // is mounted in happy-dom, then pick the option.
  const pick = async (label: string): Promise<void> => {
    React.act(() => { trigger().focus() })
    React.act(() => trigger().dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: 'mouse' })))
    React.act(() => trigger().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })))
    React.act(() => trigger().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })))
    await React.act(async () => { await new Promise((r) => setTimeout(r, 20)) })
    const option = [...document.querySelectorAll('[role="option"]')].find((o) => (o.textContent ?? '').includes(label)) as HTMLElement | undefined
    assert.ok(option !== undefined, `option ${label} should be rendered`)
    React.act(() => option.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, button: 0, pointerId: 1, pointerType: 'mouse' })))
    React.act(() => option.click())
    await React.act(async () => { await new Promise((r) => setTimeout(r, 20)) })
  }
  await pick('B')

  assert.equal(h.dispatched.length, 1)
  assert.equal(h.stateWrites[0]?.key, 'mode')
  // Rolled back to the committed value and shown inline with a retry button.
  assert.equal(h.state['mode'], 'a')
  assert.match(h.container.textContent ?? '', /node offline/)
  const retry = buttonByText(h.container, 'Retry')
  assert.ok(retry !== undefined)
  React.act(() => retry.click())
  await React.act(async () => { await new Promise((r) => setTimeout(r, 10)) })
  assert.equal(h.dispatched.length, 2)
  assert.equal((h.container.textContent ?? '').includes('node offline'), false)
})

test('Switch：只读预览禁用且不发动作；secret TextInput 不绑定也不把值写进状态', (t) => {
  const h = mount(t, {
    component: 'Stack', direction: 'vertical', children: [
      { component: 'Switch', label: 'Auto', value: false, action: { type: 'helmx:send', text: 'toggle {$value}' } },
      { component: 'TextInput', label: 'Token', secret: true, bind: 'token', value: '', action: { type: 'helmx:action', actionId: 'save', input: { token: '{$value}' } } },
    ],
  }, { readOnly: true })

  const sw = h.container.querySelector('[role="switch"]') as HTMLButtonElement
  assert.equal(sw.disabled, true)
  React.act(() => sw.click())
  assert.equal(h.dispatched.length, 0)

  const input = h.container.querySelector('input[type="password"]') as HTMLInputElement
  assert.ok(input !== null, 'secret input renders as password')
  assert.equal(input.disabled, true)
  assert.match(h.container.textContent ?? '', /Read-only preview/)
})

test('CheckboxGroup：默认延后统一提交，点击 Apply 才派发一次完整选择', (t) => {
  const h = mount(t, {
    component: 'CheckboxGroup', label: 'Tags', value: [], options: [{ label: 'X', value: 'x' }, { label: 'Y', value: 'y' }],
    action: { type: 'helmx:action', actionId: 'save_tags', input: { tags: '{$value}' } },
  })
  const boxes = [...h.container.querySelectorAll('[role="checkbox"]')] as HTMLButtonElement[]
  React.act(() => boxes[0]!.click())
  React.act(() => boxes[1]!.click())
  assert.equal(h.dispatched.length, 0, 'toggling alone must not dispatch in deferred mode')
  React.act(() => buttonByText(h.container, 'Apply').click())
  assert.equal(h.dispatched.length, 1)
  assert.deepEqual((h.dispatched[0]!.scope as EvalScope).$value, ['x', 'y'])
})

test('CheckboxGroup submitOn:change：每次勾选立即派发', (t) => {
  const h = mount(t, {
    component: 'CheckboxGroup', submitOn: 'change', bind: 'tags', value: [], options: [{ label: 'X', value: 'x' }], action: { type: 'state:set', key: 'tags', value: '{$value}' },
  })
  const box = h.container.querySelector('[role="checkbox"]') as HTMLButtonElement
  React.act(() => box.click())
  assert.equal(h.dispatched.length, 1)
  assert.deepEqual(h.stateWrites[0], { key: 'tags', value: ['x'] })
})

test('危险动作：danger 变体与 confirm 文案弹 ConfirmDialog，取消不派发、确认后派发', (t) => {
  const h = mount(t, {
    component: 'Stack', direction: 'horizontal', children: [
      { component: 'Button', label: 'Delete', variant: 'danger', action: { type: 'helmx:send', text: 'delete', confirm: 'Delete 3 records?' } },
      { component: 'ActionBar', actions: [{ label: 'Purge', variant: 'danger', action: { type: 'helmx:send', text: 'purge' } }] },
    ],
  })
  React.act(() => buttonByText(h.container, 'Delete').click())
  assert.match(document.body.textContent ?? '', /Delete 3 records\?/)
  const cancel = document.body.querySelector('[role="alertdialog"] button.btn-ghost') as HTMLButtonElement | null
  assert.ok(cancel !== null)
  React.act(() => cancel.click())
  assert.equal(h.dispatched.length, 0)
  React.act(() => buttonByText(h.container, 'Delete').click())
  clickConfirm(h.container)
  assert.equal(h.dispatched.length, 1)
  React.act(() => buttonByText(h.container, 'Purge').click())
  clickConfirm(h.container)
  assert.equal(h.dispatched.length, 2)
})

test('数字预算输入：越界/非整数/步进原位报错不派发，合法时以数字类型派发；中英文案', async (t) => {
  const h = mount(t, {
    component: 'TextInput', label: 'Budget', inputType: 'number', min: 1, max: 10, step: 1, unit: 'GB', value: '', action: { type: 'helmx:action', actionId: 'budget', input: { gb: '{$value}' } },
  })
  const input = h.container.querySelector('input') as HTMLInputElement
  assert.equal(input.getAttribute('min'), '1')
  assert.equal(input.getAttribute('max'), '10')
  assert.match(h.container.textContent ?? '', /GB/)

  React.act(() => { setReactInputValue(input, '11'); })
  React.act(() => buttonByText(h.container, 'Submit').click())
  assert.equal(h.dispatched.length, 0)
  assert.match(h.container.textContent ?? '', /Must be at most 10GB/)

  React.act(() => { setReactInputValue(input, '2.5'); })
  React.act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  assert.equal(h.dispatched.length, 0)
  assert.match(h.container.textContent ?? '', /Must be an integer|multiple/)

  React.act(() => { setReactInputValue(input, '4'); })
  React.act(() => input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })))
  assert.equal(h.dispatched.length, 1)
  assert.strictEqual((h.dispatched[0]!.scope as EvalScope).$value, 4)
  await React.act(async () => { await new Promise((r) => setTimeout(r, 5)) })

  const zh = mount(t, { component: 'TextInput', inputType: 'number', min: 1, max: 5, unit: 'GB', value: '', action: { type: 'helmx:send', text: 'go' } }, { locale: ZH })
  const zhInput = zh.container.querySelector('input[type="number"]') as HTMLInputElement
  React.act(() => { setReactInputValue(zhInput, '9'); })
  React.act(() => buttonByText(zh.container, '提交').click())
  assert.match(zh.container.textContent ?? '', /不能大于 5GB/)
})

test('visible：false 隐藏整个子树，绑定表达式切换后重新出现且草稿保留', (t) => {
  const h = mount(t, {
    component: 'Stack', children: [
      { component: 'TextInput', label: 'Note', value: '', visible: '{$data.show}' },
      { component: 'Text', text: 'always' },
    ],
  }, { scope: { $data: { show: false } } })
  assert.equal((h.container.textContent ?? '').includes('always'), true)
  assert.equal(h.container.querySelector('input') === null, true)

  h.render({
    component: 'Stack', children: [
      { component: 'TextInput', label: 'Note', value: '', visible: '{$data.show}' },
      { component: 'Text', text: 'always' },
    ],
  }, { $data: { show: true } })
  const input = h.container.querySelector('input') as HTMLInputElement
  assert.ok(input !== null)
  React.act(() => { setReactInputValue(input, 'draft-1') })
  h.render({
    component: 'Stack', children: [
      { component: 'TextInput', label: 'Note', value: '', visible: '{$data.show}' },
      { component: 'Text', text: 'always' },
    ],
  }, { $data: { show: true, tick: 1 } })
  assert.equal((h.container.querySelector('input') as HTMLInputElement).value, 'draft-1')
})

test('Tabs 仅保活已访问子树：未访问面板不挂载，隐藏面板 inert，切回后草稿仍在', (t) => {
  const h = mount(t, {
    component: 'Tabs', tabs: [
      { id: 'a', label: 'A', children: [{ component: 'TextInput', label: 'A note', value: '' }] },
      { id: 'b', label: 'B', children: [{ component: 'Text', text: 'b-only' }] },
      { id: 'c', label: 'C', children: [{ component: 'Text', text: 'c-only' }] },
    ],
  })
  assert.equal(h.container.querySelectorAll('[role="tabpanel"]').length, 1, 'only the active tab is mounted initially')
  const inputA = h.container.querySelector('input') as HTMLInputElement
  React.act(() => { setReactInputValue(inputA, 'keep-me') })

  const triggers = [...h.container.querySelectorAll('[role="tab"]')] as HTMLButtonElement[]
  const clickTab = (idx: number) => React.act(() => { triggers[idx]!.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })); triggers[idx]!.click() })
  clickTab(1)
  assert.match(h.container.textContent ?? '', /b-only/)
  assert.equal(h.container.querySelectorAll('[role="tabpanel"]').length, 2, 'visiting B mounts B and keeps A')
  const panelA = h.container.querySelector('#a-panel') as HTMLDivElement
  assert.equal(panelA.hidden, true)
  assert.equal(panelA.hasAttribute('inert'), true)
  assert.equal((h.container.textContent ?? '').includes('c-only'), false, 'unvisited tab stays unmounted')

  clickTab(0)
  assert.equal((h.container.querySelector('#a-panel input') as HTMLInputElement).value, 'keep-me')
})

test('Accordion：关闭后子树保活且 inert，重新展开草稿保留；非法 bind 显示局部诊断并保留兄弟节点', (t) => {
  const h = mount(t, {
    component: 'Stack', children: [
      { component: 'Accordion', title: 'More', children: [{ component: 'TextInput', label: 'Inside', value: '' }] },
      { component: 'TextInput', label: 'Bad bind', bind: '__proto__', value: '' },
      { component: 'Text', text: 'sibling' },
    ],
  })
  const trigger = h.container.querySelector('.jr-accordion-trigger') as HTMLButtonElement
  const input = h.container.querySelector('.jr-accordion-body input') as HTMLInputElement
  React.act(() => { setReactInputValue(input, 'draft') })
  React.act(() => trigger.click())
  const body = h.container.querySelector('.jr-accordion-body') as HTMLDivElement
  assert.equal(body.hidden, true)
  assert.equal(body.hasAttribute('inert'), true)
  React.act(() => trigger.click())
  assert.equal((h.container.querySelector('.jr-accordion-body input') as HTMLInputElement).value, 'draft')

  // An illegal bind is caught by the shared validator at render time and degraded locally (#118): the
  // diagnostic names the offending path and the sibling survives.
  assert.match(h.container.textContent ?? '', /bind "__proto__"/)
  assert.match(h.container.textContent ?? '', /\/children\/1\/bind/)
  assert.match(h.container.textContent ?? '', /sibling/)
})

test('局部诊断：抛错组件只降级自身，兄弟节点继续渲染；未知组件保持原提示', (t) => {
  const h = mount(t, {
    component: 'Stack', children: [
      { component: 'constructor' },
      { component: 'Text', text: 'after-crash' },
    ],
  })
  assert.match(h.container.textContent ?? '', /Unregistered component: constructor/)
  assert.match(h.container.textContent ?? '', /after-crash/)
})

test('SchemaForm：只读预览禁用提交；bind 把校验后的 payload 写入 $state；动作失败原位报错可重试；density 类生效', async (t) => {
  const spec = {
    component: 'SchemaForm', title: 'Deploy', bind: 'deploy',
    schema: { type: 'object', required: ['env'], properties: { env: { type: 'string', title: 'Env', default: 'prod' }, retries: { type: 'integer', title: 'Retries', default: 2 } } },
    action: { type: 'helmx:action', actionId: 'deploy', input: { args: '{$form}' } },
  }
  const ro = mount(t, spec, { readOnly: true })
  const roSubmit = ro.container.querySelector('button[type="submit"]') as HTMLButtonElement
  // UI gate (#148): fields and the submit button are explicitly disabled under read-only.
  assert.equal((ro.container.querySelector('input') as HTMLInputElement | null)?.disabled, true)
  assert.equal(roSubmit.disabled, true, 'UI: the submit button is explicitly disabled under read-only')
  React.act(() => roSubmit.click())
  assert.equal(ro.dispatched.length, 0)
  assert.match(ro.container.textContent ?? '', /Read-only preview/)
  // Runtime gate (defence in depth): the context refuses a direct dispatch even when the UI is bypassed.
  React.act(() => { ro.ctx.runAction({ type: 'helmx:action', actionId: 'deploy', input: {} }, ro.ctx.scope, 'ro-bypass') })
  assert.equal(ro.dispatched.length, 0, 'runtime: direct dispatch under read-only is refused')

  const h = mount(t, spec, { outcomes: [{ ok: false, error: 'cluster unreachable' }, { ok: true }] })
  const submit = h.container.querySelector('button[type="submit"]') as HTMLButtonElement
  React.act(() => submit.click())
  await React.act(async () => { await new Promise((r) => setTimeout(r, 10)) })
  assert.equal(h.dispatched.length, 1)
  assert.deepEqual(h.stateWrites[0], { key: 'deploy', value: { env: 'prod', retries: 2 } })
  assert.match(h.container.textContent ?? '', /cluster unreachable/)
  React.act(() => buttonByText(h.container, 'Retry').click())
  await React.act(async () => { await new Promise((r) => setTimeout(r, 10)) })
  assert.equal(h.dispatched.length, 2)
  assert.equal((h.container.textContent ?? '').includes('cluster unreachable'), false)

  const dense = mount(t, { component: 'Card', density: 'compact', children: [{ component: 'MetricGrid', children: [{ component: 'MetricCard', label: 'A', value: 1 }] }] })
  assert.ok(dense.container.querySelector('.helmx-card.jr-density-compact') !== null)
  assert.ok(dense.container.querySelector('.jr-metric-grid') !== null)
})

test('局部降级：校验器把非法子节点替换为 __degraded__ 并原位显示原因，兄弟正常，不提示未注册组件', (t) => {
  const h = mount(t, {
    component: 'Stack', children: [
      { component: 'Text', text: 'before' },
      { component: 'Button', label: 'NoId', action: { type: 'helmx:action' } },
      { component: 'Text', text: 'after' },
    ],
  })
  const text = h.container.textContent ?? ''
  assert.match(text, /before/)
  assert.match(text, /after/)
  assert.match(text, /actionId/, 'the degraded child shows the validator reason verbatim')
  assert.equal(text.includes('Unregistered component: __degraded__'), false, 'the sentinel is rendered as a diagnostic, not as an unknown component')
  assert.equal(h.container.querySelector('button') === null, true, 'the invalid control never renders as an actionable button')
  assert.ok(h.container.querySelector('.callout.callout-warn[role="status"], [role="status"] .callout.callout-warn') !== null)
})

test('secret 失败不保留可回放作用域（#87）：重试用当前草稿显式重提，编辑即清错且不写状态', async (t) => {
  const h = mount(t, {
    component: 'TextInput', label: 'Token', secret: true, value: '', action: { type: 'helmx:action', actionId: 'save', input: { token: '{$value}' } },
  }, { outcomes: [{ ok: false, error: 'rejected' }, { ok: false, error: 'rejected again' }, { ok: true }] })
  const input = h.container.querySelector('input[type="password"]') as HTMLInputElement

  React.act(() => { setReactInputValue(input, 'first-value') })
  React.act(() => buttonByText(h.container, 'Submit').click())
  await React.act(async () => { await new Promise((r) => setTimeout(r, 10)) })
  assert.equal(h.dispatched.length, 1)
  const first = h.dispatched[0]!.scope as EvalScope
  assert.equal(first.$value, 'first-value')
  assert.equal(first['$secret'], true, 'the dispatch is flagged secret for the runtime')

  // Retry from the inline error: it re-submits the current draft (still first-value), never a stored scope.
  React.act(() => buttonByText(h.container, 'Retry').click())
  await React.act(async () => { await new Promise((r) => setTimeout(r, 10)) })
  assert.equal(h.dispatched.length, 2)
  const second = h.dispatched[1]!.scope as EvalScope
  assert.equal(second.$value, 'first-value')
  assert.equal(second['$secret'], true)

  // Editing clears the inline error (no stale Retry button) and a fresh submit carries the new value.
  React.act(() => { setReactInputValue(input, 'second-value') })
  assert.equal((h.container.textContent ?? '').includes('rejected again'), false, 'editing clears the inline error')
  React.act(() => buttonByText(h.container, 'Submit').click())
  await React.act(async () => { await new Promise((r) => setTimeout(r, 10)) })
  assert.equal(h.dispatched.length, 3)
  assert.equal((h.dispatched[2]!.scope as EvalScope).$value, 'second-value')
  // A secret value is never written to bound state.
  assert.equal(h.stateWrites.length, 0)
})

test('联动：bind 写入 $state → visible 条件对象实际求值 → 指标卡预算运算实际渲染（共享 evaluator，非仅 validate 通过）', async (t) => {
  const h = mount(t, {
    component: 'Stack', children: [
      // A bound switch drives $state.mode.
      { component: 'Switch', label: 'Advanced', bind: 'mode', value: false, action: { type: 'state:set', key: 'mode', value: '{$value}' } },
      // `visible` uses a *condition object* (the same shape validate_spec accepts), not a bare path string.
      { component: 'MetricCard', label: 'Budget left', value: { op: 'sub', args: [{ $ref: '$data.budget' }, { $ref: '$data.spent' }] }, format: 'integer', suffix: ' GB',
        visible: { op: 'eq', left: { $ref: '$state.mode' }, right: true } },
      { component: 'Text', text: 'always-visible' },
    ],
  }, { scope: { $data: { budget: 100, spent: 35 } }, state: { mode: false } })

  // Initially the condition is false -> the metric is hidden (its subtree is not rendered at all).
  assert.equal((h.container.textContent ?? '').includes('Budget left'), false, 'condition object false hides the card')
  assert.match(h.container.textContent ?? '', /always-visible/)

  // Flip the bound switch: the runtime writes $state.mode, the condition re-evaluates, the card appears.
  const sw = h.container.querySelector('[role="switch"]') as HTMLButtonElement
  React.act(() => sw.click())
  await React.act(async () => { await new Promise((r) => setTimeout(r, 10)) })
  assert.equal(h.stateWrites[0]?.key, 'mode')
  assert.equal(h.stateWrites[0]?.value, true)
  assert.match(h.container.textContent ?? '', /Budget left/)
  // The arithmetic object actually renders through the shared evaluator (100 - 35 = 65), formatted as an integer.
  assert.match(h.container.textContent ?? '', /65\s*GB/)
  assert.equal((h.container.textContent ?? '').includes('[object Object]'), false, 'the arithmetic object is never printed raw')
})

test('visible：条件求值失败改为局部诊断并保留兄弟（#176），不发通知、不展示本应隐藏的节点', (t) => {
  const h = mount(t, {
    component: 'Stack', children: [
      { component: 'Button', label: 'Hidden Action', action: { type: 'helmx:send', text: 'x' }, visible: { op: 'not-a-real-op', left: 1 } },
      { component: 'Text', text: 'sibling' },
    ],
  })
  const text = h.container.textContent ?? ''
  assert.equal(text.includes('Hidden Action'), false, 'a node whose predicate failed is not rendered as an actionable control')
  assert.match(text, /Invalid visible condition|visible 条件无效/, 'the failure is explained in place')
  assert.match(text, /not-a-real-op/, 'the diagnostic names the offending operator')
  assert.match(text, /sibling/, 'valid siblings keep rendering')
  assert.ok(h.container.querySelector('[role="status"]') !== null, 'the diagnostic is a status region')
  assert.equal(h.notices.length, 0, 'diagnostics are rendered in place, never notify-ed (no repeated notifications per render)')
  // A well-formed predicate that evaluates false still hides silently (that is the intent, not an error).
  const ok = mount(t, {
    component: 'Stack', children: [
      { component: 'Text', text: 'gated', visible: { op: 'eq', left: { $ref: '$state.on' }, right: true } },
      { component: 'Text', text: 'kept' },
    ],
  }, { state: { on: false } })
  assert.equal((ok.container.textContent ?? '').includes('gated'), false)
  assert.match(ok.container.textContent ?? '', /kept/)
  assert.equal(ok.notices.length, 0)
})

test('MetricCard：format/decimals/prefix/suffix 走共享格式化（与宿主同一舍入），纯值仍用 formatSpecText', (t) => {
  const h = mount(t, {
    component: 'MetricGrid', children: [
      { component: 'MetricCard', label: 'Ratio', value: 0.4269, format: 'percent', decimals: 1 },
      { component: 'MetricCard', label: 'Cost', value: 1234.5, format: 'currency', prefix: '约 ' },
      { component: 'MetricCard', label: 'Plain', value: 'raw-text' },
    ],
  }, { locale: EN })
  const text = h.container.textContent ?? ''
  assert.match(text, /42\.7%/, 'percent input is a fraction, rounded to 1 decimal')
  assert.match(text, /约 \$1,234\.50|约 \$1,234\.5/, 'currency follows the host locale and keeps the prefix')
  assert.match(text, /raw-text/, 'no format -> formatSpecText passthrough')
  assert.equal(text.includes('NaN'), false)
})

test('TextInput 与契约对齐：inputType 仅 text|number，password 显式报错，未知类型不静默降级', (t) => {
  // `inputType` is the only spelling (#219): `type` is the component-name alias, and the shared contract
  // diagnoses a `type` that clashes with an explicit `component`, so this primitive offers no `type` fallback.
  const num = mount(t, { component: 'TextInput', inputType: 'number', min: 1, max: 5, value: '' }, {})
  assert.equal((num.container.querySelector('input') as HTMLInputElement).type, 'number', 'inputType:number renders a numeric input')

  const plain = mount(t, { component: 'TextInput', value: '' }, {})
  assert.equal((plain.container.querySelector('input') as HTMLInputElement).type, 'text', 'omitted inputType defaults to text')

  // `password` is NOT an input type (#176): a password is declared with `secret: true`. It must be rejected
  // explicitly rather than silently rendered as plaintext (AGENTS §3).
  const pw = mount(t, { component: 'TextInput', inputType: 'password', value: '', action: { type: 'helmx:action', actionId: 'save', input: { v: '{$value}' } } }, {})
  assert.match(pw.container.textContent ?? '', /Unsupported input type/)
  assert.match(pw.container.textContent ?? '', /secret: true/, 'the diagnostic points at the supported spelling')
  assert.equal(pw.container.querySelector('input') === null, true, 'no plaintext input is rendered for inputType:password')
  assert.equal(pw.dispatched.length, 0)

  // Any other unsupported value behaves the same way.
  const bad = mount(t, { component: 'TextInput', inputType: 'color', value: '' }, {})
  assert.match(bad.container.textContent ?? '', /Unsupported input type/)
  assert.match(bad.container.textContent ?? '', /color/)
  assert.equal(bad.container.querySelector('input') === null, true, 'no plaintext input is rendered for an unsupported type')

  // #229/#271: `type` is ONLY the component-name alias — a clashing value (even `number`) is rejected by the
  // shared contract with guidance towards `inputType`, and the flat form's `props.type` is rejected the same
  // way (no migration mapping, no silent text coercion). The primitive reads no `type` at all, so both shapes
  // degrade before any input could render.
  const treeClash = normalizeSpec({ component: 'TextInput', type: 'number', value: '' }, EN)
  assert.equal(treeClash.degraded, true, 'tree type clashing with component degrades the root')
  assert.equal(treeClash.root!.component, '__degraded__')
  assert.match(String(treeClash.root!.props['reason']), /inputType/, 'the diagnostic points at inputType')

  const flatClash = normalizeSpec({ root: 'n', elements: { n: { type: 'TextInput', props: { type: 'number', value: '' } } } }, EN)
  assert.equal(flatClash.degraded, true, 'flat props.type is rejected too (no compatibility mapping)')
  assert.match(String(flatClash.root!.props['reason']), /inputType|secret/)

  // The component-name alias still works when it does not clash (this is what keeps the shorthand usable).
  const aliasOnly = normalizeSpec({ type: 'TextInput', value: '' }, EN)
  assert.equal(aliasOnly.degraded, false, 'a standalone type is a legal component alias')
  assert.equal(aliasOnly.root!.component, 'TextInput')

  // Per-control `disabled` / `readOnly` (declared in the contract) disable the input itself.
  const dis = mount(t, { component: 'Stack', children: [
    { component: 'TextInput', label: 'Locked', value: '', disabled: true },
    { component: 'TextInput', label: 'Ro', value: '', readOnly: true },
  ] }, {})
  const inputs = [...dis.container.querySelectorAll('input')] as HTMLInputElement[]
  assert.equal(inputs[0]!.disabled, true, 'disabled:true disables the input')
  assert.equal(inputs[1]!.disabled, true, 'readOnly:true disables the input')
})

test('端到端（真实 index.tsx）：图表点击 state:set 联动表格 filter，异常 visible 的动作按钮不可执行', async (t) => {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = ReactDOMClient.createRoot(container)
  t.onTestFinished(() => { React.act(() => root.unmount()); container.remove() })
  const dispatched: Array<{ raw: unknown; scope: EvalScope }> = []
  const port = {
    getAuthenticated: () => true, subscribeAuthenticated: () => () => {},
    getTheme: () => 'light' as const, getLocale: () => 'en' as const, subscribePrefs: () => () => {},
    invokePluginAction: async (pluginId: string, actionId: string, input: unknown, cid?: number) => { dispatched.push({ raw: { pluginId, actionId, input, cid }, scope: {} }); return { ok: true } },
    submitConversationInput: async () => {},
    notify: () => {},
  } as unknown as Parameters<typeof HelmxPluginClient.createPluginClientContext>[0]
  const pluginCtx = HelmxPluginClient.createPluginClientContext(port, 'builtin:json-render', 19)

  const render = (code: string) => React.act(async () => {
    root.render(React.createElement(
      HelmxPluginClient.PluginClientHostContext.Provider, { value: port },
      React.createElement(HelmxPluginClient.PluginClientContext.Provider, { value: pluginCtx },
        React.createElement(JsonRenderCodeBlock, { language: 'ui', code, conversationId: 19 }),
      ),
    ))
  })

  const rows = [
    { region: 'west', amount: 10 },
    { region: 'east', amount: 20 },
  ]
  await render(JSON.stringify({
    component: 'Stack', state: { region: 'all' }, children: [
      // Clicking a bar writes $state.region via the runtime's local `state:set` directive.
      { component: 'BarChart', title: 'By region', data: rows, x: 'region', series: [{ field: 'amount', label: 'Amount' }],
        onSelect: { type: 'state:set', key: 'region', value: '{$category}' } },
      // The table reads that state through the external filter (#23), so the two stay linked.
      { component: 'KeyValueList', items: [{ key: '/$state/region', label: 'region=' }] },
      { component: 'Table', columns: [{ key: 'region', label: 'Region' }, { key: 'amount', label: 'Amount' }], rows,
        filter: { field: 'region', value: '{$state.region}', allValue: 'all' } },
      // A node whose `visible` predicate cannot be evaluated must not be executable (#176).
      { component: 'Button', label: 'Broken Gate', action: { type: 'helmx:send', text: 'must never run' }, visible: { op: 'nope', left: 1 } },
    ],
  }))

  // Before any click the table shows both rows (allValue disables the filter).
  assert.match(container.textContent ?? '', /west/)
  assert.match(container.textContent ?? '', /east/)

  // Click the "west" bar: the chart's onSelect writes $state.region, the table re-filters in place.
  // Chart hit targets are `<button class="jr-chart-hit" data-jr-index>` in data order, so index 0 is "west".
  const hits = [...container.querySelectorAll('.jr-chart-hit')] as HTMLButtonElement[]
  assert.ok(hits.length >= 2, `the chart exposes clickable data items (got ${hits.length})`)
  const westHit = hits[0]!
  React.act(() => westHit.click())
  await React.act(async () => { await new Promise((r) => setTimeout(r, 20)) })
  // The bound state is now 'west' (rendered by the KeyValueList), and the table's external filter followed it:
  // only the matching row survives. (The chart's own a11y data table still lists every category by design.)
  assert.match(container.textContent ?? '', /region=west/, 'the chart click wrote $state.region')
  const tableEl = container.querySelector('.jr-table, table.helmx-table') as HTMLTableElement | null
  assert.ok(tableEl !== null, 'the real Table renders')
  const tableText = tableEl.textContent ?? ''
  assert.match(tableText, /west/, 'the matching row is still shown')
  assert.equal(tableText.includes('east'), false, 'the table dropped the row that no longer matches the bound category')

  // The broken-gated action is degraded to a diagnostic and never rendered as an executable button.
  const cardText = container.textContent ?? ''
  assert.equal(cardText.includes('Broken Gate'), false, 'a node with an unevaluable visible predicate is not rendered as a control')
  assert.match(cardText, /Invalid visible condition/, 'the failure is explained in place')
  assert.equal(dispatched.filter((d) => JSON.stringify(d.raw).includes('must never run')).length, 0, 'its action never dispatches')
})

test('Table 展开区：fields 形态只展示字段（#229），children 形态纯展示且动作按钮禁用', (t) => {
  // #229: `expandable` has two distinct shapes — `{fields:[{key,label?}]}` (plain key/value) and
  // `{children:[display nodes]}` (never `render`).
  const fields = mount(t, {
    component: 'Table', columns: [{ key: 'name', label: 'Name' }], rows: [{ name: 'r1', region: 'west', cost: 12 }],
    expandable: { fields: [{ key: 'region', label: 'Region' }, { key: 'cost' }] },
  })
  const fToggle = fields.container.querySelector('[aria-expanded]') as HTMLButtonElement | null
  assert.ok(fToggle !== null, 'the fields form exposes an expand toggle')
  React.act(() => fToggle!.click())
  const fText = fields.container.textContent ?? ''
  assert.match(fText, /Region/, 'the declared field label is shown')
  assert.match(fText, /west/, 'the row value is shown')
  assert.match(fText, /12/, 'an unlabelled field falls back to its key/value')
  assert.equal(fields.container.querySelector('.jr-expand-panel button, .jr-expanded button') === null, true, 'fields form renders no action button')
})

test('Table 展开区纯展示：展开子树内的动作按钮一律禁用，点击不派发（#223/#30）', (t) => {
  const h = mount(t, {
    component: 'Table',
    columns: [{ key: 'name', label: 'Name' }],
    rows: [{ name: 'r1', extra: 'detail' }],
    expandable: {
      children: [
        { component: 'Text', text: 'expanded detail' },
        // A smuggled action inside the expansion subtree must be display-only (#30: 展开区只展示).
        { component: 'Button', label: 'Expand Action', action: { type: 'helmx:send', text: 'from-expanded' } },
      ],
    },
  })
  const toggle = h.container.querySelector('[aria-expanded]') as HTMLButtonElement | null
  assert.ok(toggle !== null, 'the row exposes an expand toggle')
  React.act(() => toggle!.click())
  const text = h.container.textContent ?? ''
  assert.match(text, /expanded detail/, 'the expansion subtree renders')
  const expanded = buttonByText(h.container, 'Expand Action')
  assert.ok(expanded !== undefined, 'the smuggled button still renders (display-only)')
  assert.equal(expanded.disabled, true, 'but it is disabled inside the expansion area')
  React.act(() => expanded.click())
  assert.equal(h.dispatched.length, 0, 'a disabled expansion-area action never dispatches')
})

test('描述符层 confirm 门控（#292）：无 variant:danger 时 Button/ActionBar 仅靠顶层 confirm 也弹确认框', (t) => {
  const h = mount(t, {
    component: 'Stack', direction: 'horizontal', children: [
      // No `variant: 'danger'` at all — the user-declared descriptor-level `confirm` is the only gate.
      { component: 'Button', label: 'Publish', confirm: 'Publish to production?', action: { type: 'helmx:send', text: 'publish' } },
      { component: 'ActionBar', actions: [
        { label: 'Purge Cache', confirm: 'Purge the whole cache?', action: { type: 'helmx:send', text: 'purge' } },
        // An explicit `confirm: false` turns the gate off even for a danger variant.
        { label: 'Force', variant: 'danger', confirm: false, action: { type: 'helmx:send', text: 'force' } },
      ] },
    ],
  })

  // Button: the declared copy is shown, cancel dispatches nothing, confirm dispatches.
  React.act(() => buttonByText(h.container, 'Publish').click())
  assert.match(document.body.textContent ?? '', /Publish to production\?/, 'the descriptor-level copy is the dialog description')
  assert.equal(h.dispatched.length, 0, 'nothing dispatches before confirmation')
  const cancel = document.body.querySelector('[role="alertdialog"] button.btn-ghost') as HTMLButtonElement | null
  assert.ok(cancel !== null)
  React.act(() => cancel.click())
  assert.equal(h.dispatched.length, 0, 'cancel dispatches nothing')
  React.act(() => buttonByText(h.container, 'Publish').click())
  clickConfirm(h.container)
  assert.equal(h.dispatched.length, 1, 'confirm dispatches')

  // ActionBar item: same gate via `actions[].confirm`.
  React.act(() => buttonByText(h.container, 'Purge Cache').click())
  assert.match(document.body.textContent ?? '', /Purge the whole cache\?/)
  assert.equal(h.dispatched.length, 1)
  clickConfirm(h.container)
  assert.equal(h.dispatched.length, 2)

  // `confirm: false` on a danger variant dispatches immediately with no dialog.
  React.act(() => buttonByText(h.container, 'Force').click())
  assert.equal(h.dispatched.length, 3, 'confirm:false disables the gate even for variant:danger')
  assert.equal(document.body.querySelector('[role="alertdialog"]') === null, true, 'no dialog for confirm:false')
})

test('tearDown: happy-dom reset', () => { resetHappyDom() })
