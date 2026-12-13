import type { ReactNode } from 'react'
import { useIsomorphicLayoutEffect } from '@helmx/ui'
import { applyDocumentAppearance, useAppearancePreferences } from './appearance-preferences.js'

export interface AppearancePreferencesSyncProps {
  /** Optional document override for isolated tests. */
  targetDocument?: Document | null
}

/**
 * Headless root mount that synchronizes persisted density and reading font-size
 * preferences onto `document.documentElement` before first paint and on updates.
 */
export function AppearancePreferencesSync({ targetDocument }: AppearancePreferencesSyncProps): ReactNode {
  const { preferences } = useAppearancePreferences()

  useIsomorphicLayoutEffect(() => {
    if (targetDocument !== undefined) {
      applyDocumentAppearance(preferences, targetDocument)
      return
    }
    applyDocumentAppearance(preferences)
  }, [preferences, targetDocument])

  return null
}
