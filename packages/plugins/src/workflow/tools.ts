/**
 * builtin:workflow 模型工具注册：subagent 与 SubagentWorkflow。
 *
 * - subagent：单子代理派生（人类默认后台建 Run，自动化同步走 ctx.host.spawnAgent 不污染 runs）；
 * - SubagentWorkflow：DSL 确定性编排脚本执行（内联 / 文件 / 已保存定义 / 续跑）。
 *
 * 核心校验、去重、恢复与执行逻辑由 `./dispatch-core.ts` 共享，本文件完整保留原生 `ctx.tool`
 * 专属的 `callId` 去重、重启原位 `reattach`、`setAbortFallback` 与 `presentationMetaSchema`
 * `<ExecutionCard>` 投影。
 */
import {
  safeResultText,
  type AgentExecutionInfo,
  type HelmxPluginContext,
} from '@helmx/protocol'
import type { WorkflowRunSummary } from '../contracts.js'
import {
  BACKGROUND_DELEGATION_GUIDELINE,
  BACKGROUND_STARTED_INSTRUCTION,
  DIRECT_WORK_GUIDELINE,
} from '../dispatch-guidelines.js'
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

export { executionOf }

/** 派工模型工具名：注册、派工能力声明与 UI 投影的唯一来源（消费者不得散落硬编码）。 */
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

function subagentError(text: string, result: string) {
  return {
    output: [{ type: 'text' as const, text }],
    isError: true,
    structuredOutput: { ok: false, result },
    presentationMeta: { ok: false },
  }
}

function workflowError(text: string, summary: string, status?: string) {
  return {
    output: [{ type: 'text' as const, text }],
    isError: true,
    structuredOutput: { ok: false, summary },
    presentationMeta: status !== undefined ? { ok: false, status } : { ok: false },
  }
}

function workflowPresentationMeta(
  run: Pick<WorkflowRunSummary, 'id' | 'status' | 'name'>,
  background = false,
): Record<string, unknown> {
  const failed = run.status === 'failed' || run.status === 'aborted'
  const trimmedName = run.name.trim()
  const label = trimmedName.length > 200 ? trimmedName.slice(0, 200) : trimmedName
  return {
    ok: background ? true : !failed,
    ...(background ? { background: true } : {}),
    runId: run.id,
    status: run.status,
    ...(label !== '' ? { label } : {}),
  }
}

/** 仅对仍在 running 的后台句柄追加「未完成、等自动汇报、不要轮询」提示；终态重放不得谎称仍在执行。 */
function backgroundStartedBlocks(status: string): Array<{ type: 'text'; text: string }> {
  return status === 'running' ? [{ type: 'text' as const, text: BACKGROUND_STARTED_INSTRUCTION }] : []
}

function workflowResultEnvelope(run: WorkflowRunSummary) {
  const failed = run.status === 'failed' || run.status === 'aborted'
  return {
    output: [{ type: 'text' as const, text: safeResultText(run) }],
    ...(failed ? { isError: true } : {}),
    structuredOutput: { ok: !failed, summary: run },
    presentationMeta: workflowPresentationMeta(run),
  }
}

function workflowBackgroundHandle(run: WorkflowRunSummary) {
  const payload = { ok: true, background: true, summary: run }
  return {
    // 第二段只面向模型：明确「已启动、未完成、等自动汇报、不要轮询」；structuredOutput/presentationMeta 保持纯数据。
    // 已终态的重放句柄不再谎称「仍在执行」。
    output: [
      { type: 'text' as const, text: safeResultText(payload) },
      ...backgroundStartedBlocks(run.status),
    ],
    structuredOutput: payload,
    presentationMeta: workflowPresentationMeta(run, true),
  }
}

