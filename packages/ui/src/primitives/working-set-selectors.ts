/**
 * Pure CSS selector constants for `WorkingSet*` sidebar primitives.
 * Kept in a standalone `.ts` module so `WorkingSet.tsx` stays Fast Refresh compliant
 * (exporting only React components and TS types).
 */

/** Section header row selector inside `WorkingSetSection`. */
export const WORKING_SET_SECTION_HEAD_SELECTOR = '.helmx-working-set-section-head'

/** Collapsible group toggle button selector inside `WorkingSetSection`. */
export const WORKING_SET_SECTION_TOGGLE_SELECTOR = '.helmx-working-set-section-toggle'

/** Root selector matching every `WorkingSetRow` container. */
export const WORKING_SET_ROW_SELECTOR = '.helmx-working-set-row'

/** Primary focusable trigger selector inside `WorkingSetRow` (used by roving nav & `useContextMenuTrigger`). */
export const WORKING_SET_ROW_TRIGGER_SELECTOR = '.helmx-working-set-row-open'

/** Trailing action controls inside `WorkingSetRow` reached via `ArrowRight` / `ArrowLeft`. */
export const WORKING_SET_ROW_ACTION_SELECTOR = [
  '.helmx-working-set-row-actions button',
  '.helmx-working-set-row-actions a[href]',
].join(', ')
