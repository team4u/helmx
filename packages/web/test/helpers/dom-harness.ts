/**
 * 共享 happy-dom 测试宿主原语：
 * - 不静态引入 @helmx/plugin-client / Radix / react-dom/client，确保需要交互展开 Radix 浮层
 *   的测试可在调用 ensureHappyDom() 后再动态 import 相关模块；
 * - 复用 `@helmx/test-kit/dom` 统一原语，仅保留 Web 专有时钟/计时器重置与同步卸载适配。
 */
import { onTestFinished } from 'vitest'
import * as React from 'react'
import type { Root } from 'react-dom/client'
import { createReactDomHarness, onDomReset } from '@helmx/test-kit/dom'
import { resetServerClock } from '../../src/lib/server-clock.js'
import { resetSseClientTimings } from '../../src/lib/live-state.js'
import { resetSessionDocTimings } from '../../src/lib/session-docs.js'
import { resetVersionWatchTimings } from '../../src/shell/version-watch-model.js'

const harness = createReactDomHarness<Root, React.ReactElement>({
  react: React,
  act: React.act,
  loadCreateRoot: async () => (await import('react-dom/client')).createRoot,
  syncUnmount: true,
})

export function resetSharedTimings(): void {
  resetSseClientTimings()
  resetSessionDocTimings()
  resetVersionWatchTimings()
}

onDomReset(resetSharedTimings)
onDomReset(resetServerClock)

export * from '@helmx/test-kit/dom'
export const {
  ensureHappyDom, resetHappyDom, mountDomRoot, withMountedRoot,
  actEvent, actClick, actKey, actType, actChange,
  flushAct, flushMicrotasks, flushMacrotask, settle, waitForCondition,
} = harness
export type MountedDomRoot = Awaited<ReturnType<typeof mountDomRoot>>

/** 在 React act 作用域内调用 `root.render(element)`。 */
export async function actRender(root: Root, element: React.ReactElement): Promise<void> {
  await harness.actRender(() => {
    root.render(element)
  })
}

export function stubScrollIntoView() {
  const original = HTMLElement.prototype.scrollIntoView
  const calls: HTMLElement[] = []
  HTMLElement.prototype.scrollIntoView = function () { calls.push(this) }
  onTestFinished(() => { HTMLElement.prototype.scrollIntoView = original })
  return calls
}
