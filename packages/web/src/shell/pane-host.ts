import { createContext, useContext } from 'react'
import type { ScreenBeforeTabCloseHandler, ScreenTabMetaUpdate } from '@helmx/ui'
import type { RightStageFrame } from '../lib/right-stage-model.js'

export interface PanePlacement {
  id: string
  target: RightStageFrame
  slot: HTMLElement
  focus: () => void
  close: (options?: { force?: boolean }) => void
  setParams: (patch: Record<string, string | undefined>) => void
  workbench?: () => void
  restore?: () => void
}

export interface PaneHost {
  placements: ReadonlyMap<string, PanePlacement>
  retained: ReadonlySet<string>
  metadata: ReadonlyMap<string, ScreenTabMetaUpdate>
  setMeta: (key: string, meta: ScreenTabMetaUpdate | null) => void
  setGuard: (key: string, guard: ScreenBeforeTabCloseHandler | null) => void
  returnToPage: (key: string) => void
}

const empty: PaneHost = {
  metadata: new Map(), placements: new Map(), retained: new Set(), setMeta: () => {}, setGuard: () => {}, returnToPage: () => {},
}
export const PaneHostContext = createContext<PaneHost>(empty)
export const usePaneHost = (): PaneHost => useContext(PaneHostContext)
