import type { SchemaFormValues } from '@helmx/plugin-client/pure'
import type { AskAnswers, AskSpec } from '@helmx/protocol/browser'
import { createStore, type StoreApi } from 'zustand/vanilla'
import type { AskSubmitting } from '../ask-dock-model.js'

export interface AskDraft {
  answers: AskAnswers
  form?: { values: SchemaFormValues; touched: Record<string, boolean> }
  json?: string
  submitting: AskSubmitting
  locked: boolean
  error: string | null
  fieldErrors: Record<string, string>
}

// A new CAS watermark must never inherit answers or a conflict lock from the old request.
export const askDraftKey = (ask: AskSpec) => `${ask.conversationId}:${ask.createdAt}:${ask.expectedStateSeq}:${ask.id}`

/** Owned by one host. Cards can all unmount while the request is still pending. */
export class AskDrafts {
  private readonly drafts = new Map<string, StoreApi<AskDraft>>()

  get(ask: AskSpec): StoreApi<AskDraft> {
    const key = askDraftKey(ask)
    let draft = this.drafts.get(key)
    if (!draft) {
      draft = createStore<AskDraft>(() => ({ answers: ask.initialValues, submitting: null, locked: false, error: null, fieldErrors: {} }))
      this.drafts.set(key, draft)
    }
    return draft
  }

  isCurrent(ask: AskSpec, draft: StoreApi<AskDraft>): boolean {
    return this.drafts.get(askDraftKey(ask)) === draft
  }

  retain(pending: readonly AskSpec[]): void {
    if (!this.drafts.size) return
    const keys = new Set(pending.filter(ask => ask.status === 'pending').map(askDraftKey))
    for (const key of this.drafts.keys()) if (!keys.has(key)) this.drafts.delete(key)
  }

  clear(): void { this.drafts.clear() }
}
