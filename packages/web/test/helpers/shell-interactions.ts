import { act } from 'react'
import { actClick, actKey, flushMacrotask, waitForCondition } from './dom-harness.js'
import { actHashChange } from './dom-interactions.js'

export async function clickAndFlush(target: Element | null | undefined) {
  await actClick(target)
  await flushMacrotask(0)
}

export async function clickAndWait(target: Element | null | undefined, ready: () => boolean) {
  await actClick(target)
  await waitForCondition(ready)
}

export async function navigateHash(hash: string, ready: () => boolean) {
  await actHashChange(hash)
  await waitForCondition(ready)
}

export async function dismissWithEscape(target: EventTarget | null, closed: () => boolean) {
  await actKey(target, 'Escape')
  await waitForCondition(closed)
}

export async function selectTab(tab: HTMLElement) {
  await act(async () => {
    tab.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }))
    tab.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }))
    tab.click()
  })
}
