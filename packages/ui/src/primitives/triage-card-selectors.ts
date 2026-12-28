/**
 * Pure CSS selector constants for `TriageCard` and `TriageCardGrid`.
 * Kept in a standalone `.ts` module so `TriageCard.tsx` stays Fast Refresh compliant
 * (exporting only React components and TS types).
 */

/** Root selector matching every `TriageCard` article container. */
export const TRIAGE_CARD_SELECTOR = '.helmx-triage-card'

/** Primary focusable trigger selector inside `TriageCard` (used by roving nav & `useContextMenuTrigger`). */
export const TRIAGE_CARD_TRIGGER_SELECTOR = '.helmx-triage-card-open'

/** Trailing header action controls inside `TriageCard` reached via `ArrowRight` / `ArrowLeft`. */
export const TRIAGE_CARD_ACTION_SELECTOR = [
  '.helmx-triage-card-head > button.helmx-triage-project-interactive',
  '.helmx-triage-card-actions button',
  '.helmx-triage-card-actions a[href]',
].join(', ')