export function registerWorkflowTools(ctx: HelmxPluginContext, deps: WorkflowToolDeps): void {
  const { workflows, assertCanSpawn, resolveBackground, syncRunsDoc } = deps
  const inflightSubagents = deps.inflightSubagents ?? new InflightSubagentRegistry()
  const coreDeps = { workflows, assertCanSpawn, resolveBackground, inflightSubagents, syncRunsDoc }

  // ---- 模型工具：subagent ----
  ctx.tool({
    name: SUBAGENT_TOOL_NAME,
    replay: 'safe',
    // 默认「自己做」必须留在每回合可见的指引里：技能手册按需加载，抵不过三个派工工具各自的无条件推荐。
    // 派工门槛与「人类后台 / 自动化同步」的区分由 dispatch-guidelines 单一来源提供，swarm 指引共用同一套规则。
    // background 操作细则由 background 参数描述与技能手册承载，不在此重复。
    promptGuidelines: [
      DIRECT_WORK_GUIDELINE,
      BACKGROUND_DELEGATION_GUIDELINE,
      'Use subagent for one self-contained subtask that returns a single result (for an isolated code change, pass isolation: "worktree" and give the child non-overlapping ownership); never use subagent for a full-conversation handoff to another profile (load the relevant handoff skill via load_skill instead); use SubagentWorkflow only when a fixed graph genuinely needs parallel branches, staged gates, reusable saved runs, or checkpoint replay; use a peer collaboration board when available for open-ended multi-round peer collaboration.',
    ],
    description:
      'Spawn a subagent for one self-contained task (use SubagentWorkflow for fixed graphs that truly need parallelism, gates, reuse, or replay). Omit background by default: human conversations auto-run in background and auto-report; automated sessions run synchronously (and parallel calls in one turn run concurrently); never pass background: true. A background call returns a started handle, not a completed result — wait for the automatic report instead of polling. Concurrent identical calls are rejected (pass distinct label values for parallel probes). See load_skill({ skillId: "workflow", path: "references/subagents.md" }).',
    inputSchema: subagentInputSchema,
    structuredOutputSchema: subagentOutputSchema,
    presentationMetaSchema: subagentPresentationMetaSchema,
    async execute(args, context) {
      let resolved: AgentExecutionInfo | undefined
      const recordAbortFallback = (info: AgentExecutionInfo): void => {
        const exec = executionOf(info)
        const execMeta = presentationExecutionOf(info)
        context.setAbortFallback?.({
          output: safeResultText({ ok: false, status: 'aborted', execution: exec }),
          presentationMeta: {
            ok: false,
            status: 'aborted',
            ...(execMeta !== undefined ? { execution: execMeta } : {}),
          },
        })
      }

      try {
        const outcome = await executeSubagentDispatch(ctx, coreDeps, args as Record<string, unknown>, {
          conversationId: context.conversationId,
          ...(context.callId !== undefined ? { callId: context.callId } : {}),
          ...(context.signal !== undefined ? { signal: context.signal } : {}),
          onResolved: (info) => {
            resolved = info
            recordAbortFallback(info)
          },
        })

        if (outcome.kind === 'background') {
          const execMeta =
            outcome.execution !== undefined ? presentationExecutionOf(outcome.execution) : undefined
          return {
            // 第二段只面向模型：后台句柄是「已启动」而非「已完成」，等自动汇报，不要轮询或 resume。
            output: [
              { type: 'text' as const, text: safeResultText(outcome.payload) },
              ...backgroundStartedBlocks(outcome.status),
            ],
            structuredOutput: outcome.payload,
            presentationMeta: {
              ok: true,
              background: true,
              runId: outcome.runId,
              status: outcome.status,
              ...(execMeta !== undefined ? { execution: execMeta } : {}),
            },
          }
        }

        const execMeta =
          outcome.execution !== undefined ? presentationExecutionOf(outcome.execution) : undefined
        return {
          output: [{ type: 'text' as const, text: safeResultText(outcome.payload) }],
          structuredOutput: outcome.payload,
          presentationMeta: {
            ok: true,
            status: 'completed',
            ...(execMeta !== undefined ? { execution: execMeta } : {}),
          },
        }
      } catch (error) {
        if (workflows.isHostClosing() && workflows.isAutoRecoverOnRestart() && context.signal?.aborted) {
          throw error
        }
        if (error instanceof WorkflowDispatchError && resolved === undefined) {
          return subagentError(`subagent_failed: ${error.toolMessage}`, error.toolResult)
        }
        const message = error instanceof Error ? error.message : String(error)
        const execMeta = resolved !== undefined ? presentationExecutionOf(resolved) : undefined
        const errorText =
          resolved !== undefined
            ? `subagent_failed: ${message}\n${safeResultText({ execution: executionOf(resolved) })}`
            : `subagent_failed: ${message}`
        return {
          output: [{ type: 'text' as const, text: errorText }],
          isError: true,
          structuredOutput: {
            ok: false,
            result: message,
            ...(resolved !== undefined ? { execution: executionOf(resolved) } : {}),
          },
          presentationMeta: {
            ok: false,
            status: 'failed',
            ...(execMeta !== undefined ? { execution: execMeta } : {}),
          },
        }
      }
    },
  })

  // ---- 模型工具：SubagentWorkflow ----
  ctx.tool({
    name: SUBAGENT_WORKFLOW_TOOL_NAME,
    replay: 'safe',
    promptGuidelines: [
      DIRECT_WORK_GUIDELINE,
      BACKGROUND_DELEGATION_GUIDELINE,
      'Reserve SubagentWorkflow for a fixed graph that genuinely needs parallel branches, staged gates, reusable saved runs, or checkpoint replay; a fixed sequence of steps alone is not a reason — do the steps in the current turn. Not for a single self-contained subtask (subagent) or open-ended peer negotiation (peer collaboration board when available). Read load_skill({ skillId: "workflow", path: "references/dsl.md" }) before writing non-trivial scripts.',
    ],
    description:
      'Run a deterministic SubagentWorkflow JS script when the execution graph is fixed upfront and genuinely needs parallelism, gates, reuse, or checkpoint replay (not merely a fixed sequence of steps). Provide exactly one of script, scriptPath, name, or skill ({ skillId, path }) (or only resumeFromRunId to replay). Omit background by default: human conversations auto-run in background and auto-report; automated sessions run synchronously (and parallel calls in one turn run concurrently); never pass background: true. A background call returns a started handle, not a completed result — wait for the automatic report instead of polling.',
    inputSchema: workflowToolInputSchema,
    structuredOutputSchema: workflowOutputSchema,
    presentationMetaSchema: workflowPresentationMetaSchema,
    async execute(args, context) {
      try {
        const outcome = await executeWorkflowGraphDispatch(coreDeps, args as Record<string, unknown>, {
          conversationId: context.conversationId,
          ...(context.callId !== undefined ? { callId: context.callId } : {}),
          ...(context.signal !== undefined ? { signal: context.signal } : {}),
        })
        if (outcome.kind === 'background') {
          return workflowBackgroundHandle(outcome.run)
        }
        return workflowResultEnvelope(outcome.run)
      } catch (error) {
        if (workflows.isHostClosing() && workflows.isAutoRecoverOnRestart() && context.signal?.aborted) {
          throw error
        }
        if (error instanceof WorkflowDispatchError) {
          return workflowError(`workflow_failed: ${error.toolMessage}`, error.toolResult)
        }
        const message = error instanceof Error ? error.message : String(error)
        return workflowError(`workflow_failed: ${message}`, message, 'failed')
      }
    },
  })
}
