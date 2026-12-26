/**
 * builtin:workflow 模型工具注册：subagent 与 SubagentWorkflow。
 */
import { safeResultText, type AgentExecutionInfo, type HelmxPluginContext, type PluginToolContext } from '@helmx/protocol'
import { turnInputIds } from '../contracts.js'
import { readConversationModelSpec } from './runs/index.js'
import { BACKGROUND_DELEGATION_GUIDELINE, BACKGROUND_STARTED_INSTRUCTION, DIRECT_WORK_GUIDELINE } from '../dispatch-guidelines.js'
import {
  type WorkflowDispatchDeps,
  WorkflowDispatchError,
  executeSubagentDispatch,
  executeWorkflowGraphDispatch,
  executionOf,
  presentationExecutionOf,
  subagentInputSchema,
  subagentOutputSchema,
  subagentPresentationMetaSchema,
  workflowOutputSchema,
  workflowPresentationMetaSchema,
  workflowToolInputSchema,
} from './dispatch-core.js'
import { compactObj } from './runs/run-repository.js'

export { executionOf }

export const SUBAGENT_TOOL_NAME = 'subagent' as const
export const SUBAGENT_WORKFLOW_TOOL_NAME = 'SubagentWorkflow' as const
export const WORKFLOW_DISPATCH_TOOL_NAMES: readonly string[] = [SUBAGENT_TOOL_NAME, SUBAGENT_WORKFLOW_TOOL_NAME]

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
    const message = error instanceof Error ? error.message : String(error)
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
    promptGuidelines: [
      DIRECT_WORK_GUIDELINE,
      BACKGROUND_DELEGATION_GUIDELINE,
      'Use subagent for one self-contained subtask that returns a single result (for an isolated code change, pass isolation: "worktree" and give the child non-overlapping ownership); never use subagent for a full-conversation handoff to another profile (load the relevant handoff skill via load_skill instead); use SubagentWorkflow only when a fixed graph genuinely needs parallel branches, staged gates, reusable saved runs, or checkpoint replay; use a peer collaboration board when available for open-ended multi-round peer collaboration.',
    ],
    description:
      'Spawn a subagent for one self-contained task (use SubagentWorkflow for fixed graphs that truly need parallelism, gates, reuse, or replay). ' +
      'Omit background by default: human conversations start in the background and return a started handle (not a completed result) with automatic settlement delivery, while automated sessions run synchronously (parallel calls in one turn run concurrently); never pass background: true. ' +
      'Concurrent identical calls are rejected (pass distinct label values for parallel probes). See load_skill({ skillId: "workflow", path: "references/subagents.md" }).',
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
          inputIds: turnInputIds(context),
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
    promptGuidelines: [
      DIRECT_WORK_GUIDELINE,
      BACKGROUND_DELEGATION_GUIDELINE,
      'Reserve SubagentWorkflow for a fixed graph that genuinely needs parallel branches, staged gates, reusable saved runs, or checkpoint replay; a fixed sequence of steps alone is not a reason — do the steps in the current turn. Not for a single self-contained subtask (subagent) or open-ended peer negotiation (peer collaboration board when available). Read load_skill({ skillId: "workflow", path: "references/dsl.md" }) before writing non-trivial scripts.',
    ],
    description:
      'Run a deterministic SubagentWorkflow JS script when the execution graph is fixed upfront and genuinely needs parallelism, gates, reuse, or checkpoint replay (not merely a fixed sequence of steps). Provide exactly one of script, scriptPath, name, reference (request approval for an @ workflow), or skill ({ skillId, path }) (or only resumeFromRunId to replay). ' +
      'Omit background by default: human conversations start in the background and return a started handle (not a completed result) with automatic settlement delivery, while automated sessions run synchronously (parallel calls in one turn run concurrently); never pass background: true.',
    inputSchema: workflowToolInputSchema,
    structuredOutputSchema: workflowOutputSchema,
    presentationMetaSchema: workflowPresentationMetaSchema,
    async execute(args, context) {
      try {
        const payload = await executeWorkflowGraphDispatch(deps, args, { ...context, inputIds: turnInputIds(context) })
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
