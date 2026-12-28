import { useCallback, useLayoutEffect, useState } from 'react'
import type { AssistantTurnFooterSlotProps } from '@helmx/protocol/browser'
import { usePluginConfig, usePluginContext } from '@helmx/plugin-client'
import { Button, useVisibleSubscription } from '@helmx/ui'
import type { FollowUpConfig, FollowUpResult } from './contracts.js'

interface Attempt {
  modelKey: string
  suggestions?: string[]
}

// The host owns the key for this pane and turn. Paging can detach the view without reviving dismissed suggestions.
const dismissedAnswers = new WeakSet<object>()
const attempts = new WeakMap<object, Attempt>()

export function FollowUpSuggestions({ answerKey, conversation, entryId, active, hasAnswerActions, draftAvailable, insertDraft }: AssistantTurnFooterSlotProps) {
  const { callAction, translate: t } = usePluginContext()
  const { enabled, model, thinkingLevel } = usePluginConfig<FollowUpConfig>()
  const modelRef = model?.trim()
  const modelKey = enabled === true && modelRef ? JSON.stringify([modelRef, thinkingLevel]) : undefined
  const [dismissed, setDismissed] = useState(() => dismissedAnswers.has(answerKey))
  const [result, setResult] = useState(() => attempts.get(answerKey))
  const { id: conversationId, completionSeq } = conversation
  const dismiss = useCallback(() => {
    dismissedAnswers.add(answerKey)
    setDismissed(true)
  }, [answerKey])
  useLayoutEffect(() => { if (!draftAvailable) dismiss() }, [draftAvailable, dismiss])
  useLayoutEffect(() => {
    const attempt = attempts.get(answerKey)
    if (attempt && attempt.modelKey !== modelKey) attempts.delete(answerKey)
  }, [answerKey, modelKey])

  const ready = modelKey !== undefined && !hasAnswerActions && !dismissed && draftAvailable
  const load = useCallback((signal: AbortSignal) => {
    queueMicrotask(() => {
      if (signal.aborted || modelKey === undefined || attempts.get(answerKey)?.modelKey === modelKey) return
      const attempt: Attempt = { modelKey }
      attempts.set(answerKey, attempt)
      void callAction('generate', { conversationId, entryId, completionSeq }, { intent: 'query', signal }).then(response => {
        if (signal.aborted || attempts.get(answerKey) !== attempt) return
        const finished = { ...attempt, suggestions: (response as FollowUpResult).suggestions }
        attempts.set(answerKey, finished)
        setResult(finished)
      }, (error: unknown) => {
        if (error instanceof Error && 'code' in error && error.code === 'follow_up_busy' && attempts.get(answerKey) === attempt) {
          attempts.delete(answerKey)
        }
      })
    })
  }, [answerKey, callAction, conversationId, entryId, completionSeq, modelKey])
  useVisibleSubscription({ active: ready && active, subscribe: load })

  if (!ready || !active || !result || result !== attempts.get(answerKey) || result.modelKey !== modelKey || !result.suggestions?.length) return null
  return (
    <div className="follow-up-suggestions" role="group" aria-label={t({ en: 'Follow-up suggestions', 'zh-CN': '追问建议' })}>
      {result.suggestions.map(suggestion => (
        <Button key={suggestion} variant="ghost" size="sm" className="follow-up-choice" icon="corner-down-right"
          onClick={() => { if (insertDraft(suggestion)) dismiss() }}>
          <span>{suggestion}</span>
        </Button>
      ))}
    </div>
  )
}
