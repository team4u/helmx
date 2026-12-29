/**
 * builtin:workflow 模型工具注册：subagent 与 SubagentWorkflow。
 */
import { errorMessageOf, safeResultText, type AgentExecutionInfo, type HelmxPluginContext, type PluginToolContext } from '@helmx/protocol'
import { turnSource } from '../contracts.js'
import { launchReferences } from './references.js'
import { readConversationModelSpec } from './runs/index.js'
import { BACKGROUND_DELEGATION_GUIDELINE, BACKGROUND_STARTED_INSTRUCTION, DIRECT_WORK_GUIDELINE } from '../dispatch-guidelines.js'
import {
  type WorkflowDispatchDeps,
  WorkflowDispatchError,
  executeSubagentDispatch,
  executeWorkflowGraphDispatch,
  presentationExecutionOf,
  subagentInputSchema,
  subagentOutputSchema,
  subagentPresentationMetaSchema,
  workflowOutputSchema,
  workflowPresentationMetaSchema,
  workflowToolInputSchema,
} from './dispatch-core.js'
import { compactObj } from './runs/run-repository.js'
import { executionOf } from './agent-execution.js'

export const SUBAGENT_TOOL_NAME = 'subagent' as const
export const SUBAGENT_WORKFLOW_TOOL_NAME = 'SubagentWorkflow' as const

function toolOutput(value: unknown, backgroundStatus?: string) {
  const blocks = [{ type: 'text' as const, text: safeResultText(value) }]
  if (backgroundStatus === 'running') blocks.push({ type: 'text', text: BACKGROUND_STARTED_INSTRUCTION })
  return blocks
}

type DispatchMeta = { label?: string; model?: string; effort?: string }

export function registerWorkflowTools(ctx: HelmxPluginContext, deps: WorkflowDispatchDeps): void {
  const { workflows } = deps

  function failure(kind: 'workflow' | 'subagent', error: unknown, context: PluginToolContext, resolved?: AgentExecutionInfo, dispatchMeta?: DispatchMeta) {
    if (workflows.isHostClosing() && workflows.isAutoRecoverOnRestart() && context.signal?.aborted) throw error
    const rejected = error instanceof WorkflowDispatchError && resolved === undefined
    const message = errorMessageOf(error)
    const result = rejected ? error.toolResult : message
    const execution = resolved !== undefined ? executionOf(resolved) : undefined
    const suffix = execution === undefined ? '' : `\n${safeResultText({ execution })}`
    return {
      output: [{ type: 'text' as const, text: `${kind}_failed: ${message}${suffix}` }],
      isError: true,
      structuredOutput: kind === 'workflow' ? { ok: false, summary: result } : compactObj({ ok: false, result, execution }),
      presentationMeta: rejected ? { ok: false } : compactObj({
        ok: false, status: 'failed', ...dispatchMeta, execution: presentationExecutionOf(execution),
      }),
    }
  }

  ctx.tool<Record<string, unknown>>({
    name: SUBAGENT_TOOL_NAME,
    replay: 'safe',
    promptGuidelines: [DIRECT_WORK_GUIDELINE, BACKGROUND_DELEGATION_GUIDELINE],
    description: 'Delegate one self-contained subtask. Use distinct labels for intentional parallel copies. Steer via builtin:workflow.steer.',
    inputSchema: subagentInputSchema,
    structuredOutputSchema: subagentOutputSchema,
    presentationMetaSchema: subagentPresentationMetaSchema,
    async execute(args, context) {
      let resolved: AgentExecutionInfo | undefined
      // Compact history can omit the entire argument object when the prompt is large.
      const dispatchMeta: DispatchMeta = { label: typeof args.label === 'string' ? args.label.trim().slice(0, 200) || undefined : undefined }
      try {
        const payload = await executeSubagentDispatch(ctx, deps, args, {
          conversationId: context.conversationId,
          source: turnSource(ctx, context),
          callId: context.callId,
          signal: context.signal,
          onResolved(info) {
            resolved = info
            // Capture the launch model before a hot switch can change the child summary.
            if (info.conversationId !== undefined) {
              const { model, thinkingLevel } = readConversationModelSpec(ctx.host, info.conversationId)
              if (model) Object.assign(dispatchMeta, { model, effort: thinkingLevel })
            }
            const execution = executionOf(info)
            context.setAbortFallback?.({
              output: safeResultText({ ok: false, status: 'aborted', execution }),
              presentationMeta: compactObj({ ok: false, status: 'aborted', ...dispatchMeta, execution: presentationExecutionOf(execution) }),
            })
          },
        })
        const background = 'background' in payload
        return {
          output: toolOutput(payload, background ? payload.status : undefined),
          structuredOutput: payload,
          presentationMeta: compactObj({
            ok: true,
            ...(background ? { background, runId: payload.runId, status: payload.status } : { status: 'completed' }),
            ...dispatchMeta,
            execution: presentationExecutionOf(payload.execution),
          }),
        }
      } catch (error) {
        return failure('subagent', error, context, resolved, dispatchMeta)
      }
    },
  })

  ctx.tool<Record<string, unknown>>({
    name: SUBAGENT_WORKFLOW_TOOL_NAME,
    replay: 'safe',
    promptGuidelines: [DIRECT_WORK_GUIDELINE, BACKGROUND_DELEGATION_GUIDELINE],
    description: 'Run a fixed JS graph with parallel branches, gates, reuse or replay. Choose one source or resumeFromRunId. DSL guide in workflow skill.',
    inputSchema: workflowToolInputSchema,
    structuredOutputSchema: workflowOutputSchema,
    presentationMetaSchema: workflowPresentationMetaSchema,
    async execute(args, context) {
      try {
        const payload = await executeWorkflowGraphDispatch(deps, args, { ...context, source: turnSource(ctx, context), turnReferences: launchReferences(context) })
        const { summary: run, background } = payload
        return {
          output: toolOutput(background ? payload : run, background ? run.status : undefined),
          ...(!payload.ok ? { isError: true } : {}),
          structuredOutput: payload,
          presentationMeta: compactObj({
            ok: payload.ok, background: background || undefined, runId: run.id, status: run.status,
            label: run.name.trim().slice(0, 200) || undefined,
          }),
        }
      } catch (error) {
        return failure('workflow', error, context)
      }
    },
  })
}
