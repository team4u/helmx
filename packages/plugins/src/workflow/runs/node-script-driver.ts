/**
 * runs/node-script-driver.ts — Standalone driver for target-native Node.js scripts (`meta.runtime: "node"`).
 *
 * Streams live redacted stdout/stderr into `ActiveRun` + `WorkflowNodeState.streamOutput`,
 * persists bounded output & structured JSON result through `core.executeSettlement`, and honestly
 * marks interrupted/failed single-process runs as non-resumable (`missing_execution_handle`, use `[Re-run]`).
 */
import { HelmxError, errorMessageOf, type ConversationSummary } from '@helmx/protocol'
import type { WorkflowNodeState } from '../../contracts.js'
import type { RunCoordinatorCore } from './active-runs.js'
import { runTargetNodeScript, type RunNodeScriptOutput } from './node-script-runner.js'
import { classifyRunFailureCode } from './resumability.js'
import { formatResultPreview } from './run-repository.js'
import type { ActiveRun, DslWorkflowRunHeader } from './types.js'

const NODE_EVENT_INTERVAL_MS = 250

export interface NodeScriptLaunchParams {
  script: string
  args: unknown
  nodeId: string
  cwd?: string
  timeoutMs?: number
}

export class NodeScriptRunDriver {
  constructor(private readonly core: RunCoordinatorCore) {}

  driveNodeScriptRun(
    run: ActiveRun,
    parent: ConversationSummary | undefined,
    params: NodeScriptLaunchParams,
  ): void {
    const header = run.header as DslWorkflowRunHeader
    const startedAt = Date.now()
    const scriptNode: WorkflowNodeState = {
      id: 'script-0',
      kind: 'script',
      status: 'running',
      label: header.name,
      nodeId: params.nodeId,
      ...(params.cwd !== undefined ? { effectiveCwd: params.cwd } : {}),
      startedAt,
    }
    run.nodesByIndex.set(0, { ...scriptNode })

    const emitLiveUpdate = (): void => {
      if (run.pendingEventTimer !== undefined) {
        clearTimeout(run.pendingEventTimer)
        run.pendingEventTimer = undefined
      }
      run.lastEventAt = Date.now()
      this.core.emitEventSafe('workflow.updated', { run: this.core.liveSummaryOf(run) })
    }
    const scheduleLiveUpdate = (): void => {
      const now = Date.now()
      if (now - run.lastEventAt >= NODE_EVENT_INTERVAL_MS) {
        emitLiveUpdate()
      } else if (run.pendingEventTimer === undefined) {
        run.pendingEventTimer = setTimeout(emitLiveUpdate, NODE_EVENT_INTERVAL_MS - (now - run.lastEventAt))
      }
    }

    emitLiveUpdate()

    const { host, redact } = this.core.deps
    void (async () => {
      let result: RunNodeScriptOutput | undefined
      let failure: unknown
      try {
        result = await runTargetNodeScript({
          name: header.name,
          script: params.script,
          args: params.args,
          nodeId: params.nodeId,
          ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
          ...(params.timeoutMs !== undefined ? { timeoutMs: params.timeoutMs } : {}),
          signal: run.abort.signal,
          host,
          redact,
          onOutput: (snapshot) => {
            if (run.abort.signal.aborted || run.suspended === true) return
            run.detail.liveOutput = snapshot
            scriptNode.streamOutput = snapshot
            run.nodesByIndex.set(0, { ...scriptNode })
            scheduleLiveUpdate()
          },
        })
      } catch (error) {
        failure = error
      }

      await this.core.executeSettlement(run, {
        applyOutcome: (hostClosing) => {
          const suspending = this.core.isRunSuspending(run) && result === undefined
          if (suspending) {
            header.status = 'running'
            header.phase = 'suspended'
            return { suspending: true }
          }
          const finishedAt = Date.now()
          if (result !== undefined) {
            scriptNode.status = 'done'
            scriptNode.settledAt = finishedAt
            scriptNode.durationMs = Math.max(0, finishedAt - startedAt)
            if (result.output !== '') scriptNode.streamOutput = result.output
            if (result.result !== undefined) scriptNode.output = result.result
            run.nodesByIndex.set(0, { ...scriptNode })

            header.status = 'completed'
            header.phase = 'settled'
            header.settledAt = finishedAt
            header.updatedAt = finishedAt
            delete header.error
            delete header.errorCode
            delete header.resumable
            delete header.nonResumableCode
            if (result.result !== undefined) {
              run.detail.result = result.result
              header.hasResult = true
              const preview = formatResultPreview(result.result)
              if (preview !== '') header.resultPreview = preview
              else delete header.resultPreview
            }
            if (result.output !== '') {
              run.detail.liveOutput = result.output
            }
          } else {
            const isAborted =
              hostClosing ||
              run.userAborted === true ||
              run.abort.signal.aborted ||
              (failure instanceof HelmxError && failure.code === 'aborted')
            const safeError = redact(failure !== undefined ? errorMessageOf(failure) : 'node script failed')
            const errorCode = isAborted ? 'aborted' : classifyRunFailureCode(failure, safeError, 'node_script_failed')

            scriptNode.status = isAborted ? 'aborted' : 'failed'
            scriptNode.settledAt = finishedAt
            scriptNode.durationMs = Math.max(0, finishedAt - startedAt)
            scriptNode.error = safeError
            if (run.detail.liveOutput !== undefined) scriptNode.streamOutput = run.detail.liveOutput
            run.nodesByIndex.set(0, { ...scriptNode })

            header.status = isAborted ? 'aborted' : 'failed'
            header.phase = 'settled'
            header.settledAt = finishedAt
            header.updatedAt = finishedAt
            header.error = safeError
            header.errorCode = errorCode
            header.resumable = false
            header.nonResumableCode = 'missing_execution_handle'
          }
          run.detail.nodes = this.core.orderedNodesOf(run)
          header.nodes = run.detail.nodes
          return { suspending: false }
        },
        getNotifyInfo: () => ({
          ...(parent !== undefined ? { parentConversationId: parent.id } : {}),
        }),
      })
    })()
  }
}
