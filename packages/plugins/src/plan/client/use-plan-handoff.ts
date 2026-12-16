/**
 * `/handoff [@profile] <goal>` client flow for builtin:plan. The server is the only place that parses arguments:
 * every non-empty command first asks `handoff_draft` what would be handed off; a goal (any `kind: 'goal'` or non-empty
 * `goal`) always opens an editable confirmation dialog before anything is created, while goal-less plan/context handoffs
 * submit directly and navigate. Pure TS hook module (Fast Refresh compliant).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useKeepAliveBoundary, useKeepAliveCleanup } from '@helmx/ui'
import { usePluginContext, type ComposerCommandInvokeMeta } from '@helmx/plugin-client'
import {
  errorMessage, extractHandoffConversationId, isHandoffTargetChangedError, parseHandoffDraft, validateHandoffDraftInput,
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

interface HandoffFlowState { open: boolean; session: PlanHandoffSession | null }

const handoffTarget = (conversationId: number) => `conversation:${conversationId}`

export function usePlanHandoff(conversationId: number): PlanHandoffController {
  const ctx = usePluginContext()
  const boundary = useKeepAliveBoundary()
  const boundaryRef = useRef(boundary)
  boundaryRef.current = boundary

  const [state, setState] = useState<HandoffFlowState>({ open: false, session: null })
  const stateRef = useRef(state)
  stateRef.current = state
  // 请求序号：每次新请求 / 关闭 / 切换会话递增，迟到响应按序号丢弃。
  const seqRef = useRef(0)
  // 在途提交的请求序号（null = 空闲）；按序号归属，迟到的旧提交不会误清新提交的占用。
  const submitSeqRef = useRef<number | null>(null)
  // 真实卸载（插件停用 / 会话编辑器移除，含隐藏期间被清理）后丢弃一切在途结果：直通路径不得在卸载后仍创建会话。
  // KeepAlive 隐藏不触发该清理，唤醒后仍可继续确认。
  const aliveRef = useRef(true)
  useKeepAliveCleanup(() => { aliveRef.current = false })
  // 开发态 StrictMode 会模拟 setup → cleanup → setup：上面的清理会被触发一次，必须在 setup 阶段恢复，否则真实入口下所有草稿结果都被丢弃。
  useEffect(() => { aliveRef.current = true }, [])
  // 会话切换即丢弃在途结果并关闭弹窗：迟到响应不得作用于新的会话。
  const conversationIdRef = useRef(conversationId)
  if (conversationIdRef.current !== conversationId) {
    conversationIdRef.current = conversationId
    seqRef.current += 1
    submitSeqRef.current = null
    stateRef.current = { open: false, session: null }
    setState(stateRef.current)
  }

  const navigate = useCallback((nextId: number | undefined): void => {
    if (nextId !== undefined && aliveRef.current && boundaryRef.current?.isHidden() !== true) ctx.openScreen(handoffTarget(nextId))
  }, [ctx])

  // 提交（直通与已确认草稿）只能发往 draft 解析出的 (nodeId, cwd)：期间目标环境被改动时服务端拒绝改投（409 handoff_target_changed）。
  const confirmedDraftInput = useCallback((draft: PlanHandoffDraft, draftText: string, title: string): Record<string, unknown> => ({
    conversationId: draft.sourceConversationId, profileId: draft.profileId, draft: draftText, title, expectedNodeId: draft.nodeId, expectedCwd: draft.cwd,
  }), [])

  const sendHandoff = useCallback((sourceId: number, input: Record<string, unknown>, seq: number): void => {
    submitSeqRef.current = seq
    const isCurrent = (): boolean => {
      if (submitSeqRef.current === seq) submitSeqRef.current = null
      return seq === seqRef.current && conversationIdRef.current === sourceId
    }
    void ctx
      .callAction(PLAN_ACTION_HANDOFF, input, { conversationId: sourceId })
      .then((raw) => {
        if (!isCurrent()) return
        seqRef.current += 1
        setState({ open: false, session: null })
        navigate(extractHandoffConversationId(raw))
      })
      .catch((err: unknown) => {
        if (!isCurrent()) return
        setState((prev) => ({
          open: prev.open,
          session: prev.session ? { ...prev.session, status: 'error', error: errorMessage(err), errorKind: isHandoffTargetChangedError(err) ? 'target_changed' : 'failed', inputIssue: undefined } : null,
        }))
      })
  }, [ctx, confirmedDraftInput, navigate])

  const startDraft = useCallback((args: string): void => {
    const sourceId = conversationIdRef.current
    const seq = ++seqRef.current
    submitSeqRef.current = null
    setState({ open: true, session: { conversationId: sourceId, args, status: 'loading', title: '', text: '' } })
    const isCurrent = (): boolean => aliveRef.current && seq === seqRef.current && conversationIdRef.current === sourceId
    void ctx
      .callAction(PLAN_ACTION_HANDOFF_DRAFT, { conversationId: sourceId, args }, { conversationId: sourceId })
      .then((raw) => {
        if (!isCurrent()) return
        const draft = parseHandoffDraft(raw)
        if (draft === undefined) throw new Error('handoff_draft returned an invalid response')
        if (draft.kind === 'goal' || draft.goal !== '') {
          // 显式目标（含已有计划）：一律先出可编辑草稿，确认后才创建会话。
          setState({ open: true, session: { conversationId: sourceId, args, status: 'ready', draft, title: draft.title, text: draft.draft } })
          return
        }
        // 无目标的计划 / 上下文交接：确定性直通并跳转；同样带上解析锚点，目标环境在期间被改动则拒绝改投。
        setState({ open: true, session: { conversationId: sourceId, args, status: 'submitting', draft, title: draft.title, text: draft.draft } })
        sendHandoff(sourceId, { conversationId: sourceId, profileId: draft.profileId, expectedNodeId: draft.nodeId, expectedCwd: draft.cwd }, seq)
      })
      .catch((err: unknown) => {
        if (isCurrent()) setState({ open: true, session: { conversationId: sourceId, args, status: 'error', error: errorMessage(err), title: '', text: '' } })
      })
  }, [ctx, sendHandoff])

  const handleCommand = useCallback((meta?: ComposerCommandInvokeMeta): boolean | void => {
    const args = meta?.args?.trim() ?? ''
    // 无参：交回宿主在输入框预填 `/handoff `。
    if (args === '') return false
    // 弹窗已打开（生成中 / 待确认 / 提交中）时忽略重复触发。
    if (stateRef.current.open) return
    startDraft(args)
  }, [startDraft])

  const close = useCallback((): void => {
    if (submitSeqRef.current !== null) return
    seqRef.current += 1
    setState((prev) => (prev.open ? { open: false, session: prev.session } : prev))
  }, [])

  const retry = useCallback((): void => {
    const session = stateRef.current.session
    if (session && submitSeqRef.current === null) startDraft(session.args)
  }, [startDraft])

  const patchSession = useCallback((patch: Partial<PlanHandoffSession>): void => {
    setState((prev) => (prev.session ? { open: prev.open, session: { ...prev.session, ...patch } } : prev))
  }, [])

  const setTitle = useCallback((title: string): void => { patchSession({ title, inputIssue: undefined }) }, [patchSession])
  const setText = useCallback((text: string): void => { patchSession({ text, inputIssue: undefined }) }, [patchSession])

  const submit = useCallback((): void => {
    const session = stateRef.current.session
    // 目标环境已变化：旧锚点不得重发，只能重新生成草稿后再人工确认。
    if (!session?.draft || session.status === 'submitting' || session.errorKind === 'target_changed' || submitSeqRef.current !== null) return
    const issue = validateHandoffDraftInput(session.title, session.text)
    if (issue !== undefined) { patchSession({ inputIssue: issue, error: undefined }); return }
    patchSession({ status: 'submitting', inputIssue: undefined, error: undefined })
    sendHandoff(session.conversationId, confirmedDraftInput(session.draft, session.text, session.title.trim()), seqRef.current)
  }, [confirmedDraftInput, patchSession, sendHandoff])

  return { open: state.open, session: state.session, handleCommand, retry, setTitle, setText, submit, close }
}
