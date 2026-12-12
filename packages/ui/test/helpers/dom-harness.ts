/**
 * Shared happy-dom test harness for @helmx/ui:
 * delegates DOM registration, baseline capture/restore, and DOM resets to `@helmx/test-kit/dom`
 * while binding the workspace React namespace onto `globalThis.React`.
 */
import * as React from 'react'
import { act } from 'react'
import {
  ensureHappyDom as ensureSharedHappyDom,
  resetHappyDom as resetSharedHappyDom,
} from '@helmx/test-kit/dom'
import type { Root } from 'react-dom/client'

export function ensureHappyDom(): void {
  ensureSharedHappyDom({ react: React })
}

export function resetHappyDom(): void {
  resetSharedHappyDom({ react: React })
}

export interface MountedDomRoot {
  host: HTMLElement
  rerender: (element: React.ReactElement) => Promise<void>
  unmount: () => Promise<void>
}

export interface MountDomOptions {
  container?: HTMLElement
  className?: string
}

export async function mountDomRoot(
  element: React.ReactElement,
  opts?: MountDomOptions,
): Promise<MountedDomRoot> {
  ensureHappyDom()
  const { createRoot } = await import('react-dom/client')
  const host = document.createElement('div')
  if (opts?.className) host.className = opts.className
  ;(opts?.container ?? document.body).appendChild(host)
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
    unmount: async () => {
      if (root !== undefined) {
        const current = root
        root = undefined
        await act(async () => {
          current.unmount()
        })
      }
      host.remove()
    },
  }
}

export async function withMountedRoot<T>(
  element: React.ReactElement,
  fn: (mounted: MountedDomRoot) => Promise<T> | T,
  opts?: MountDomOptions,
): Promise<T> {
  const mounted = await mountDomRoot(element, opts)
  try {
    return await fn(mounted)
  } finally {
    await mounted.unmount()
  }
}

export async function actRender(fn: () => void | Promise<void>): Promise<void> {
  await act(async () => {
    await fn()
  })
}

export async function actClick(el: Element | null | undefined, init?: MouseEventInit): Promise<void> {
  if (!el) throw new Error('actClick: target element not found')
  await act(async () => {
    if (init) {
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }))
    } else {
      ;(el as HTMLElement).click()
    }
  })
}

export async function actEvent(target: EventTarget, event: Event): Promise<void> {
  await act(async () => {
    target.dispatchEvent(event)
  })
}

export async function actKey(
  target: EventTarget,
  key: string,
  init?: KeyboardEventInit,
  type: 'keydown' | 'keyup' = 'keydown',
): Promise<void> {
  await actEvent(target, new KeyboardEvent(type, { key, bubbles: true, cancelable: true, ...init }))
}

export function typeIntoControl(el: HTMLInputElement | HTMLTextAreaElement, text: string): void {
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  const tracker = (
    el as unknown as { _valueTracker?: { getValue(): string; setValue(v: string): void } }
  )._valueTracker
  const prev = tracker?.getValue() ?? ''
  setter?.call(el, text)
  tracker?.setValue(prev)
  el.dispatchEvent(new Event('input', { bubbles: true }))
}

export async function actType(el: HTMLInputElement | HTMLTextAreaElement, text: string): Promise<void> {
  await act(async () => {
    typeIntoControl(el, text)
  })
}

export async function flushMicrotasks(turns = 2): Promise<void> {
  await act(async () => {
    for (let i = 0; i < turns; i += 1) {
      await Promise.resolve()
    }
  })
}

export async function flushMacrotask(ms = 0): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, ms))
  })
}

export async function waitForCondition(
  pred: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  intervalMs = 5,
): Promise<void> {
  if (await pred()) return
  await flushMicrotasks()
  if (await pred()) return
  const deadline = Date.now() + timeoutMs
  while (!(await pred())) {
    if (Date.now() >= deadline) {
      throw new Error(`waitForCondition timed out after ${timeoutMs}ms`)
    }
    await flushMacrotask(intervalMs)
  }
}
