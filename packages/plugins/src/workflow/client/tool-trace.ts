import { useMemo } from 'react'
import { useConversation, useConversations, usePluginContext, useTimelineToolCalls, isPosInt } from '@helmx/plugin-client'
import type { ToolDetailProps, ToolViewProps } from '@helmx/protocol/browser'
import type { SWITCH_MODEL_APPLIED_COPY } from './copy.js'
import { useT, useWorkflowRunsDoc } from './hooks.js'
import {
  aggregateExecutionNodes, buildExecutionTree, buildLeafNodesForRun, effectiveRunStatus, extractToolMetaLabel,
  isBackgroundWorkflowResultHandle, isLatestSubagentCallForTarget, resolveNodeModelSpec, resolveNodeTitle, resolveRunDisplayName,
  resolveSubagentConversationId, resolveSubagentExecutionMeta, resolveWorkflowRunForTool, resolveWorkflowToolFallbackLabel,
  statusFromConversation, type ExecutionStatus,
} from './models.js'
import { asPlainRecord, inspectString, parseSubagentExecutionInfo, readToolPresentationMeta, readWorkflowRunStatus } from './parsers.js'

type ToolTraceProps = ToolViewProps | ToolDetailProps

const toolCallFailed = (props: ToolTraceProps): boolean => props.status === 'error' || props.isError === true

export function useSubagentToolTrace(props: ToolTraceProps) {
  const ctx = usePluginContext(), { locale } = useT(), conversations = useConversations(), subagentCalls = useTimelineToolCalls('subagent')
  const viewerConvId = props.conversationId ?? ctx.conversationId, { runs } = useWorkflowRunsDoc(viewerConvId)

  const presentationMeta = readToolPresentationMeta(props)
  const execInfo = useMemo(() => parseSubagentExecutionInfo(presentationMeta), [presentationMeta])
  const execMeta = useMemo(() => (viewerConvId !== undefined ? resolveSubagentExecutionMeta({ callId: props.callId, presentationMeta }, viewerConvId, runs) : undefined), [props.callId, presentationMeta, viewerConvId, runs])
  const relatedChildId = useMemo(() => (viewerConvId !== undefined ? resolveSubagentConversationId({ callId: props.callId, input: props.input, presentationMeta }, viewerConvId, conversations) : undefined), [props.callId, props.input, presentationMeta, viewerConvId, conversations])

  const bgRun = execMeta?.run
  const childId = relatedChildId ?? bgRun?.nodes?.[0]?.conversationId ?? execInfo?.conversationId
  const childConv = useConversation(childId, { includeDetail: false, includeLive: false })
  const childSummary = useMemo(() => (childId !== undefined ? (conversations.find((c) => c.id === childId) ?? childConv.summary) : undefined), [childId, conversations, childConv.summary])
  const isLatest = useMemo(
    () => viewerConvId === undefined ? true : isLatestSubagentCallForTarget({ callId: props.callId, timelineCalls: subagentCalls, conversationId: viewerConvId }, childId, conversations, execMeta?.executionId ?? execInfo?.executionId),
    [props.callId, subagentCalls, viewerConvId, childId, conversations, execMeta?.executionId, execInfo?.executionId],
  )

  const isBgHandle = execInfo?.background === true && execInfo.runId !== undefined
  const hasPendingAsk = isLatest && (childConv.pendingAsks.length > 0 || (childSummary?.pendingAskCount ?? 0) > 0)
  const status: ExecutionStatus = useMemo(() => {
    if (hasPendingAsk) return 'blocked'
    if (!isLatest) return execInfo?.status === 'aborted' ? 'aborted' : props.status === 'error' ? 'error' : props.status === 'running' ? 'working' : 'done'
    if (!bgRun && isBgHandle && props.status === 'done' && execInfo?.status === 'running') return 'working'
    if (!bgRun && execInfo?.status === 'aborted' && childSummary?.status !== 'working' && childSummary?.status !== 'blocked') return 'aborted'
    return statusFromConversation(childSummary, bgRun, props.status)
  }, [hasPendingAsk, isLatest, childSummary, bgRun, props.status, isBgHandle, execInfo?.status])

  const inputRec = asPlainRecord(props.input)
  const { label: toolLabel, prompt } = extractToolMetaLabel(inputRec)
  const resolvedTitle = useMemo(() => resolveNodeTitle({ kind: 'agent', conversationId: childId, summary: childSummary, run: bgRun, toolLabel, toolPrompt: prompt }, locale), [childId, childSummary, bgRun, toolLabel, prompt, locale])
  const modelSpec = useMemo(() => {
    const rn = bgRun?.nodes?.[0], model = rn?.model ?? (inputRec ? inspectString(inputRec, 'model') : undefined), thinkingLevel = rn?.thinkingLevel ?? (inputRec ? inspectString(inputRec, 'effort') : undefined)
    return resolveNodeModelSpec({ kind: 'agent', ...(model ? { model } : {}), ...(thinkingLevel ? { thinkingLevel } : {}) }, childSummary)
  }, [inputRec, bgRun?.nodes, childSummary])
  const recordedStatus = readWorkflowRunStatus(presentationMeta?.['status'])
  return { viewerConvId, execInfo, execMeta, childId, childSummary, bgRun, isLatest, isBgHandle, hasPendingAsk, status, resolvedTitle, inputRec, modelSpec, toolLabel, prompt, recordedStatus, callFailed: toolCallFailed(props) }
}

