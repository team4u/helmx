import type { ReactNode } from 'react'
import { useIsomorphicLayoutEffect } from '@helmx/ui'
import { applyDocumentAppearance, useAppearancePreferences } from './appearance-preferences.js'

export interface AppearancePreferencesSyncProps { targetDocument?: Document | null }

export function AppearancePreferencesSync({ targetDocument }: AppearancePreferencesSyncProps): ReactNode {
  const { preferences } = useAppearancePreferences()
  useIsomorphicLayoutEffect(() => {
    if (targetDocument !== undefined) applyDocumentAppearance(preferences, targetDocument)
    else applyDocumentAppearance(preferences)
  }, [preferences, targetDocument])
  return null
}
