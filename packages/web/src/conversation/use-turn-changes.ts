import { useMemo } from 'react'
import { isJsonObject, readToolChange, resourceKey, type ConversationDetail, type ConversationEntry } from '@helmx/protocol/browser'
import type { PluginClientConversationPort } from '@helmx/plugin-client'
import { conversationsApi } from '../lib/api.js'
import { useConversationTreeWorkspaces } from '../lib/store-context.js'
import { useTimelineItems } from './conversation-pane/pane-hooks.js'
import { checkEditToolResult } from './edit-diff-model.js'
import { collectTurnChanges } from './turn-touched-files.js'

const EMPTY_ENTRIES: readonly ConversationEntry[] = []

/** Project the same scoped, rewind-aware turns as the conversation, including settled external traces. */
export function useTurnChanges(detail: ConversationDetail | undefined) {
  const id = detail?.id
  const cwd = detail?.cwd
  const treeWorkspaces = useConversationTreeWorkspaces(id)
  const items = useTimelineItems({ conversationId: id ?? 0, detail, detailEntries: detail?.entries ?? EMPTY_ENTRIES, working: false, compacting: false })
  return useMemo(() => id === undefined ? [] : collectTurnChanges(items, { conversationId: id, conversationCwd: cwd, treeWorkspaces }),
    [items, id, cwd, treeWorkspaces])
}

export class MissingEditReceipt extends Error {}

export const loadTurnEditDiff: PluginClientConversationPort['loadTurnEditDiff'] = async (conversationId, file, edit, signal) => {
  if (!edit.deferredResult) return edit.diff
  const { entryId, callId, toolName } = edit.deferredResult
  const entry = await conversationsApi.getEntry(conversationId, entryId, { signal })
  const messages = entry.id === entryId && entry.kind === 'pi.tool-result' ? entry.model : undefined
  const receipt = messages?.filter(isJsonObject).find(message =>
    (message.role === 'toolResult' || message.role === 'tool') && message.toolName === toolName && message.toolCallId === callId,
  )
  if (receipt && receipt.isError !== true) {
    if (file.reference) {
      const change = readToolChange(receipt.details, { pluginId: file.reference.provider, spec: { change: 'edit' } })
      if (change && 'diff' in change && change.replaced && resourceKey(change.reference) === resourceKey(file.reference)) return change.diff
    } else if (toolName === 'edit') {
      const checked = checkEditToolResult(receipt.details)
      if (!checked.ok) throw new Error(checked.reason)
      if (checked.value.replaced) return checked.value.diff
    }
  }
  throw new MissingEditReceipt(`Missing or mismatched edit receipt #${entryId}`)
}
