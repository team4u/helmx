/**
 * 共享 happy-dom 测试宿主原语：
 * - 不静态引入 @helmx/plugin-client / Radix / react-dom/client，确保需要交互展开 Radix 浮层
 *   的测试可在调用 ensureHappyDom() 后再动态 import 相关模块；
 * - 复用 `@helmx/test-kit/dom` 完成幂等 DOM 注册与全局/DOM 状态复位，叠加 Web 专有时钟/计时器重置、
 *   输入控制、事件交互、微任务/宏任务冲刷、条件等待、文本查询、内存 Storage 与挂载原语。
 */
import * as React from 'react'
import { act } from 'react'
import {
  ensureHappyDom as ensureSharedHappyDom,
  getBaselineFetch,
  resetHappyDom as resetSharedHappyDom,
} from '@helmx/test-kit/dom'
import type { UiStateStorageLike } from '@helmx/ui'
import type { Root } from 'react-dom/client'
import { resetServerClock } from '../../src/lib/server-clock.js'
import { resetSseClientTimings } from '../../src/lib/live-state.js'
import { resetSessionDocTimings } from '../../src/lib/session-docs.js'
import { resetVersionWatchTimings } from '../../src/shell/version-watch-model.js'
import { testResetCallbacks } from './store-reset-registry.js'

export { getBaselineFetch }

function resetSharedTimings(): void {
  resetSseClientTimings()
  resetSessionDocTimings()
  resetVersionWatchTimings()
}

testResetCallbacks.add(resetSharedTimings)
const domPreloadResetCallbacks = (
  globalThis as { __helmxDomResetCallbacks?: Set<() => void> }
).__helmxDomResetCallbacks
domPreloadResetCallbacks?.add(resetSharedTimings)

/** 幂等注册 happy-dom 全局宿主并配置 React act 环境与 ResizeObserver 兜底。 */
export function ensureHappyDom(): void {
  ensureSharedHappyDom({ react: React })
}

/**
 * 复位共享 happy-dom 与常用浏览器全局状态（不卸载全局 Window 单例，安全支持
 * `--test-isolation=none` 跨文件复跑）。
 */
export function resetHappyDom(): void {
  for (const cb of [...testResetCallbacks]) {
    cb()
  }
  resetSharedHappyDom({ react: React })
  resetServerClock()
}

type ReactValueTracked = {
  _valueTracker?: { getValue(): string; setValue(v: string): void }
}

/** 向受控 input 或 textarea 写入文本并触发 React 兼容的 input 事件。 */
export function typeIntoControl(el: HTMLInputElement | HTMLTextAreaElement, text: string): void {
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  const tracker = (el as unknown as ReactValueTracked)._valueTracker
  const prev = tracker?.getValue() ?? ''
  setter?.call(el, text)
  tracker?.setValue(prev)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

/** 在 React act 作用域内冲刷若干轮微任务队列（默认 2 轮），等待 Promise 链路提交。 */
export async function flushAct(turns = 2): Promise<void> {
  await act(async () => {
    for (let i = 0; i < turns; i += 1) {
      await Promise.resolve()
    }
  })
}

/** 在 React act 作用域内冲刷两轮微任务队列，等待 Promise 链路提交。 */
export async function flushMicrotasks(): Promise<void> {
  await flushAct(2)
}

/** 在 React act 作用域内推进一轮宏任务（默认 0ms）。 */
export async function flushMacrotask(ms = 0): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, ms))
  })
}

/** 冲刷微任务并推进一轮宏任务（默认 0ms），常用于等待异步渲染与副作用收口。 */
export async function settle(ms = 0): Promise<void> {
  await flushMicrotasks()
  await flushMacrotask(ms)
}

/**
 * 轮询等待条件成立（默认 5s 超时、5ms 步长），先检查并冲刷一轮微任务再轮询，
 * 每轮等待包裹在 act 中以便捕获异步 React 更新。
 */
