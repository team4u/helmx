/**
 * Shared happy-dom test harness for @helmx/ui:
 * binds the workspace React runtime into `@helmx/test-kit/dom`'s `createReactDomHarness`.
 */
import * as React from 'react'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import {
  createReactDomHarness,
  typeIntoControl,
  type MountDomOptions,
  type MountedDomRoot as SharedMountedDomRoot,
} from '@helmx/test-kit/dom'

const harness = createReactDomHarness<Root, React.ReactElement>({
  react: React,
  act,
  loadCreateRoot: async () => (await import('react-dom/client')).createRoot,
})

export type MountedDomRoot = SharedMountedDomRoot<Root, React.ReactElement>
export type { MountDomOptions }
export { typeIntoControl }
export const {
  ensureHappyDom,
  resetHappyDom,
  mountDomRoot,
  withMountedRoot,
  actRender,
  actClick,
  actEvent,
  actKey,
  actType,
  flushMicrotasks,
  flushMacrotask,
  waitForCondition,
} = harness
