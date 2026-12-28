import { useMemo } from 'react'
import { useConversation, useTimelineToolCalls, isPosInt } from '@helmx/plugin-client'
import type { ToolDetailProps } from '@helmx/protocol/browser'
import type { SWITCH_MODEL_APPLIED_COPY } from './copy.js'
import { workflowChildLinkKey } from '../task-scope.js'
import { useWorkflowExecutionConversations } from './execution-conversations.js'
import { useT, useWorkflowRunsDoc } from './hooks.js'
import { useWorkflowChildLinks } from './task-scope.js'
import {
  aggregateExecutionNodes, buildExecutionTree, buildLeafNodesForRun, effectiveRunStatus, extractToolMetaLabel,
  isBackgroundWorkflowResultHandle, parseResumeConvId, resolveNodeTitle, resolveRunDisplayName,
  resolveSubagentConversationId, resolveSubagentExecutionMeta, resolveWorkflowRunForTool, resolveWorkflowToolFallbackLabel,
  statusFromRun,
} from './models.js'
import { asPlainRecord, inspectString, parseSubagentExecutionInfo, readToolPresentationMeta, readWorkflowRunStatus } from './parsers.js'

export const toolCallFailed = (props: ToolDetailProps): boolean => props.status === 'error' || props.isError === true

function workflowInput(props: ToolDetailProps, action: string) {
  const args = asPlainRecord(props.input)
  return args?.actionId === `builtin:workflow.${action}` ? asPlainRecord(args.input) : args
}

export function useSubagentToolTrace(props: ToolDetailProps) {
  const { locale } = useT(), subagentCalls = useTimelineToolCalls('subagent')
  const viewerConvId = props.conversationId, { runs } = useWorkflowRunsDoc(viewerConvId)

  const presentationMeta = readToolPresentationMeta(props)
  const inputRec = workflowInput(props, 'subagent')
  const execInfo = useMemo(() => parseSubagentExecutionInfo(presentationMeta), [presentationMeta])
  const execMeta = useMemo(() => resolveSubagentExecutionMeta({ callId: props.callId, presentationMeta }, viewerConvId, runs), [props.callId, presentationMeta, viewerConvId, runs])
  const bgRun = execMeta.run
  const recordedId = execInfo?.conversationId ?? bgRun?.nodes?.[0]?.conversationId
  const canDiscover = recordedId === undefined && execMeta.executionId === undefined && presentationMeta?.ok !== false
  const resumeId = canDiscover ? parseResumeConvId(inputRec) : undefined
  const lookup = useWorkflowChildLinks(viewerConvId, canDiscover && resumeId === undefined && props.callId
    ? [{ parentConversationId: viewerConvId, parentToolCallId: props.callId }] : [])
  const link = props.callId ? lookup.byPair?.get(workflowChildLinkKey(viewerConvId, props.callId)) : undefined
  const candidateId = recordedId ?? (isPosInt(resumeId) ? resumeId : link?.match === 'unique' ? link.conversationId : undefined)
  const childConv = useConversation(candidateId, { includeDetail: false, includeLive: false })
  const summary = childConv.summary
  const childSummary = summary && (recordedId !== undefined || (summary.parentConversationId === viewerConvId &&
    (resumeId !== undefined || summary.parentToolCallId === props.callId))) ? summary : undefined
  const childId = childSummary?.id
  // Only the open detail needs to check for a later call targeting this child.
  const isLatest = useMemo(() => {
    if (childId === undefined) return true
    const current = subagentCalls.findIndex(call => call.callId === props.callId)
    if (current === -1) return true
    const target = childSummary ? [childSummary] : []
    return !subagentCalls.some((call, i) => i > current && resolveSubagentConversationId(call, viewerConvId, target) === childId)
  }, [childId, childSummary, props.callId, subagentCalls, viewerConvId])

  const background = bgRun !== undefined || execInfo?.background === true
  const hasPendingAsk = isLatest && childSummary !== undefined && (childSummary.status === 'blocked' || childConv.pendingAsks.length > 0 || childSummary.pendingAskCount > 0)
  const { label: toolLabel, prompt } = extractToolMetaLabel(inputRec)
  const title = (presentationMeta && inspectString(presentationMeta, 'label')) ?? toolLabel ?? resolveNodeTitle({ kind: 'agent', conversationId: childId, summary: childSummary, run: bgRun, toolPrompt: prompt }, locale).text
  const recordedStatus = readWorkflowRunStatus(presentationMeta?.['status'])
  return {
    execInfo, execMeta, childId, childSummary, bgRun, isLatest, background, hasPendingAsk, title, inputRec, prompt, recordedStatus,
    linkMatch: link?.match, linkLoading: lookup.loading, linkError: lookup.error ?? childConv.loadError,
    retryLink: lookup.error !== undefined ? lookup.retry : childConv.reload,
  }
}

export function useWorkflowToolTrace(props: ToolDetailProps) {
  const { locale } = useT()
  const viewerConvId = props.conversationId, { runs } = useWorkflowRunsDoc(viewerConvId)
  const presentationMeta = readToolPresentationMeta(props)
  const run = useMemo(() => resolveWorkflowRunForTool({ callId: props.callId, presentationMeta }, viewerConvId, runs), [props.callId, presentationMeta, viewerConvId, runs])
  const running = run?.status === 'running'
  const { input, error: linkError, retry: retryLink } = useWorkflowExecutionConversations(running ? viewerConvId : undefined, runs, run?.id)
  const status = useMemo(() => {
    if (!run) return undefined
    if (!running) return statusFromRun(run)
    const matched = input && buildExecutionTree(input).find(node => node.kind === 'workflow' && node.run?.id === run.id)
    return effectiveRunStatus(run, aggregateExecutionNodes(matched?.children ?? buildLeafNodesForRun(run)))
  }, [run, running, input])

  const background = isBackgroundWorkflowResultHandle(presentationMeta)
  const title = run ? resolveRunDisplayName(run) : resolveWorkflowToolFallbackLabel(workflowInput(props, 'run_graph'), locale, presentationMeta)
  const runId = run?.id ?? (presentationMeta ? inspectString(presentationMeta, 'runId') : undefined)
  const nodes = run?.nodes ?? []
  return { run, runId, status, title, background, linkError, retryLink, recordedStatus: readWorkflowRunStatus(presentationMeta?.['status']), done: nodes.filter((node) => node.status === 'done').length, total: nodes.length }
}

export function readSwitchModelToolTrace(props: ToolDetailProps) {
  const meta = readToolPresentationMeta(props), input = workflowInput(props, 'switch_model')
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