export async function waitForCondition(
  pred: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  intervalMs = 5,
): Promise<void> {
  if (await pred()) return
  await flushMicrotasks()
  if (await pred()) return
  // Fast path: most happy-dom React/fetch/SSE updates settle within 1-2 immediate macrotask turns;
  // avoid paying a 5-15ms OS timer sleep on every poll before falling back to interval polling.
  for (let fastTurn = 0; fastTurn < 2; fastTurn += 1) {
    await act(async () => {
      await new Promise<void>((resolve) => setImmediate(resolve))
    })
    if (await pred()) return
  }
  const deadline = Date.now() + timeoutMs
  while (!(await pred())) {
    if (Date.now() >= deadline) {
      throw new Error(`waitForCondition timed out after ${timeoutMs}ms`)
    }
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, intervalMs))
    })
  }
}

export interface MountedDomRoot {
  /** 挂载容器 `<div>`（已插入 `document.body`）。 */
  host: HTMLDivElement
  /** `host` 的语义别名，便于解构 `{ container, root, rerender, unmount }`。 */
  container: HTMLDivElement
  /** 底层 React Root 实例（`unmount()` 后变为 `undefined`）。 */
  readonly root: Root | undefined
  rerender: (element: React.ReactElement) => Promise<void>
  unmount: () => void
}

/** 创建挂载节点并用动态导入的 createRoot 渲染 React 元素，返回重渲染与清理句柄。 */
export async function mountDomRoot(element: React.ReactElement): Promise<MountedDomRoot> {
  ensureHappyDom()
  const { createRoot } = await import('react-dom/client')
  const host = document.createElement('div')
  document.body.appendChild(host)
  let root: Root | undefined
  await act(async () => {
    root = createRoot(host)
    root.render(element)
  })
  return {
    host,
    container: host,
    get root() {
      return root
    },
    rerender: async (next: React.ReactElement) => {
      await act(async () => {
        root?.render(next)
      })
    },
    unmount: () => {
      if (root !== undefined) {
        act(() => {
          root?.unmount()
        })
        root = undefined
      }
      host.remove()
    },
  }
}

/** 挂载元素、执行断言回调并在 `finally` 中自动卸载清理容器。 */
export async function withMountedRoot<T>(
  element: React.ReactElement,
  fn: (mounted: MountedDomRoot) => T | Promise<T>,
): Promise<T> {
  const mounted = await mountDomRoot(element)
  try {
    return await fn(mounted)
  } finally {
    mounted.unmount()
  }
}

/** 在 React act 作用域内调用 `root.render(element)`。 */
export async function actRender(root: Root, element: React.ReactElement): Promise<void> {
  await act(async () => {
    root.render(element)
  })
}

/** 在 React act 作用域内点击目标元素；传入 `init` 时派发自定义 `MouseEvent('click', ...)`。 */
export async function actClick(
  el: Element | null | undefined,
  init?: MouseEventInit,
): Promise<void> {
  if (el === null || el === undefined) {
    throw new Error('actClick: target element is null or undefined')
  }
  await act(async () => {
    if (init !== undefined) {
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }))
    } else if ('click' in el && typeof (el as HTMLElement).click === 'function') {
      ;(el as HTMLElement).click()
    } else {
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    }
  })
}

export interface ActKeyOptions extends Omit<KeyboardEventInit, 'key'> {
  type?: 'keydown' | 'keyup' | 'keypress'
}

/** 在 React act 作用域内向目标派发键盘事件（默认 `keydown`，冒泡且可取消）。 */
export async function actKey(
  target: EventTarget | null | undefined,
  key: string,
  options: ActKeyOptions = {},
): Promise<KeyboardEvent> {
  if (target === null || target === undefined) {
    throw new Error(`actKey(${key}): target is null or undefined`)
  }
  const { type = 'keydown', ...init } = options
  const event = new KeyboardEvent(type, { key, bubbles: true, cancelable: true, ...init })
  await act(async () => {
    target.dispatchEvent(event)
  })
  return event
}

export interface ActTypeOptions {
  /** 同时派发冒泡 `change` 事件（默认仅派发 React 受控所需的 `input`）。 */
  dispatchChange?: boolean
}

/** 在 React act 作用域内向受控 input/textarea 写入文本并触发输入事件。 */
export async function actType(
  el: HTMLInputElement | HTMLTextAreaElement | null | undefined,
  value: string,
  options: ActTypeOptions = {},
): Promise<void> {
  if (el === null || el === undefined) {
    throw new Error('actType: target input/textarea is null or undefined')
  }
  await act(async () => {
    typeIntoControl(el, value)
    if (options.dispatchChange) {
      el.dispatchEvent(new Event('change', { bubbles: true }))
    }
  })
}

