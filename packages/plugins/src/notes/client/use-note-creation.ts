import { useCallback, useEffect, useRef, useState } from 'react'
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

// Deliver feedback even if the conversation or preview closed during the request.
export function useNoteCreation(copy: { success: LocalizedText; fallback: LocalizedText; failedPrefix: LocalizedText }) {
  const locale = usePluginLocale()
  const t = useCallback((text: LocalizedText) => resolveLocalizedText(text, locale), [locale])
  const [pending, setPending] = useState(false)
  const inFlight = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const run = useCallback(async (
    request: () => Promise<unknown>,
    success: (note: CreatedNote, message: string) => void,
    failure: (message: string) => void,
  ) => {
    if (inFlight.current) return
    inFlight.current = true
    if (mounted.current) setPending(true)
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
  }, [copy, t])
  return { t, pending, run, mounted }
}
