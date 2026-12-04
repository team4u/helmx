/**
 * 共享 happy-dom 测试宿主原语：
 * - 不静态引入 @helmx/plugin-client / Radix / react-dom/client，确保需要交互展开 Radix 浮层
 *   的测试可在调用 ensureHappyDom() 后再动态 import 相关模块；
 * - 复用 `@helmx/test-kit/dom` 完成幂等 DOM 注册与全局/DOM 状态复位，叠加 Web 专有时钟/计时器重置、
 *   输入控制、微任务/宏任务冲刷、条件等待与 React 根节点挂载原语。
 */
import * as React from 'react'
import { act } from 'react'
import {
  ensureHappyDom as ensureSharedHappyDom,
  getBaselineFetch,
  resetHappyDom as resetSharedHappyDom,
} from '@helmx/test-kit/dom'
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
const domPreloadResetCallbacks = (globalThis as { __helmxDomResetCallbacks?: Set<() => void> }).__helmxDomResetCallbacks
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

/** 向受控 input 或 textarea 写入文本并触发 React 兼容的 input 事件。 */
export function typeIntoControl(el: HTMLInputElement | HTMLTextAreaElement, text: string): void {
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  const tracker = (el as unknown as { _valueTracker?: { getValue(): string; setValue(v: string): void } })._valueTracker
  const prev = tracker?.getValue() ?? ''
  setter?.call(el, text)
  tracker?.setValue(prev)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

/** 在 React act 作用域内冲刷两轮微任务队列，等待 Promise 链路提交。 */
export async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
  })
}

/** 在 React act 作用域内推进一轮宏任务（默认 0ms）。 */
export async function flushMacrotask(ms = 0): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, ms))
  })
}

/**
 * 轮询等待条件成立（默认 5s 超时、5ms 步长），先检查并冲刷一轮微任务再进入定时器轮询，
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
  host: HTMLElement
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
    rerender: async (next: React.ReactElement) => {
      await act(async () => {
        root?.render(next)
      })
    },
    unmount: () => {
      if (root !== undefined) {
        act(() => { root?.unmount() })
        root = undefined
      }
      host.remove()
    },
  }
}
