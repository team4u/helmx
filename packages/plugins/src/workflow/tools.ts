/**
 * builtin:workflow 模型工具注册：subagent 与 SubagentWorkflow。
 */
import { safeResultText, type AgentExecutionInfo, type HelmxPluginContext } from '@helmx/protocol'
import type { WorkflowRunSummary } from '../contracts.js'
import { BACKGROUND_DELEGATION_GUIDELINE, BACKGROUND_SETTLEMENT_RULE, BACKGROUND_STARTED_INSTRUCTION, DIRECT_WORK_GUIDELINE } from '../dispatch-guidelines.js'
import type { BackgroundPolicy } from './background.js'
import {
  InflightSubagentRegistry,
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
import type { WorkflowService } from './runs/index.js'
import { compactObj } from './runs/run-repository.js'

export { executionOf }

export const SUBAGENT_TOOL_NAME = 'subagent' as const
export const SUBAGENT_WORKFLOW_TOOL_NAME = 'SubagentWorkflow' as const
export const WORKFLOW_DISPATCH_TOOL_NAMES: readonly string[] = [SUBAGENT_TOOL_NAME, SUBAGENT_WORKFLOW_TOOL_NAME]

export interface WorkflowToolDeps {
  workflows: WorkflowService
  assertCanSpawn(conversationId: number): void
  resolveBackground: BackgroundPolicy['resolveBackground']
  inflightSubagents?: InflightSubagentRegistry
  syncRunsDoc?: () => void
}

const backgroundStartedBlocks = (status: string): Array<{ type: 'text'; text: string }> =>
  status === 'running' ? [{ type: 'text' as const, text: BACKGROUND_STARTED_INSTRUCTION }] : []

function workflowPresentationMeta(run: Pick<WorkflowRunSummary, 'id' | 'status' | 'name'>, background = false): Record<string, unknown> {
  const failed = run.status === 'failed' || run.status === 'aborted'
  const label = run.name.trim().slice(0, 200)
  return compactObj({
    ok: background ? true : !failed,
    background: background ? true : undefined,
    runId: run.id,
    status: run.status,
    label: label !== '' ? label : undefined,
  })
}

export function registerWorkflowTools(ctx: HelmxPluginContext, deps: WorkflowToolDeps): void {
  const { workflows, assertCanSpawn, resolveBackground, syncRunsDoc } = deps
  const coreDeps = {
    workflows,
    assertCanSpawn,
    resolveBackground,
    inflightSubagents: deps.inflightSubagents ?? new InflightSubagentRegistry(),
    syncRunsDoc,
  }

  ctx.tool({
    name: SUBAGENT_TOOL_NAME,
    replay: 'safe',
    promptGuidelines: [
      DIRECT_WORK_GUIDELINE,
      BACKGROUND_DELEGATION_GUIDELINE,
      'Use subagent for one self-contained subtask that returns a single result (for an isolated code change, pass isolation: "worktree" and give the child non-overlapping ownership); never use subagent for a full-conversation handoff to another profile (load the relevant handoff skill via load_skill instead); use SubagentWorkflow only when a fixed graph genuinely needs parallel branches, staged gates, reusable saved runs, or checkpoint replay; use a peer collaboration board when available for open-ended multi-round peer collaboration.',
    ],
    description:
      'Spawn a subagent for one self-contained task (use SubagentWorkflow for fixed graphs that truly need parallelism, gates, reuse, or replay). Omit background by default: human conversations auto-run in background and automated sessions run synchronously (parallel calls in one turn run concurrently); never pass background: true. ' +
      `A background call returns a started handle, not a completed result: end your turn instead of waiting — ${BACKGROUND_SETTLEMENT_RULE}. ` +
      'Concurrent identical calls are rejected (pass distinct label values for parallel probes). See load_skill({ skillId: "workflow", path: "references/subagents.md" }).',
    inputSchema: subagentInputSchema,
    structuredOutputSchema: subagentOutputSchema,
    presentationMetaSchema: subagentPresentationMetaSchema,
    async execute(args, context) {
      let resolved: AgentExecutionInfo | undefined
      try {
        const outcome = await executeSubagentDispatch(
          ctx,
          coreDeps,
          args as Record<string, unknown>,
          compactObj({
            conversationId: context.conversationId,
            callId: context.callId,
            signal: context.signal,
            onResolved: (info: AgentExecutionInfo) => {
              resolved = info
              const execMeta = presentationExecutionOf(info)
              context.setAbortFallback?.({
                output: safeResultText({ ok: false, status: 'aborted', execution: executionOf(info) }),
                presentationMeta: compactObj({ ok: false, status: 'aborted', execution: execMeta }),
              })
            },
          }),
        )
        const execMeta = outcome.execution !== undefined ? presentationExecutionOf(outcome.execution) : undefined
        if (outcome.kind === 'background') {
          return {
            output: [{ type: 'text' as const, text: safeResultText(outcome.payload) }, ...backgroundStartedBlocks(outcome.status)],
            structuredOutput: outcome.payload,
            presentationMeta: compactObj({ ok: true, background: true, runId: outcome.runId, status: outcome.status, execution: execMeta }),
          }
        }
        return {
          output: [{ type: 'text' as const, text: safeResultText(outcome.payload) }],
          structuredOutput: outcome.payload,
          presentationMeta: compactObj({ ok: true, status: 'completed', execution: execMeta }),
        }
      } catch (error) {
        if (workflows.isHostClosing() && workflows.isAutoRecoverOnRestart() && context.signal?.aborted) throw error
        if (error instanceof WorkflowDispatchError && resolved === undefined) {
          return {
            output: [{ type: 'text' as const, text: `subagent_failed: ${error.toolMessage}` }],
            isError: true,
            structuredOutput: { ok: false, result: error.toolResult },
            presentationMeta: { ok: false },
          }
        }
        const message = error instanceof Error ? error.message : String(error)
        const execMeta = resolved !== undefined ? presentationExecutionOf(resolved) : undefined
        const errorText = resolved !== undefined ? `subagent_failed: ${message}\n${safeResultText({ execution: executionOf(resolved) })}` : `subagent_failed: ${message}`
        return {
          output: [{ type: 'text' as const, text: errorText }],
          isError: true,
          structuredOutput: compactObj({ ok: false, result: message, execution: resolved !== undefined ? executionOf(resolved) : undefined }),
          presentationMeta: compactObj({ ok: false, status: 'failed', execution: execMeta }),
        }
      }
    },
  })

  ctx.tool({
    name: SUBAGENT_WORKFLOW_TOOL_NAME,
    replay: 'safe',
    promptGuidelines: [
      DIRECT_WORK_GUIDELINE,
      BACKGROUND_DELEGATION_GUIDELINE,
      'Reserve SubagentWorkflow for a fixed graph that genuinely needs parallel branches, staged gates, reusable saved runs, or checkpoint replay; a fixed sequence of steps alone is not a reason — do the steps in the current turn. Not for a single self-contained subtask (subagent) or open-ended peer negotiation (peer collaboration board when available). Read load_skill({ skillId: "workflow", path: "references/dsl.md" }) before writing non-trivial scripts.',
    ],
    description:
      'Run a deterministic SubagentWorkflow JS script when the execution graph is fixed upfront and genuinely needs parallelism, gates, reuse, or checkpoint replay (not merely a fixed sequence of steps). Provide exactly one of script, scriptPath, name, or skill ({ skillId, path }) (or only resumeFromRunId to replay). ' +
      'Omit background by default: human conversations auto-run in background and automated sessions run synchronously (parallel calls in one turn run concurrently); never pass background: true. ' +
      `A background call returns a started handle, not a completed result: end your turn instead of waiting — ${BACKGROUND_SETTLEMENT_RULE}.`,
    inputSchema: workflowToolInputSchema,
    structuredOutputSchema: workflowOutputSchema,
    presentationMetaSchema: workflowPresentationMetaSchema,
    async execute(args, context) {
      try {
        const outcome = await executeWorkflowGraphDispatch(
          coreDeps,
          args as Record<string, unknown>,
          compactObj({ conversationId: context.conversationId, callId: context.callId, signal: context.signal }),
        )
        if (outcome.kind === 'background') {
          return {
            output: [{ type: 'text' as const, text: safeResultText(outcome.payload) }, ...backgroundStartedBlocks(outcome.run.status)],
            structuredOutput: outcome.payload,
            presentationMeta: workflowPresentationMeta(outcome.run, true),
          }
        }
        const failed = outcome.run.status === 'failed' || outcome.run.status === 'aborted'
        return {
          output: [{ type: 'text' as const, text: safeResultText(outcome.run) }],
          ...(failed ? { isError: true } : {}),
          structuredOutput: { ok: !failed, summary: outcome.run },
          presentationMeta: workflowPresentationMeta(outcome.run),
        }
      } catch (error) {
        if (workflows.isHostClosing() && workflows.isAutoRecoverOnRestart() && context.signal?.aborted) throw error
        const isDisp = error instanceof WorkflowDispatchError
        const message = isDisp ? error.toolMessage : error instanceof Error ? error.message : String(error)
        return {
          output: [{ type: 'text' as const, text: `workflow_failed: ${message}` }],
          isError: true,
          structuredOutput: { ok: false, summary: isDisp ? error.toolResult : message },
          presentationMeta: isDisp ? { ok: false } : { ok: false, status: 'failed' },
        }
      }
    },
  })
}
