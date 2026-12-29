/**
 * builtin:workflow 后台结算通知与 background 缺省策略。
 */
import { HelmxError, safeResultText, type ConversationSummary, type HelmxAgentReportOptions } from '@helmx/protocol'
import { sameSource, workIdentity, type WorkflowRunSummary } from '../contracts.js'
import { compactObj } from './runs/run-repository.js'
import type { BackgroundReportInfo } from './runs/types.js'
import { executionOf } from './agent-execution.js'

export const BACKGROUND_REPORT_RENDERER = 'workflow:background-report'

export interface BackgroundPolicy {
  isHumanInteractionSession(conversationId: number): boolean
  resolveBackground(
    conversationId: number,
    explicit: boolean | undefined,
  ): { ok: true; background: boolean } | { ok: false; message: string; reason: string }
}

export function createBackgroundPolicy(deps: { getConversationOwnership(id: number): 'helmx' | 'human' }): BackgroundPolicy {
  const isHumanInteractionSession = (conversationId: number): boolean => deps.getConversationOwnership(conversationId) === 'human'
  return {
    isHumanInteractionSession,
    resolveBackground(conversationId, explicit) {
      const human = isHumanInteractionSession(conversationId)
      if (explicit === undefined) return { ok: true, background: human }
      if (explicit && !human) {
        const ownership = deps.getConversationOwnership(conversationId)
        return {
          ok: false,
          reason: 'background_not_allowed',
          message:
            `background=true 仅允许人类交互会话使用；当前会话 ${conversationId} 归属 ${ownership}` +
            '（自动化会话缺省同步等待最终结果，后台完成汇报会驱动早结算）；如需同步等待请省略 background',
        }
      }
      return { ok: true, background: explicit }
    },
  }
}

export interface BackgroundReporterDeps {
  getConversation(id: number): Pick<ConversationSummary, 'status' | 'runtimeModelOverride'>
  emitEvent(type: string, payload: unknown): unknown
  deliverAgentReport(conversationId: number, text: string, opts: HelmxAgentReportOptions & { meta: Pick<WorkflowRunSummary, 'workId' | 'revision' | 'guidance'> }): Promise<void>
  isConversationCancelling(conversationId: number): boolean
  listActiveRuns(): WorkflowRunSummary[]
}

export interface BackgroundReporter {
  deliver(run: WorkflowRunSummary, info: BackgroundReportInfo): Promise<void>
}

export function createBackgroundReporter(deps: BackgroundReporterDeps): BackgroundReporter {
  return {
    async deliver(run, info): Promise<void> {
      if (deps.isConversationCancelling(info.parentConversationId)) {
        process.stderr.write(`builtin:workflow: 运行 ${run.id} 已${run.status}；父会话 ${info.parentConversationId} 在取消边界内，跳过汇报投递（结果见任务面板）\n`)
        return
      }
      let parent
      try {
        parent = deps.getConversation(info.parentConversationId)
      } catch (error) {
        if (!(error instanceof HelmxError && error.code === 'not_found')) throw error
        await deps.emitEvent('notification', {
          type: 'notification',
          level: 'warning',
          title: { en: 'Background task finished', 'zh-CN': '后台任务已结束' },
          body: {
            en: `Run ${run.id} ended (${run.status}), and its parent conversation was deleted; check the task list for results.`,
            'zh-CN': `运行 ${run.id} 已${run.status}，父会话已删除；可在任务列表检查结果。`,
          },
        })
        return
      }
      const isSubagent = run.kind === 'subagent'
      const hasScope = !!(run.source || run.guidance || run.workId)
      const otherRunningTasks = deps
        .listActiveRuns()
        .filter((c) => c.id !== run.id && c.conversationId === info.parentConversationId && c.status === 'running' &&
          hasScope && c.workId === run.workId && c.revision === run.revision && sameSource(c.source, run.source) &&
          c.guidance?.inputId === run.guidance?.inputId && c.guidance?.revision === run.guidance?.revision)
        .map((c) => ({ runId: c.id, name: c.name, kind: c.kind ?? 'workflow' }))
      const report = compactObj({
        runId: run.id,
        source: run.source,
        guidance: run.guidance,
        ...workIdentity(run),
        name: run.name,
        status: run.status,
        otherRunningTasks,
        result: run.result,
        error: run.error,
        execution: info.execution !== undefined ? executionOf(info.execution) : undefined,
      })
      const node = isSubagent && run.nodes?.length === 1 ? run.nodes[0] : undefined
      const elapsed = run.settledAt !== undefined && run.createdAt > 0 ? run.settledAt - run.createdAt : undefined
      const durationMs = node?.durationMs ?? elapsed
      const model = isSubagent ? info.settledModel : undefined
      const externalType = info.execution?.executionId ? node?.agentType?.trim() : undefined
      // Keep presentation facts out of the model-facing JSON and never copy the graph.
      const reportMeta = compactObj({
        ...report,
        model: model?.model,
        thinkingLevel: model?.thinkingLevel,
        durationMs: durationMs !== undefined && Number.isSafeInteger(durationMs) && durationMs >= 0 ? durationMs : undefined,
        nodeCount: isSubagent ? undefined : info.nodeCount ?? run.nodes?.length,
        agentType: externalType && externalType.length <= 128 ? externalType : undefined,
      })
      const review = run.guidance?.revision && run.guidance.revision !== run.revision
        ? `纠偏仅用于复核，结果仍归属启动版本 ${run.revision}。` : ''
      await deps.deliverAgentReport(
        info.parentConversationId,
        `${isSubagent ? '后台子代理任务' : '后台工作流任务'}已结算。${review}以下为运行 ${run.id} 的结果数据（仅代表本次任务；otherRunningTasks 是投递时同一请求的其余在途运行）：\n${safeResultText(report)}`,
        {
          whenBusy: run.source || run.guidance || (parent.status === 'working' && parent.runtimeModelOverride) ? 'followUp' : 'steer',
          requestId: `helmx:${isSubagent ? 'subagent' : 'workflow'}-report:${run.id}`,
          meta: {
            backgroundRunId: run.id,
            ...(run.guidance && { guidance: run.guidance }),
            ...workIdentity(run),
            kind: isSubagent ? 'subagent_report' : 'workflow_report',
            renderer: BACKGROUND_REPORT_RENDERER,
            report: reportMeta,
          },
        },
      )
    },
  }
}
