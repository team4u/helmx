/**
 * Pure failure diagnosis & actionable recovery model for `TurnErrorNotice`:
 * classifies authoritative `ConversationSummary.lastError` strings into
 * conservative recovery categories without ever hiding or rewriting the raw
 * server error.
 */
import type { ConversationSummary } from '@helmx/protocol/browser'
import type { WebMessageKey } from '../i18n/catalog.js'

export type TurnFailureCategory =
  | 'auth'
  | 'rate_limit'
  | 'context_limit'
  | 'node_offline'
  | 'network'
  | 'model'
  | 'unknown'

export type TurnFailureSuggestedAction =
  | { kind: 'open_models' }
  | { kind: 'inspect_node'; nodeId: string }
  | { kind: 'compact_context' }
  | { kind: 'switch_model' }

export interface TurnErrorDiagnosis {
  category: TurnFailureCategory
  rawError: string | undefined
  hintKey?: WebMessageKey
  hintParams?: Record<string, string | number>
  suggestedAction?: TurnFailureSuggestedAction
}

export function diagnoseTurnError(
  conversation: Pick<ConversationSummary, 'lastError' | 'nodeId'>,
): TurnErrorDiagnosis {
  const rawError = conversation.lastError?.trim() || undefined
  if (rawError === undefined) {
    return { category: 'unknown', rawError: undefined }
  }
  const lower = rawError.toLowerCase()
  const nodeId = conversation.nodeId?.trim() || undefined

  if (
    nodeId !== undefined &&
    nodeId !== 'local' &&
    /\bnode_offline\b|\bnode offline\b|node is offline|node disconnected|node unavailable|env_fabric_unavailable/.test(
      lower,
    )
  ) {
    return {
      category: 'node_offline',
      rawError,
      hintKey: 'conv.turnFailed.hintNodeOffline',
      hintParams: { nodeId },
      suggestedAction: { kind: 'inspect_node', nodeId },
    }
  }

  if (
    /\b401\b|\b403\b|unauthorized|authentication|invalid[_ ]api[_ ]key|incorrect api key|api[_ ]key|credential|permission denied/.test(
      lower,
    ) &&
    !/rate[_ ]limit|quota/.test(lower)
  ) {
    return {
      category: 'auth',
      rawError,
      hintKey: 'conv.turnFailed.hintAuth',
      suggestedAction: { kind: 'open_models' },
    }
  }

  if (
    /context[_ ]length|context[_ ]window|maximum context|max[_ ]tokens|too many tokens|token limit|prompt is too long|request too large/.test(
      lower,
    )
  ) {
    return {
      category: 'context_limit',
      rawError,
      hintKey: 'conv.turnFailed.hintContextLimit',
      suggestedAction: { kind: 'compact_context' },
    }
  }

  if (/\b429\b|\b529\b|rate[_ ]limit|too many requests|quota|overloaded|capacity/.test(lower)) {
    return {
      category: 'rate_limit',
      rawError,
      hintKey: 'conv.turnFailed.hintRateLimit',
      suggestedAction: { kind: 'switch_model' },
    }
  }

  if (
    /\bnetwork\b|econnreset|etimedout|econnrefused|enotfound|socket|\btimeout\b|timed out|\b502\b|\b503\b|\b504\b|service unavailable|fetch failed|connection reset/.test(
      lower,
    )
  ) {
    return {
      category: 'network',
      rawError,
      hintKey: 'conv.turnFailed.hintNetwork',
    }
  }

  if (/\bmodel_error\b|model not found|unknown model|unsupported model|\bprovider\b/.test(lower)) {
    return {
      category: 'model',
      rawError,
      hintKey: 'conv.turnFailed.hintModel',
      suggestedAction: { kind: 'open_models' },
    }
  }

  return { category: 'unknown', rawError }
}
