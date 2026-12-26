import { usePersistedState } from '@helmx/ui'
import { isVisualLanguage } from '../policy.js'
import { MAX_SOURCE, type CardSource } from '../sanitize.js'

export interface Pin extends CardSource { id: string; title: string }
const maxBytes = 192 * 1024

export function parsePins(value: unknown): Pin[] | undefined {
  if (!Array.isArray(value) || value.length > 20) return undefined
  const result: Pin[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') return undefined
    const { language, code, id, title } = item
    if (!isVisualLanguage(language) || typeof code !== 'string' || code.length > MAX_SOURCE
      || typeof id !== 'string' || !/^[a-f0-9]{24}$/.test(id) || result.some((pin) => pin.id === id)
      || typeof title !== 'string' || title.length > 80) return undefined
    result.push({ language, code, id, title })
  }
  return new TextEncoder().encode(JSON.stringify(result)).length <= maxBytes - 64 ? result : undefined
}

export function usePins(conversationId?: number) {
  return usePersistedState<Pin[]>('visual-cards', [], {
    tier: 'local', enabled: conversationId !== undefined, scopeKey: `conv:${conversationId}`, parse: parsePins, maxBytes,
  })
}

export function newPin({ language, code }: CardSource, title: string): Pin {
  const id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, '0')).join('')
  return { language, code, id, title }
}