/**
 * 在 React act 作用域内更新表单控件值并触发 `change` 事件：
 * - `boolean` 用于 checkbox/radio：状态不同时触发 `click()` 以匹配 React `ChangeEventPlugin`；
 * - `string` 用于 input/textarea/select：通过原型 setter 更新 `value` 并派发 `input` + `change`；
 * - `undefined` 直接派发冒泡 `change` 事件。
 */
export async function actChange(
  el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null | undefined,
  value?: string | boolean,
): Promise<void> {
  if (el === null || el === undefined) {
    throw new Error('actChange: target form control is null or undefined')
  }
  await act(async () => {
    if (typeof value === 'boolean') {
      const input = el as HTMLInputElement
      if (input.checked !== value) {
        input.click()
      }
    } else if (typeof value === 'string') {
      const proto =
        el.tagName === 'TEXTAREA'
          ? HTMLTextAreaElement.prototype
          : el.tagName === 'SELECT'
            ? HTMLSelectElement.prototype
            : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
      const tracker = (el as unknown as ReactValueTracked)._valueTracker
      const prev = tracker?.getValue() ?? ''
      setter?.call(el, value)
      tracker?.setValue(prev)
      el.dispatchEvent(new Event('input', { bubbles: true }))
      el.dispatchEvent(new Event('change', { bubbles: true }))
    } else {
      el.dispatchEvent(new Event('change', { bubbles: true }))
    }
  })
}

export type TextMatcher = string | RegExp

function matchesText(text: string | null | undefined, matcher: TextMatcher): boolean {
  const normalized = (text ?? '').trim()
  return typeof matcher === 'string' ? normalized.includes(matcher) : matcher.test(normalized)
}

/**
 * 按文本或正则查询匹配元素（未命中返回 `null`）。
 * 使用默认 `selector = '*'` 时优先返回最深层匹配节点，避免误命中外层容器。
 */
export function queryByText<T extends Element = HTMLElement>(
  scope: ParentNode,
  matcher: TextMatcher,
  selector = '*',
): T | null {
  const nodes = Array.from(scope.querySelectorAll(selector))
  if (selector !== '*') {
    return (nodes.find((el) => matchesText(el.textContent, matcher)) as T | undefined) ?? null
  }
  const matching = nodes.filter((el) => matchesText(el.textContent, matcher))
  for (const el of matching) {
    const hasMatchingChild = Array.from(el.children).some((child) => matchesText(child.textContent, matcher))
    if (!hasMatchingChild) return el as T
  }
  return (matching[0] as T | undefined) ?? null
}

/** 按文本或正则查找按钮；未找到时显式抛错并列出当前可见按钮文案，便于定位。 */
export function buttonByText(scope: ParentNode, matcher: TextMatcher): HTMLButtonElement {
  const buttons = Array.from(scope.querySelectorAll('button')) as HTMLButtonElement[]
  const found = buttons.find((btn) => matchesText(btn.textContent, matcher))
  if (found === undefined) {
    const labels = buttons.map((btn) => JSON.stringify((btn.textContent ?? '').trim())).join(', ')
    throw new Error(`buttonByText: no button matching ${String(matcher)} (found: [${labels}])`)
  }
  return found
}

export interface MemoryStorage extends UiStateStorageLike {
  readonly data: Map<string, string>
  readonly length: number
  key(index: number): string | null
  clear(): void
}

/** 创建隔离的内存 `Storage`（同时兼容 Web `Storage` 与 `UiStateStorageLike`）。 */
export function createMemoryStorage(initial?: Record<string, string>): MemoryStorage {
  const data = new Map<string, string>(initial !== undefined ? Object.entries(initial) : undefined)
  return {
    data,
    get length() {
      return data.size
    },
    key(index: number) {
      return Array.from(data.keys())[index] ?? null
    },
    getItem(key: string) {
      return data.has(key) ? data.get(key)! : null
    },
    setItem(key: string, value: string) {
      data.set(key, String(value))
    },
    removeItem(key: string) {
      data.delete(key)
    },
    clear() {
      data.clear()
    },
  }
}
