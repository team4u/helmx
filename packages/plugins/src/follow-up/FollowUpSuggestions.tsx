import { useCallback, useRef, useState } from 'react'
import type { AssistantTurnFooterSlotProps } from '@helmx/protocol/browser'
import { usePluginConfig, usePluginContext } from '@helmx/plugin-client'
import { Button, useVisibleSubscription } from '@helmx/ui'

export function FollowUpSuggestions({ conversation, entryId, active, hasAnswerActions, draftAvailable, insertDraft }: AssistantTurnFooterSlotProps) {
  const { callAction, translate: t } = usePluginContext()
  const { enabled, model } = usePluginConfig<{ enabled?: boolean; model?: string }>()
  const modelRef = model?.trim()
  const [dismissed, setDismissed] = useState(false)
  const [result, setResult] = useState<{ model: string; suggestions: string[] }>()
  const started = useRef(false)
  const { id: conversationId, completionSeq } = conversation
  // The host keys the contribution by answer. Clearing a draft should not revive its suggestions.
  if (!draftAvailable && !dismissed) setDismissed(true)

  const ready = enabled === true && !!modelRef && !hasAnswerActions && !dismissed && draftAvailable
  const load = useCallback((signal: AbortSignal) => {
    queueMicrotask(() => {
      if (signal.aborted || started.current || !modelRef) return
      started.current = true
      void callAction('generate', { conversationId, entryId, completionSeq }, { intent: 'query', signal }).then(response => {
        if (!signal.aborted) setResult({ model: modelRef, suggestions: (response as { suggestions: string[] }).suggestions })
      }, () => { /* Optional suggestions must not interrupt reading or sending. */ })
    })
  }, [callAction, conversationId, entryId, completionSeq, modelRef])
  useVisibleSubscription({ active: ready && active, subscribe: load })

  if (!ready || !active || !result || result.model !== modelRef || result.suggestions.length === 0) return null
  return (
    <div className="follow-up-suggestions" role="group" aria-label={t({ en: 'Follow-up suggestions', 'zh-CN': '追问建议' })}>
      {result.suggestions.map(suggestion => (
        <Button key={suggestion} variant="ghost" size="sm" className="follow-up-choice" icon="corner-down-right"
          onClick={() => { if (insertDraft(suggestion)) setDismissed(true) }}>
          <span>{suggestion}</span>
        </Button>
      ))}
    </div>
  )
}
