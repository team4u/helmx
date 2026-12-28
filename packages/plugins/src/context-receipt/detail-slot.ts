import type { ContextReceiptOutcome } from './contracts.js'

export const CONTEXT_RECEIPT_DETAIL_SLOT = 'builtin:context-receipt/detail'

export type ContextReceiptDetailSlotProps = {
  conversationId: number
  taskId: number
  attempt: number
  outcome: ContextReceiptOutcome
}
