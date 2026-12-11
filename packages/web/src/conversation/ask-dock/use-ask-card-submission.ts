/**
 * Answer / cancel request lifecycle for one AskCard: both requests share the
 * same lock-and-report shape (lock the form while in flight, surface the error
 * in place, and hand focus back to the composer only when this was the last
 * pending ask and focus is not held elsewhere). Answering still goes through
 * asksApi with the ask's expectedStateSeq CAS watermark.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type * as React from 'react'
import type { AskAnswers, AskSpec } from '@helmx/protocol/browser'
import { coreRpc } from '../../lib/api.js'

export type AskSubmitting = 'answer' | 'cancel' | null

interface AskCardSubmissionOptions {
  ask: AskSpec
  formRef: React.RefObject<HTMLFormElement | null>
  hasNextPendingAsk: boolean
  onFocusReturn?: () => void
}

export interface AskCardSubmission {
  submitting: AskSubmitting
  submittingRef: React.RefObject<AskSubmitting>
  submitLocked: boolean
  submitLockedRef: React.RefObject<boolean>
  error: string | null
  submitAnswers: (payload: AskAnswers) => Promise<void>
  cancel: () => Promise<void>
}

function isAskConflictError(err: unknown): boolean {
  if (err === null || typeof err !== 'object') return false
  const candidate = err as { status?: unknown; code?: unknown }
  return (
    candidate.status === 409 &&
    (candidate.code === 'ask_state_conflict' || candidate.code === 'ask_already_settled')
  )
}

export function useAskCardSubmission({
  ask,
  formRef,
  hasNextPendingAsk,
  onFocusReturn,
}: AskCardSubmissionOptions): AskCardSubmission {
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const [submitting, setSubmitting] = useState<AskSubmitting>(null)
  const submittingRef = useRef<AskSubmitting>(submitting)
  submittingRef.current = submitting
  const [error, setError] = useState<string | null>(null)
  const [conflictLock, setConflictLock] = useState<{
    askId: string
    expectedStateSeq: number | undefined
  } | null>(null)
  const askSnapshotRef = useRef({ askId: ask.id, expectedStateSeq: ask.expectedStateSeq })
  askSnapshotRef.current = { askId: ask.id, expectedStateSeq: ask.expectedStateSeq }
  const submitLocked =
    conflictLock !== null &&
    conflictLock.askId === ask.id &&
    conflictLock.expectedStateSeq === ask.expectedStateSeq
  const submitLockedRef = useRef(submitLocked)
  submitLockedRef.current = submitLocked

  const runRequest = useCallback(
    async (
      kind: Exclude<AskSubmitting, null>,
      request: () => Promise<unknown>,
      meta?: { askId: string; expectedStateSeq: number | undefined },
    ): Promise<void> => {
      const hadFocus = formRef.current?.contains(document.activeElement) ?? false
      setSubmitting(kind)
      submittingRef.current = kind
      setError(null)
      try {
        await request()
        if (mountedRef.current && kind === 'answer') {
          setConflictLock(null)
        }
        if (
          !hasNextPendingAsk &&
          (hadFocus || document.activeElement === document.body || document.activeElement === null)
        ) {
          onFocusReturn?.()
        }
      } catch (err) {
        if (kind === 'answer' && meta !== undefined && isAskConflictError(err)) {
          if (
            askSnapshotRef.current.askId === meta.askId &&
            askSnapshotRef.current.expectedStateSeq === meta.expectedStateSeq
          ) {
            submitLockedRef.current = true
          }
          if (mountedRef.current) {
            setConflictLock({ askId: meta.askId, expectedStateSeq: meta.expectedStateSeq })
          }
        }
        if (mountedRef.current) {
          setError(err instanceof Error ? err.message : String(err))
        }
      } finally {
        submittingRef.current = null
        if (mountedRef.current) {
          setSubmitting(null)
        }
      }
    },
    [formRef, hasNextPendingAsk, onFocusReturn],
  )

  const submitAnswers = useCallback(
    (payload: AskAnswers): Promise<void> => {
      if (submitLockedRef.current) return Promise.resolve()
      return runRequest(
        'answer',
        () =>
          coreRpc.call('asks.answer', {
            id: ask.id,
            answers: payload,
            ...(ask.expectedStateSeq !== undefined ? { expectedStateSeq: ask.expectedStateSeq } : {}),
          }),
        { askId: ask.id, expectedStateSeq: ask.expectedStateSeq },
      )
    },
    [ask.id, ask.expectedStateSeq, runRequest],
  )

  const cancel = useCallback(
    (): Promise<void> => runRequest('cancel', () => coreRpc.call('asks.cancel', { id: ask.id })),
    [ask.id, runRequest],
  )

  return { submitting, submittingRef, submitLocked, submitLockedRef, error, submitAnswers, cancel }
}
