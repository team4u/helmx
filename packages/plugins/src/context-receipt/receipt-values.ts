export const CONTEXT_RECEIPT_DOC = 'receipt'
export const CONTEXT_RECEIPT_RESET_REASONS = ['initial', 'model_changed', 'context_boundary'] as const
export const CONTEXT_RECEIPT_BASELINE_STATUSES = ['reset', 'stable', 'drifted'] as const
export const CONTEXT_RECEIPT_SECTION_DIFFS = ['unchanged', 'added', 'changed', 'reordered'] as const
export const CONTEXT_RECEIPT_OUTCOMES = ['pending', 'ok', 'error', 'aborted', 'deferred'] as const