export function useWorkflowToolTrace(props: ToolTraceProps) {
  const ctx = usePluginContext(), { locale } = useT(), conversations = useConversations()
  const viewerConvId = props.conversationId ?? ctx.conversationId, { runs } = useWorkflowRunsDoc(viewerConvId)
  const presentationMeta = readToolPresentationMeta(props)
  const run = useMemo(() => (viewerConvId !== undefined ? resolveWorkflowRunForTool({ callId: props.callId, presentationMeta }, viewerConvId, runs) : undefined), [props.callId, presentationMeta, viewerConvId, runs])
  const subtree = useMemo(() => {
    if (!run) return aggregateExecutionNodes([])
    if (viewerConvId !== undefined && conversations.length > 0) {
      const matched = buildExecutionTree({ rootConversationId: viewerConvId, conversations, runs }).find((n) => n.kind === 'workflow' && n.run?.id === run.id)
      if (matched) return aggregateExecutionNodes(matched.children)
    }
    return aggregateExecutionNodes(buildLeafNodesForRun(run))
  }, [run, viewerConvId, conversations, runs])

  const status: ExecutionStatus = useMemo(() => (run ? effectiveRunStatus(run, subtree) : props.status === 'error' ? 'error' : props.status === 'running' || isBackgroundWorkflowResultHandle(presentationMeta) ? 'working' : 'done'), [run, subtree, props.status, presentationMeta])

  const isBgHandle = !run && isBackgroundWorkflowResultHandle(presentationMeta)
  const title = run ? resolveRunDisplayName(run) : resolveWorkflowToolFallbackLabel(props.input, locale, presentationMeta)
  const runId = run?.id ?? (presentationMeta ? inspectString(presentationMeta, 'runId') : undefined)
  const nodes = run?.nodes ?? []
  return { run, runId, status, title, isBgHandle, recordedStatus: readWorkflowRunStatus(presentationMeta?.['status']), callFailed: toolCallFailed(props), done: nodes.filter((node) => node.status === 'done').length, total: nodes.length }
}

export function readSwitchModelToolTrace(props: ToolTraceProps) {
  const meta = readToolPresentationMeta(props), input = asPlainRecord(props.input)
  const metaOrInput = (key: string) => (meta ? inspectString(meta, key) : undefined) ?? (input ? inspectString(input, key) : undefined)
  const rawMode = meta?.['appliedMode']
  const mode: keyof typeof SWITCH_MODEL_APPLIED_COPY | undefined = rawMode === 'live' || rawMode === 'restarted' || rawMode === 'idle' ? rawMode : undefined
  const conversationId = meta?.['conversationId']
  const attempt = meta?.['attempt']
  return {
    targetConvId: isPosInt(conversationId) ? conversationId : undefined,
    targetRunId: metaOrInput('runId'),
    nodeId: metaOrInput('nodeId'),
    model: metaOrInput('model'),
    effort: mode === undefined ? metaOrInput('effort') : meta ? inspectString(meta, 'effort') : undefined,
    mode,
    attempt: isPosInt(attempt) ? attempt : undefined,
    isRunning: props.status === 'running',
    isError: toolCallFailed(props),
  }
}
