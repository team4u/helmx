/** Commit New Topic navigation with a focus ticket inside the native user gesture. */
import { flushSync } from 'react-dom'
import type { DraftScope } from '@helmx/protocol/browser'
import { requestStandbyFocus } from './conversation-stores.js'

export interface OpenStandbyFocusTarget { panel: 'primary' | 'split'; profileId: string; draftScope?: DraftScope; caret?: 'start' | 'end' }
export interface OpenStandbyFocusOptions { flush?: boolean }

export function openStandbyWithFocus(target: OpenStandbyFocusTarget, navigate: () => void, opts?: OpenStandbyFocusOptions): void {
  requestStandbyFocus({ ...target, explicit: true })
  if (opts?.flush === false || typeof document === 'undefined') { navigate(); return }
  flushSync(navigate)
}
