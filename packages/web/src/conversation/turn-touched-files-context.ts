/**
 * Read-only React context sharing a turn's verified touched files (`TurnTouchedFile[]`)
 * from `AssistantTurn` to descendant Markdown / code-block renderers.
 *
 * Kept in a separate `.ts` module (zero React component JSX) to preserve Fast Refresh
 * invariants on `.tsx` files and keep `turn-touched-files.ts` pure (zero React deps).
 */
import { createContext, useContext } from 'react'
import type { TurnTouchedFile } from './turn-touched-files.js'

const EMPTY_TOUCHED_FILES: ReadonlyArray<TurnTouchedFile> = Object.freeze([])

export const TurnTouchedFilesContext = createContext<ReadonlyArray<TurnTouchedFile>>(EMPTY_TOUCHED_FILES)

export function useTurnTouchedFiles(): ReadonlyArray<TurnTouchedFile> {
  return useContext(TurnTouchedFilesContext)
}
