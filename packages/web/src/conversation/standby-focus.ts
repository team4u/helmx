/** Commit New Topic navigation with a focus ticket inside the native user gesture. */
import { flushSync } from 'react-dom'
import { requestStandbyFocus } from './conversation-stores.js'

export interface OpenStandbyFocusTarget { panel: 'primary' | 'split'; profileId: string; caret?: 'start' | 'end' }
export interface OpenStandbyFocusOptions { flush?: boolean }

export function openStandbyWithFocus(target: OpenStandbyFocusTarget, navigate: () => void, opts?: OpenStandbyFocusOptions): void {
  requestStandbyFocus({ panel: target.panel, profileId: target.profileId, explicit: true, ...(target.caret !== undefined ? { caret: target.caret } : {}) })
  if (opts?.flush === false || typeof document === 'undefined') { navigate(); return }
  flushSync(navigate)
}
