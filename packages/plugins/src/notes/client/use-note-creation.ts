import { useEffect, useRef, useState } from 'react'
import { resolveLocalizedText, type LocalizedText } from '@helmx/ui'
import { usePluginLocale } from '@helmx/plugin-client'
import type { CaptureConversationResult } from '../contracts.js'

export type CreatedNote = Partial<Pick<CaptureConversationResult, 'vault' | 'path' | 'title' | 'target'>>

function parseNote(raw: unknown): CreatedNote {
  if (typeof raw !== 'object' || raw === null) return {}
  const result: CreatedNote = {}
  for (const key of ['vault', 'path', 'title', 'target'] as const) {
    const value = (raw as Record<string, unknown>)[key]
    if (typeof value === 'string') result[key] = value
  }
  return result
}

// Capture closes its menu before the RPC. Both actions must still deliver feedback
// and the caller's completion callback after unmount, while skipping local state.
export function useNoteCreation(copy: { success: LocalizedText; fallback: LocalizedText; failedPrefix: LocalizedText }) {
  const locale = usePluginLocale()
  const t = (text: LocalizedText) => resolveLocalizedText(text, locale)
  const [pending, setPending] = useState(false)
  const inFlight = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  async function run(
    request: () => Promise<unknown>,
    success: (note: CreatedNote, message: string) => void,
    failure: (message: string) => void,
    closeMenu?: () => void,
  ) {
    if (inFlight.current) return
    inFlight.current = true
    if (mounted.current) setPending(true)
    closeMenu?.()
    try {
      const result = parseNote(await request())
      const title = result.title?.trim()
      const path = result.path?.trim()
      const detail = title && path ? `${title} (${path})` : title || path
      success(result, detail ? t(copy.success) + detail : t(copy.fallback))
    } catch (err) {
      failure(t(copy.failedPrefix) + (err instanceof Error ? err.message : String(err)))
    } finally {
      inFlight.current = false
      if (mounted.current) setPending(false)
    }
  }
  return { t, pending, run, mounted }
}
