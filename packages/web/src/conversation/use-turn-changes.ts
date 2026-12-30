import { useEffect, useMemo, useState } from 'react'
import { isJsonObject, readToolChange, resourceKey, type ConversationDetail, type ConversationEntry } from '@helmx/protocol/browser'
import type { TurnTouchedFile, TurnTouchedFileEdit } from '@helmx/plugin-client'
import { conversationsApi } from '../lib/api.js'
import { errorText } from '../lib/error-text.js'
import { useWebLocale } from '../i18n/use-web-locale.js'
import { useConversationTreeWorkspaces, useGroupedUi } from '../lib/store-context.js'
import { useTimelineItems } from './conversation-pane/pane-hooks.js'
import { checkEditToolResult } from './edit-diff-model.js'
import { collectTurnChanges } from './turn-touched-files.js'

const EMPTY_ENTRIES: readonly ConversationEntry[] = []

/** Project the same scoped, rewind-aware turns as the conversation, including settled external traces. */
export function useTurnChanges(detail: ConversationDetail | undefined) {
  const id = detail?.id
  const cwd = detail?.cwd
  const ui = useGroupedUi()
  const treeWorkspaces = useConversationTreeWorkspaces(id)
  const items = useTimelineItems({ conversationId: id ?? 0, detail, detailEntries: detail?.entries ?? EMPTY_ENTRIES, working: false, compacting: false })
  return useMemo(() => id === undefined ? [] : collectTurnChanges(items, { conversationId: id, conversationCwd: cwd, treeWorkspaces, ui }),
    [items, id, cwd, treeWorkspaces, ui])
}

function matchingEdit(entry: ConversationEntry, entryId: number, callId: string, toolName: string, provider?: string, identity?: string): TurnTouchedFileEdit | undefined {
  if (entry.id !== entryId || entry.kind !== 'pi.tool-result') return
  const receipt = entry.model?.filter(isJsonObject).find(message =>
    (message.role === 'toolResult' || message.role === 'tool') && message.toolName === toolName && message.toolCallId === callId,
  )
  if (!receipt || receipt.isError === true) return
  if (provider) {
    const change = readToolChange(receipt.details, { pluginId: provider, spec: { change: 'edit' } })
    if (change && 'diff' in change && change.replaced && resourceKey(change.reference) === identity) return { diff: change.diff, hints: change.hints }
  } else if (toolName === 'edit') {
    const checked = checkEditToolResult(receipt.details)
    if (!checked.ok) throw new Error(checked.reason)
    if (checked.value.replaced) return { diff: checked.value.diff }
  }
}

/** Keep pending reads stable when a new message rebuilds the timeline. */
export function useTurnEditDiff(conversationId: number, file: TurnTouchedFile, edit: TurnTouchedFileEdit) {
  const { t } = useWebLocale()
  const { entryId, callId, toolName } = edit.deferredResult ?? {}
  const provider = file.reference?.provider
  const identity = file.reference && resourceKey(file.reference)
  const [attempt, setAttempt] = useState(0)
  const key = JSON.stringify([conversationId, entryId, callId, toolName, identity, attempt])
  const [loaded, setLoaded] = useState<{ key: string; result?: TurnTouchedFileEdit; error?: string }>()
  useEffect(() => {
    if (!entryId || !callId || !toolName) return
    const controller = new AbortController()
    const { signal } = controller
    void conversationsApi.getEntry(conversationId, entryId, { signal }).then(entry => {
      if (!signal.aborted) setLoaded({ key, result: matchingEdit(entry, entryId, callId, toolName, provider, identity) })
    }).catch(error => {
      if (!signal.aborted) setLoaded({ key, error: errorText(error) })
    })
    return () => controller.abort()
  }, [conversationId, entryId, callId, toolName, provider, identity, key])
  const state = loaded?.key === key ? loaded : undefined
  const result = edit.deferredResult ? state?.result : edit
  const error = state && !result && entryId ? state.error ?? t('conv.diff.missingResult', { id: entryId }) : undefined
  return { diff: result?.diff, hints: result?.hints, error, retry: () => setAttempt(n => n + 1) }
}
