/** builtin:context-receipt: per-request context composition breakdown and Prompt Cache stability diagnostics. */
import { COMPOSER_STATUS_SLOT, HelmxError, type PluginDefinition } from '@helmx/protocol'
import { resolvePluginClientAssets } from './asset-paths.js'
import {
  asConversationEntryEvent,
  asDeletedConversationId,
  ignoreConversationNotFound,
  resolveTargetConversationId,
} from './shared-helpers.js'
import {
  CONTEXT_INVALIDATION_ENTRY_KINDS,
  CONTEXT_RECEIPT_DOC,
  CONTEXT_RECEIPT_GET_INPUT_SCHEMA,
  CONTEXT_RECEIPT_GET_OUTPUT_SCHEMA,
  CONTEXT_RECEIPT_HISTORY_INPUT_SCHEMA,
  CONTEXT_RECEIPT_HISTORY_OUTPUT_SCHEMA,
  CONTEXT_RECEIPT_MAX_HISTORY,
  CONTEXT_RECEIPT_PLUGIN_ID,
  asAssistantEntryFact,
  asConversationTurnContextEvent,
  type ContextReceiptGetResult,
  type ContextReceiptHistoryResult,
  type ContextReceiptSessionDoc,
} from './context-receipt/contracts.js'
import { ContextReceiptTracker } from './context-receipt/tracker.js'

export {
  CONTEXT_RECEIPT_PLUGIN_ID,
  CONTEXT_RECEIPT_DOC,
  CONTEXT_RECEIPT_MAX_HISTORY,
  CONTEXT_INVALIDATION_ENTRY_KINDS,
  type ContextReceiptBaselineStatus,
  type ContextReceiptChangeReason,
  type ContextReceiptGetResult,
  type ContextReceiptHistoryResult,
  type ContextReceiptMeasuredUsage,
  type ContextReceiptOutcome,
  type ContextReceiptRecord,
  type ContextReceiptResetReason,
  type ContextReceiptSection,
  type ContextReceiptSectionDiff,
  type ContextReceiptSessionDoc,
} from './context-receipt/contracts.js'

export interface ContextReceiptPluginOptions {
  readonly maxHistory?: number
}

export function createContextReceiptPlugin(options: ContextReceiptPluginOptions = {}): PluginDefinition {
  const maxHistory =
    options.maxHistory !== undefined &&
    Number.isSafeInteger(options.maxHistory) &&
    options.maxHistory >= 1
      ? options.maxHistory
      : CONTEXT_RECEIPT_MAX_HISTORY

  return {
    id: CONTEXT_RECEIPT_PLUGIN_ID,
    name: { en: 'Context Receipt', 'zh-CN': '上下文回执' },
    description: {
      en: 'Per-request context composition breakdown and Prompt Cache prefix stability diagnostics.',
      'zh-CN': '每次模型请求的上下文组成拆解与 Prompt Cache 前缀稳定性诊断。',
    },
    icon: 'layers',
    version: '0.1.0',
    ...resolvePluginClientAssets(
      CONTEXT_RECEIPT_PLUGIN_ID,
      'context-receipt',
      'context_receipt_plugin_client_missing',
    ),
    definePlugin(ctx) {
      const receiptDoc = ctx.sessionDoc<ContextReceiptSessionDoc | null>(
        CONTEXT_RECEIPT_DOC,
        null,
        { public: true, durable: false },
      )
      const tracker = new ContextReceiptTracker({ maxHistory })
      let active = true

      ctx.host.onEvent('conversation.turn_context', (raw) => {
        if (!active) return
        const event = asConversationTurnContextEvent(raw)
        if (!event) return
        const doc = tracker.observe(event)
        ignoreConversationNotFound(() => {
          receiptDoc.set(event.conversationId, doc)
        })
      })

      ctx.host.onEvent('conversation.entry', (raw) => {
        if (!active) return
        const entry = asConversationEntryEvent(raw)
        if (!entry) return
        if (CONTEXT_INVALIDATION_ENTRY_KINDS.has(entry.kind)) {
          const clearLatest = tracker.markContextBoundary(entry.conversationId, {
            clearLatest: entry.kind === 'pi.reset',
          })
          if (clearLatest) {
            ignoreConversationNotFound(() => {
              receiptDoc.set(entry.conversationId, null)
            })
          }
          return
        }
        if (entry.kind === 'pi.assistant') {
          const fact = asAssistantEntryFact(raw, (text) => ctx.host.redact(text))
          if (!fact) return
          const doc = tracker.observeAssistantEntry(fact)
          if (doc !== null) {
            ignoreConversationNotFound(() => {
              receiptDoc.set(fact.conversationId, doc)
            })
          }
        }
      })

      ctx.host.onEvent('conversation.deleted', (raw) => {
        if (!active) return
        const conversationId = asDeletedConversationId(raw)
        if (conversationId === undefined) return
        tracker.deleteConversation(conversationId)
        ignoreConversationNotFound(() => {
          receiptDoc.delete(conversationId)
        })
      })

      ctx.service({
        id: 'context-receipt-lifecycle',
        start: () => {
          active = true
        },
        stop: () => {
          active = false
          tracker.clear()
        },
      })

      ctx.action<{ conversationId?: number }, ContextReceiptGetResult>({
        id: 'get',
        description: 'Read the latest context receipt for a conversation (--conversation-id or --current)',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: CONTEXT_RECEIPT_GET_INPUT_SCHEMA,
        outputSchema: CONTEXT_RECEIPT_GET_OUTPUT_SCHEMA,
        handler(input, context) {
          const targetId = resolveTargetConversationId(input.conversationId, context)
          ctx.host.getConversation(targetId)
          return tracker.getLatest(targetId)
        },
      })

      ctx.action<{ conversationId?: number; limit?: number }, ContextReceiptHistoryResult>({
        id: 'history',
        description: 'List recent context receipts (up to 10) for a conversation (--conversation-id or --current)',
        visibility: 'public',
        exposeToPrompt: false,
        idempotent: true,
        inputSchema: CONTEXT_RECEIPT_HISTORY_INPUT_SCHEMA,
        outputSchema: CONTEXT_RECEIPT_HISTORY_OUTPUT_SCHEMA,
        handler(input, context) {
          const targetId = resolveTargetConversationId(input.conversationId, context)
          if (
            input.limit !== undefined &&
            (typeof input.limit !== 'number' ||
              !Number.isSafeInteger(input.limit) ||
              input.limit < 1 ||
              input.limit > maxHistory)
          ) {
            throw new HelmxError(
              'validation_error',
              `limit must be an integer between 1 and ${maxHistory}`,
              400,
            )
          }
          ctx.host.getConversation(targetId)
          return tracker.getHistory(targetId, input.limit)
        },
      })

      ctx.ui.slot({
        id: 'context-receipt-pill',
        target: COMPOSER_STATUS_SLOT,
        order: 20,
        client: { module: 'index.tsx', export: 'ContextReceiptPill' },
      })
    },
  }
}
