import assert from 'node:assert/strict'
import type { HelmxLocale } from '@helmx/protocol'
import { createReactivePort } from '@helmx/test-kit'
import * as React from 'react'
import type { Root } from 'react-dom/client'
import { createReactDomHarness, mockMatchMedia, type MountedDomRoot as SharedMountedDomRoot } from '@helmx/test-kit/dom'

export * from '@helmx/test-kit/dom'
export type MountedDomRoot = SharedMountedDomRoot<Root, React.ReactElement>
export const {
  ensureHappyDom, resetHappyDom, mountDomRoot, withMountedRoot,
  actRender, actClick, actEvent, actKey, actType, actChange,
  flushAct, flushMicrotasks, flushMacrotask, settle, waitForCondition,
} = createReactDomHarness<Root, React.ReactElement>({
  react: React, act: React.act, loadCreateRoot: async () => (await import('react-dom/client')).createRoot,
})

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

export const q = <T extends Element = HTMLElement>(root: ParentNode, selector: string) => root.querySelector<T>(selector)
export const qa = <T extends Element = HTMLElement>(root: ParentNode, selector: string) => [...root.querySelectorAll<T>(selector)]
export const childClasses = (el: Element) => [...el.children].map(child => child.classList[0])
export function noNestedBtns(root: ParentNode) {
  for (const button of qa(root, 'button')) assert.ok(button.querySelector('button') === null)
}

export function assertMatchesAll(html: string, patterns: readonly RegExp[]) {
  for (const pattern of patterns) assert.match(html, pattern)
}

export function createLocaleStore(initial: HelmxLocale = 'en') {
  const { get, set, subscribe } = createReactivePort(initial)
  const setLocale = (locale: HelmxLocale) => { set(locale) }
  return { getLocale: get, subscribe, setLocale, emit: () => setLocale(get()) }
}

/** Both card layouts have a single Tab stop and a trailing action before the next column. */
export async function checkRovingGrid(triggers: HTMLElement[], actions: HTMLElement[]) {
  assert.deepEqual([triggers.length, actions.length], [3, 3])
  const [first, second, third] = triggers
  assert.deepEqual(triggers.map(item => item.tabIndex), [0, -1, -1])
  assert.ok(actions.every(button => button.tabIndex === -1))
  await actRender(() => first!.focus())
  for (const [key, target] of [
    ['ArrowRight', actions[0]], ['ArrowLeft', first], ['ArrowRight', actions[0]],
    ['ArrowRight', second], ['ArrowDown', third], ['ArrowUp', second],
  ] as const) {
    await actKey(document.activeElement, key)
    assert.ok(document.activeElement === target, `expected ${key} to focus ${target?.textContent}`)
    if (target === second) assert.deepEqual([second!.tabIndex, first!.tabIndex], [0, -1])
  }
  assert.ok(!(await actKey(second!, 'ArrowDown', { shiftKey: true })).defaultPrevented && document.activeElement === second)
}
