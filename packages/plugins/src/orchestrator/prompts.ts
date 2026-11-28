/**
 * Prompt section builders, tool error envelope helper, and `/plan` event payload parser
 * for `builtin:orchestrator`.
 */
import { isRecord, type PluginToolResultEnvelope } from '@helmx/protocol'
import type { PlanApprovedEventPayload } from '../contracts.js'
import { READ_ONLY_PLANNING_INSPECTION_RULE } from '../shared-planning.js'
import {
  ORCHESTRATOR_EXECUTE_SECTION_ID,
  ORCHESTRATOR_EXIT_PLAN_MODE_TOOL,
  ORCHESTRATOR_HAND_BACK_TOOL,
  ORCHESTRATOR_PLAN_SECTION_ID,
  ORCHESTRATOR_STEP_LIMIT_SECTION_ID,
  type OrchestratorResolvedConfig,
  type OrchestratorRuntimeRecord,
  type OrchestratorTransitionMeta,
} from './contracts.js'

export const PLAN_WORKSPACE_KEEP_TOOLS: ReadonlySet<string> = new Set([ORCHESTRATOR_HAND_BACK_TOOL])

export const ORCHESTRATOR_SECTION_IDS: ReadonlySet<string> = new Set([
  ORCHESTRATOR_PLAN_SECTION_ID,
  ORCHESTRATOR_EXECUTE_SECTION_ID,
  ORCHESTRATOR_STEP_LIMIT_SECTION_ID,
])

export function toolError(message: string, meta?: OrchestratorTransitionMeta): PluginToolResultEnvelope {
  return {
    output: message,
    isError: true,
    ...(meta !== undefined ? { presentationMeta: meta } : {}),
  }
}

export function buildOrchestratorPlanningSection(resolved: OrchestratorResolvedConfig): string {
  const executorLine = resolved.executorThinkingLevel
    ? `\`${resolved.executorModel}\` (thinking: \`${resolved.executorThinkingLevel}\`)`
    : `\`${resolved.executorModel}\``
  return [
    '<orchestrator_planning_mode>',
    `You are currently in the READ-ONLY **Planning Phase** of Orchestrator (\`builtin:orchestrator\`, \`tier/${resolved.orchestratorId}\`). Your Executor counterpart (${executorLine}) is standing by.`,
    READ_ONLY_PLANNING_INSPECTION_RULE,
    `2. Decide whether to handle in place or delegate: if active delegation tools (\`subagent\`, \`SubagentWorkflow\`, \`swarm_dispatch_worker\`, etc.) are present and the task benefits from parallel/isolated execution or verification, stay in Planning Phase and delegate directly. If the task is ready for single-stream file edits, builds/fixes, or final integration in this workspace, call \`${ORCHESTRATOR_EXIT_PLAN_MODE_TOOL}({ plan })\` ALONE (never in parallel with other tools) to hand execution to ${executorLine}.`,
    '3. Keep plans actionable and compact: include exact target files, concrete step-by-step edits, verification criteria, and a concise `Re-plan if:` list so the Executor knows when to call `hand_back_to_planner`. Do not invoke `exit_plan_mode` for pure Q&A turns.',
    '</orchestrator_planning_mode>',
  ].join('\n')
}

export function buildOrchestratorExecutionSection(record: OrchestratorRuntimeRecord): string {
  const budgetNote =
    record.maxExecutionSteps > 0
      ? `Step budget: step ${record.executionStepCount} of ${record.maxExecutionSteps}.`
      : 'Step budget: unlimited.'
  return [
    '<orchestrator_execution_mode>',
    `You are currently in the **Execution Phase** of Orchestrator (\`builtin:orchestrator\`). ${budgetNote}`,
    '- Execute the approved plan cleanly in the workspace using the full toolset and verify your edits.',
    `- Call \`${ORCHESTRATOR_HAND_BACK_TOOL}({ reason, summary })\` ALONE (never in parallel with other tools) if a \`Re-plan if:\` condition triggers, a blocking flaw or missing user clarification prevents safe progress, or you run out of step budget. For normal verified completion, summarize clearly for the user without calling \`${ORCHESTRATOR_HAND_BACK_TOOL}\`.`,
    '</orchestrator_execution_mode>',
  ].join('\n')
}

export function buildStepLimitSection(record: OrchestratorRuntimeRecord): string {
  return [
    '<orchestrator_execution_step_limit>',
    `Execution step budget reached (${record.executionStepCount}/${record.maxExecutionSteps}). Workspace tools have been paused.`,
    `Call \`${ORCHESTRATOR_HAND_BACK_TOOL}({ reason: "step_budget_reached", summary })\` immediately with concise progress, completed edits/checks, and what remains so the Planner can decide the next steps.`,
    '</orchestrator_execution_step_limit>',
  ].join('\n')
}

export function parsePlanApprovedEventPayload(raw: unknown): PlanApprovedEventPayload | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw['conversationId'] !== 'number' || !Number.isSafeInteger(raw['conversationId'])) return undefined
  if (typeof raw['modelSwitched'] !== 'boolean') return undefined
  return {
    conversationId: raw['conversationId'],
    modelSwitched: raw['modelSwitched'],
    ...(typeof raw['model'] === 'string' ? { model: raw['model'] } : {}),
    ...(typeof raw['thinkingLevel'] === 'string' ? { thinkingLevel: raw['thinkingLevel'] } : {}),
    ...(typeof raw['filePath'] === 'string' ? { filePath: raw['filePath'] } : {}),
  }
}
