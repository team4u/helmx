import { useCallback, useState } from 'react'
import type { EditorSectionProps } from '@helmx/protocol/browser'

/** Each mounted editor owns its registration, even when several plugins share a slot. */
export function useEditorSections() {
  const [counts, setCounts] = useState({ dirty: 0, busy: 0 })
  const registerEditSection = useCallback<NonNullable<EditorSectionProps['registerEditSection']>>((state) => {
    setCounts(prev => ({ ...prev, [state]: prev[state] + 1 }))
    let active = true
    return () => {
      if (!active) return
      active = false
      setCounts(prev => ({ ...prev, [state]: prev[state] - 1 }))
    }
  }, [])
  return { dirty: counts.dirty > 0, busy: counts.busy > 0, registerEditSection }
}
