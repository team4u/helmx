/**
 * `/handoff [@profile] <goal>` client flow for builtin:plan. The server is the only place that parses arguments:
 * every non-empty command first asks `handoff_draft` what would be handed off; a goal (any `kind: 'goal'` or non-empty
 * `goal`) always opens an editable confirmation dialog before anything is created, while goal-less plan/context handoffs
 * submit directly and navigate. Pure TS hook module (Fast Refresh compliant).
 */
import { useRef, useState } from 'react'
import { useKeepAliveBoundary, useKeepAliveCleanup } from '@helmx/ui'
import { usePluginContext, type ComposerCommandInvokeMeta } from '@helmx/plugin-client'
import {
  errorMessage, extractHandoffConversationId, isHandoffTargetChangedError, needsConfirmation, parseHandoffDraft, validateHandoffDraftInput,
  type PlanHandoffInputIssue,
} from './models.ts'
import { PLAN_ACTION_HANDOFF, PLAN_ACTION_HANDOFF_DRAFT, type PlanHandoffDraft } from './types.ts'

export type PlanHandoffSessionStatus = 'loading' | 'error' | 'ready' | 'submitting'

export interface PlanHandoffSession {
  conversationId: number
  /** Raw slash arguments the session was started from; Retry replays them (server-side parsing). */
  args: string
  status: PlanHandoffSessionStatus
  /** Inline failure (draft generation or submission). */
  error?: string
  /** `target_changed`: the server refused the confirmed draft because its target moved; regenerate instead of resending. */
  errorKind?: 'failed' | 'target_changed'
  /** Local validation issue of the confirmed title / opening message; never sent to the server. */
  inputIssue?: PlanHandoffInputIssue
  /** Server draft; absent until `handoff_draft` succeeds. */
  draft?: PlanHandoffDraft
  title: string
  text: string
}

export interface PlanHandoffController {
  open: boolean
  session: PlanHandoffSession | null
  /** Composer registry handler; resolves once the confirmation dialog is open (the dialog owns the rest of the flow). */
  handleCommand: (meta?: ComposerCommandInvokeMeta) => boolean | void
  retry: () => void
  setTitle: (title: string) => void
  setText: (text: string) => void
  submit: () => void
  close: () => void
}

export function usePlanHandoff(conversationId: number): PlanHandoffController {
  const ctx = usePluginContext()
  const boundary = useKeepAliveBoundary()
  const [session, setSession] = useState<PlanHandoffSession | null>(null)
  // Only the operation that still owns the dialog may publish a response. A real unmount
  // revokes ownership, while KeepAlive hiding lets direct handoffs finish without navigating.
  const pending = useRef<PlanHandoffSession | null>(null)
  useKeepAliveCleanup(() => { pending.current = null })

  const patch = (change: Partial<PlanHandoffSession>) => setSession(prev => prev && { ...prev, ...change })
  async function run(operation: PlanHandoffSession) {
    pending.current = operation
    setSession(operation)
    const { args } = operation
    try {
      let draft = operation.draft
      const confirmed = !!draft
      if (!draft) {
        const raw = await ctx.callAction(PLAN_ACTION_HANDOFF_DRAFT, { conversationId, args }, { conversationId })
        if (pending.current !== operation) return
        draft = parseHandoffDraft(raw)
        if (!draft) throw new Error('handoff_draft returned an invalid response')
        const prepared = { ...operation, draft, title: draft.title, text: draft.draft }
        if (needsConfirmation(draft)) {
          setSession({ ...prepared, status: 'ready' })
          return
        }
        operation = { ...prepared, status: 'submitting' }
        pending.current = operation
        setSession(operation)
      }
      // 直通和人工确认都钉住服务端解析的目标，目标变更时只能重新生成。
      const raw = await ctx.callAction(PLAN_ACTION_HANDOFF, {
        conversationId: confirmed ? draft.sourceConversationId : conversationId,
        profileId: draft.profileId, expectedScope: draft.scope, expectedNodeId: draft.nodeId, expectedCwd: draft.cwd,
        ...(confirmed && { draft: operation.text, title: operation.title.trim() }),
      }, { conversationId })
      if (pending.current !== operation) return
      setSession(null)
      const id = extractHandoffConversationId(raw)
      if (id !== undefined && !boundary?.isHidden()) ctx.openScreen(`conversation:${id}`)
    } catch (error) {
      if (pending.current === operation) patch({
        status: 'error', error: errorMessage(error),
        errorKind: isHandoffTargetChangedError(error) ? 'target_changed' : 'failed',
      })
    } finally {
      if (pending.current === operation) pending.current = null
    }
  }

  const start = (args: string) => void run({ conversationId, args, status: 'loading', title: '', text: '' })
  return {
    open: session !== null, session,
    handleCommand(meta) {
      const args = meta?.args?.trim()
      if (!args) return false // 无参交回宿主预填 `/handoff `。
      if (!session && !pending.current) start(args)
    },
    retry() { if (session && !pending.current) start(session.args) },
    setTitle: title => patch({ title, inputIssue: undefined }),
    setText: text => patch({ text, inputIssue: undefined }),
    submit() {
      if (!session?.draft || pending.current || session.status === 'submitting' || session.errorKind === 'target_changed') return
      const inputIssue = validateHandoffDraftInput(session.title, session.text)
      if (inputIssue) patch({ inputIssue, error: undefined })
      else void run({ ...session, status: 'submitting', inputIssue: undefined, error: undefined })
    },
    close() {
      if (session?.status === 'submitting' || pending.current?.status === 'submitting') return
      pending.current = null
      setSession(null)
    },
  }
}
