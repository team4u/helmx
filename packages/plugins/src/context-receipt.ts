/** builtin:context-receipt: per-request context composition breakdown and Prompt Cache stability diagnostics. */
import { COMPOSER_STATUS_SLOT, HelmxError, type PluginDefinition } from '@helmx/protocol'
import { resolvePluginClientAssets } from './asset-paths.js'
import { sessionAction, sessionTelemetry } from './context-receipt/session.js'
import {
  CONTEXT_RECEIPT_DOC, CONTEXT_RECEIPT_GET_INPUT_SCHEMA,
  CONTEXT_RECEIPT_GET_OUTPUT_SCHEMA, CONTEXT_RECEIPT_HISTORY_INPUT_SCHEMA, CONTEXT_RECEIPT_HISTORY_OUTPUT_SCHEMA,
  CONTEXT_RECEIPT_PLUGIN_ID, asAssistantEntryFact, asConversationTurnContextEvent,
  type ContextReceiptRecord, type ContextReceiptSessionDoc,
} from './context-receipt/contracts.js'
import { ContextReceiptTracker } from './context-receipt/tracker.js'

export {
  CONTEXT_RECEIPT_PLUGIN_ID, CONTEXT_RECEIPT_DOC, CONTEXT_RECEIPT_MAX_HISTORY, CONTEXT_INVALIDATION_ENTRY_KINDS,
  type ContextReceiptBaselineStatus, type ContextReceiptChangeReason, type ContextReceiptGetResult,
  type ContextReceiptHistoryResult, type ContextReceiptMeasuredUsage, type ContextReceiptOutcome,
  type ContextReceiptRecord, type ContextReceiptResetReason, type ContextReceiptSection,
  type ContextReceiptSectionDiff, type ContextReceiptSessionDoc,
} from './context-receipt/contracts.js'

export interface ContextReceiptPluginOptions { readonly maxHistory?: number }

export function createContextReceiptPlugin(options: ContextReceiptPluginOptions = {}): PluginDefinition {
  return {
    id: CONTEXT_RECEIPT_PLUGIN_ID,
    name: { en: 'Context Receipt', 'zh-CN': '上下文回执' },
    description: {
      en: 'Per-request context composition breakdown and Prompt Cache prefix stability diagnostics.',
      'zh-CN': '每次模型请求的上下文组成拆解与 Prompt Cache 前缀稳定性诊断。',
    },
    icon: 'layers',
    version: '0.1.0',
    ...resolvePluginClientAssets(CONTEXT_RECEIPT_PLUGIN_ID, 'context-receipt', 'context_receipt_plugin_client_missing'),
    definePlugin(ctx) {
      const tracker = new ContextReceiptTracker(options)
      // A later assistant entry may arrive outside the original model request's invocation.
      const pending = new WeakMap<ContextReceiptRecord, () => void>()
      const receipt = sessionTelemetry<ContextReceiptSessionDoc>(ctx, CONTEXT_RECEIPT_DOC, {
        id: 'context-receipt-lifecycle',
        forget: id => tracker.deleteConversation(id),
        clear: () => tracker.clear(),
        boundary(id, kind) {
          if (tracker.markContextBoundary(id, { clearLatest: kind === 'pi.reset' })) receipt.write(id, null)
        },
        assistant(raw) {
          const fact = asAssistantEntryFact(raw, text => ctx.host.redact(text))
          if (!fact) return
          const doc = tracker.observeAssistantEntry(fact, record => pending.get(record)!())
          if (doc) receipt.write(fact.conversationId, doc)
        },
      })
      receipt.on('conversation.turn_context', raw => {
        const event = asConversationTurnContextEvent(raw)
        if (event) receipt.observe(event.conversationId, check => {
          const doc = tracker.observe(event)
          pending.set(doc.latest, check)
          receipt.write(event.conversationId, doc)
        })
      })

      const query = { visibility: 'public', idempotent: true, readOnly: true } as const
      sessionAction(ctx, {
        ...query, id: 'get', description: 'Read the latest context receipt for a conversation (--conversation-id or --current)',
        inputSchema: CONTEXT_RECEIPT_GET_INPUT_SCHEMA, outputSchema: CONTEXT_RECEIPT_GET_OUTPUT_SCHEMA,
      }, id => {
        ctx.host.getConversation(id)
        return tracker.getLatest(id)
      })
      sessionAction(ctx, {
        ...query, id: 'history', description: 'List recent context receipts (up to 10) for a conversation (--conversation-id or --current)',
        inputSchema: CONTEXT_RECEIPT_HISTORY_INPUT_SCHEMA, outputSchema: CONTEXT_RECEIPT_HISTORY_OUTPUT_SCHEMA,
      }, (id, { limit }) => {
        if (limit !== undefined && limit > tracker.maxHistory) {
          throw new HelmxError('validation_error', `limit must be an integer between 1 and ${tracker.maxHistory}`, 400)
        }
        ctx.host.getConversation(id)
        return tracker.getHistory(id, limit)
      })

      ctx.ui.slot({
        id: 'context-receipt-pill',
        target: COMPOSER_STATUS_SLOT,
        order: 5,
        client: { module: 'index.tsx', export: 'ContextReceiptPill' },
      })
    },
  }
}
