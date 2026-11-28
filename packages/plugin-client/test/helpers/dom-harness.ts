/**
 * Shared happy-dom test harness for @helmx/plugin-client:
 * delegates DOM registration, baseline capture/restore, and DOM resets to `@helmx/test-kit/dom`
 * while binding the workspace React namespace onto `globalThis.React`.
 */
import * as React from 'react'
import {
  ensureHappyDom as ensureSharedHappyDom,
  resetHappyDom as resetSharedHappyDom,
} from '@helmx/test-kit/dom'

export function ensureHappyDom(): void {
  ensureSharedHappyDom({ react: React })
}

export function resetHappyDom(): void {
  resetSharedHappyDom({ react: React })
}
