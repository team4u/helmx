/**
 * Shared happy-dom test harness for @helmx/ui:
 * binds the workspace React runtime into `@helmx/test-kit/dom`'s `createReactDomHarness`.
 */
import assert from 'node:assert/strict'
import * as React from 'react'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import {
  buttonByText,
  createMemoryStorage,
  createReactDomHarness,
  makeRect,
  mockMatchMedia,
  mustQuery,
  queryByText,
  setNativeControlValue,
  stubResizeObserver,
  typeIntoControl,
  withMockClipboard,
  type MountDomOptions,
  type MountedDomRoot as SharedMountedDomRoot,
} from '@helmx/test-kit/dom'

const harness = createReactDomHarness<Root, React.ReactElement>({
  react: React,
  act,
  loadCreateRoot: async () => (await import('react-dom/client')).createRoot,
})

export type MountedDomRoot = SharedMountedDomRoot<Root, React.ReactElement>
export type { MountDomOptions }
export {
  buttonByText,
  createMemoryStorage,
  makeRect,
  mockMatchMedia,
  mustQuery,
  queryByText,
  setNativeControlValue,
  stubResizeObserver,
  typeIntoControl,
  withMockClipboard,
}
export const {
  ensureHappyDom,
  resetHappyDom,
  mountDomRoot,
  withMountedRoot,
  actRender,
  actClick,
  actEvent,
  actKey,
  actType,
  actChange,
  flushAct,
  flushMicrotasks,
  flushMacrotask,
  settle,
  waitForCondition,
} = harness

export const assertIncludesAll = (haystack: string, snippets: readonly string[]): void => {
  for (const s of snippets) assert.ok(haystack.includes(s), `missing ${s}`)
}

export const assertExcludesAll = (haystack: string, snippets: readonly string[]): void => {
  for (const s of snippets) assert.ok(!haystack.includes(s), `unexpected ${s}`)
}

export const actPointer = async (target: EventTarget | null | undefined, type: string, init: PointerEventInit = {}): Promise<PointerEvent> => {
  if (!target) throw new Error(`actPointer(${type}): target missing`)
  const ev = new PointerEvent(type, { bubbles: true, cancelable: true, ...init })
  await actEvent(target, ev)
  return ev
}

export const actMouse = async (target: EventTarget | null | undefined, type: string, init: MouseEventInit = {}): Promise<MouseEvent> => {
  if (!target) throw new Error(`actMouse(${type}): target missing`)
  const ev = new MouseEvent(type, { bubbles: true, cancelable: true, ...init })
  await actEvent(target, ev)
  return ev
}

export const mockViewport = ({ coarse = false, width = 1280 }: { coarse?: boolean; width?: number } = {}): (() => void) =>
  mockMatchMedia(
    (q) => (q.includes('pointer: coarse') ? coarse : q.includes('max-width: 680px') ? width <= 680 : false),
    { innerWidth: width },
  ).restore
