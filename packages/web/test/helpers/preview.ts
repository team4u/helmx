import { act } from 'react'
import { flushMacrotask } from './dom-harness.js'

export async function flushPreview(rounds = 8) {
  for (let i = 0; i < rounds; i++) await flushMacrotask(0)
}

export async function clickTab(scope: ParentNode, label: string) {
  const tab = [...scope.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(el => el.textContent?.includes(label))
  if (!tab) throw new Error(`Preview tab not found: ${label}`)
  await act(async () => {
    tab.dispatchEvent(new MouseEvent('mousedown', { button: 0, bubbles: true }))
    tab.click()
  })
  await flushPreview()
}

export function trackObjectUrls(prefix: string) {
  const { createObjectURL, revokeObjectURL } = URL
  const created: string[] = []
  const live = new Set<string>()
  URL.createObjectURL = () => {
    const url = `blob:${prefix}-${created.length + 1}`
    created.push(url)
    live.add(url)
    return url
  }
  URL.revokeObjectURL = url => { live.delete(url) }
  return {
    active: () => [...live],
    created: () => [...created],
    restore: () => { Object.assign(URL, { createObjectURL, revokeObjectURL }) },
  }
}
