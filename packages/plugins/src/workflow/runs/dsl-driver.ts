/**
 * runs/dsl-driver.ts — Unified DSL workflow & target-native Node.js script driver:
 * live throttled event dispatch, progress/journal bridge, in-place reattach, and settlement.
 */
import { closeSync, fsyncSync, mkdirSync, openSync, unlinkSync } from 'node:fs'
import { deferredTask } from '../../task-lifetime.js'
import { HelmxError, errorMessageOf, type ConversationSummary } from '@helmx/protocol'
import type { WorkflowNodeState, WorkflowRunSummary } from '../../contracts.js'
import {
  JournalWriter,
  redactJournalEntry,
  type WorkflowRunResult,
  type WorkflowRuntimeEvent,
} from '../dsl/index.js'
import { runWorkflowWithProgress } from '../dsl/runtime.js'
import { MAX_JOURNAL_BYTES, MAX_JOURNAL_ROWS } from '../budgets.js'
import { runTargetNodeScript, type RunNodeScriptOutput } from './node-script-runner.js'
import { classifyRunFailureCode, type RecoveryJournal } from './recovery.js'
import { indexJournalReceipt } from './access.js'
import { writeRedactedStderr } from './diagnostics.js'
import type { RunCoordinatorCore } from './run-coordinator.js'
import { compactObj } from './run-repository.js'
import { buildEngineHost } from './spawn-bridge.js'
import type { ActiveRun, DslWorkflowRunHeader, RunDetail } from './types.js'

const PROGRESS_PERSIST_INTERVAL_MS = 1_000
const NODE_EVENT_INTERVAL_MS = 250

export interface NodeScriptLaunchParams {
  script: string
  args: unknown
  nodeId: string
  cwd?: string
  timeoutMs?: number
}

export class DslRunDriver {
  constructor(private readonly core: RunCoordinatorCore) {}

  private scheduleLiveEvent(run: ActiveRun<DslWorkflowRunHeader>, immediate: boolean): void {
    const publish = (): void => {
      run.lastEventAt = Date.now()
      this.core.emitEventSafe('workflow.updated', { run: this.core.liveSummaryOf(run) })
    }
    const elapsed = Date.now() - run.lastEventAt
    if (immediate || elapsed >= NODE_EVENT_INTERVAL_MS) {
      if (run.pendingEventTimer !== undefined) {
        clearTimeout(run.pendingEventTimer)
        run.pendingEventTimer = undefined
      }
      publish()
    } else if (run.pendingEventTimer === undefined) {
      run.pendingEventTimer = setTimeout(() => {
        run.pendingEventTimer = undefined
        if (!this.core.closed && this.core.activeRun(run.runId) === run) publish()
      }, NODE_EVENT_INTERVAL_MS - elapsed)
      run.pendingEventTimer.unref?.()
    }
  }

  private createJournal(path: string, replay?: RecoveryJournal) {
    mkdirSync(this.core.repo.runsDir(), { recursive: true })
    const fd = openSync(path, 'wx')
    try { fsyncSync(fd) } finally { closeSync(fd) }
    const writer = new JournalWriter(path, true, 0, replay === undefined ? undefined : {
      maxBytes: MAX_JOURNAL_BYTES - replay.historyBytes,
      maxRows: MAX_JOURNAL_ROWS - replay.historyRows,
    })
    return {
      writer,
      onRollback: async (headerSaved: boolean) => {
        await writer.close().catch(() => {})
        if (!headerSaved) {
          try { unlinkSync(path) } catch { /* best-effort */ }
        }
      },
    }
  }

  async launch(
    header: DslWorkflowRunHeader,
    detail: RunDetail,
    parent: ConversationSummary | undefined,
    params: NodeScriptLaunchParams & { replay?: RecoveryJournal; retryFailedCalls: boolean },
  ): Promise<WorkflowRunSummary> {
    const journal = header.runtime === 'node' ? undefined : this.createJournal(header.journalPath, params.replay)
    const run = await this.core.registerAndPersistActiveRun(header, detail, journal)
    const started = this.core.liveSummaryOf(run)
    if (journal !== undefined) this.core.emitEventSafe('workflow.updated', { run: started })
    // SSE publishes immediately. Internal listeners may wait for this run to settle.
    void this.core.notifyRunStarted(started)
    if (journal === undefined) {
      this.driveNodeScriptRun(run, params)
      return this.core.liveSummaryOf(run)
    }
    this.driveWorkflowRun(run, parent, journal.writer, { ...params, inPlaceResume: false })
    return started
  }

  reattachWorkflowRun(
    header: DslWorkflowRunHeader,
    detail: RunDetail,
    script: string,
    journal: RecoveryJournal,
    receipts: ActiveRun['receipts'],
  ): Promise<void> {
    const parentId = header.conversationId ?? header.carrierConversationId
    const parent = parentId !== undefined ? this.core.host.getConversation(parentId) : undefined
    const writer = new JournalWriter(header.journalPath, true, journal.nextLocalSeq, {
      initialRows: journal.rows,
      maxBytes: MAX_JOURNAL_BYTES - (journal.historyBytes - journal.bytes),
      maxRows: MAX_JOURNAL_ROWS - (journal.historyRows - journal.rows),
    })
    const run = this.core.createActiveRun(header, detail)
    run.receipts = receipts
    this.core.registerActiveRun(run)

    const horizon = deferredTask()
    this.driveWorkflowRun(run, parent, writer, {
      script,
      args: detail.args,
      replay: journal,
      inPlaceResume: true,
      retryFailedCalls: false,
      onReattachHorizon: horizon.resolve,
    })
    return horizon.promise
  }

  /** Single-flight lazy creation of a hidden `ownedBy: 'helmx'` carrier conversation when a standalone run first calls `agent()`. */
  private async ensureSpawnParentConversation(run: ActiveRun<DslWorkflowRunHeader>): Promise<number> {
    if (run.conversationId !== undefined) return run.conversationId
    if (run.carrierConversationId !== undefined) return run.carrierConversationId
    if (run.carrierCreatePromise !== undefined) return run.carrierCreatePromise

    const promise = (async (): Promise<number> => {
      if (this.core.closed || run.abort.signal.aborted || this.core.isHostClosing()) {
        throw new HelmxError('aborted', '工作流已中止，拒绝创建载体会话', 409)
      }
      const createConversation = this.core.host.createConversation
      if (createConversation === undefined) {
        throw new HelmxError('not_supported', '当前工作流宿主不支持创建独立运行的载体会话', 501)
      }
      const { header } = run
      const created = await createConversation(
        compactObj({
          title: `[workflow] ${header.name}`,
          ownedBy: 'helmx' as const,
          tags: ['workflow', 'workflow:standalone', ...(header.savedName !== undefined ? [`workflow:${header.savedName}`] : [])],
          profileId: header.profileId,
          nodeId: header.nodeId,
          cwd: header.cwd,
        }),
      )
      header.carrierConversationId = created.id
      header.updatedAt = Date.now()
      this.core.saveLiveHeader(run)
      await this.core.repo.flush()
      this.core.emitEventSafe('workflow.updated', { run: this.core.liveSummaryOf(run) })
      return created.id
    })()

    run.carrierCreatePromise = promise
    try {
      return await promise
    } finally {
      if (run.carrierCreatePromise === promise) run.carrierCreatePromise = undefined
    }
  }

  private driveWorkflowRun(
    run: ActiveRun<DslWorkflowRunHeader>,
    parent: ConversationSummary | undefined,
    writer: JournalWriter,
    opts: {
      script: string
      args?: unknown
      replay?: RecoveryJournal
      inPlaceResume: boolean
      retryFailedCalls: boolean
      onReattachHorizon?: () => void
    },
  ): void {
    const { redact, caps } = this.core
    const ordinals = opts.replay?.receiptOrdinals ?? new Map<string, number>()
    run.receiptOrdinals = ordinals
    const engineHost = buildEngineHost(this.core, run, parent, () => this.ensureSpawnParentConversation(run))

    let lastPersistAt = Date.now()
    const onEvent = (event: WorkflowRuntimeEvent): void => {
      if (this.core.closed || this.core.activeRun(run.runId) !== run) return
      const immediate = event.type === 'phase' || (event.type === 'node' && event.node.status !== 'running' && event.node.status !== 'pending')
      const now = Date.now()
      if (now - lastPersistAt >= PROGRESS_PERSIST_INTERVAL_MS || immediate) {
        lastPersistAt = now
        run.header.updatedAt = now
        try {
          this.core.saveLiveHeader(run)
        } catch (error) {
          writeRedactedStderr(redact, `workflow ${run.runId}: progress header save failed`, error)
        }
      }
      this.scheduleLiveEvent(run, immediate)
    }

    void (async () => {
      let result: WorkflowRunResult | undefined
      let failure: unknown
      try {
        result = await runWorkflowWithProgress(
          compactObj({
            runId: run.runId,
            script: opts.script,
            nestingDepth: run.header.nesting?.depth,
            args: opts.args,
            argsPrepared: true,
            host: engineHost,
            signal: run.abort.signal,
            isSuspended: () => this.core.isRunSuspending(run),
            runtimeReadyGate: opts.inPlaceResume ? this.core.runtimeReady.promise : undefined,
            onReattachHorizon: opts.onReattachHorizon,
            ...caps,
            redact,
            onEvent,
            journal: compactObj({
              entries: opts.replay?.entries.length ? opts.replay.entries : undefined,
              copyReplayResults: false,
              inPlaceResume: opts.inPlaceResume,
              retryFailedCalls: opts.retryFailedCalls,
              append: async (entry: Parameters<typeof redactJournalEntry>[0]) => {
                await writer.append(redactJournalEntry(entry, redact))
                indexJournalReceipt(ordinals, entry)
              },
            }),
          }),
          run.progress,
        )
      } catch (error) {
        failure = error
      } finally {
        opts.onReattachHorizon?.()
      }

      await writer.close().catch(() => {})
      const replayIoErrors = opts.replay?.ioErrors ?? 0
      const sourceRunId = opts.inPlaceResume ? run.runId : run.header.replayedFrom
      await this.core.executeSettlement(run, (hostClosing) => {
        const journalIoErrors = [
          ...(result?.journalIoErrors ?? []),
          ...(replayIoErrors > 0 ? [`journal ${sourceRunId} has ${replayIoErrors} corrupt/unreadable line(s)`] : []),
          ...(writer.agentIoErrors > 0 ? [`${writer.agentIoErrors} journal agent-line append(s) failed`] : []),
        ]
        if (journalIoErrors.length > 0) run.header.journalIoErrors = journalIoErrors.map((message) => redact(message))
        if (this.core.isRunSuspending(run) && result?.status !== 'completed') return { kind: 'suspended' }
        if (result?.status === 'completed') return { kind: 'completed', value: result.value, redactValue: true }

        const status = hostClosing || result?.status === 'killed' ? 'aborted' : 'failed'
        const error = result !== undefined ? result.error : (failure !== undefined ? errorMessageOf(failure) : 'unknown workflow failure')
        if (result === undefined) run.progress.settleInflight({ status: 'aborted', settledAt: Date.now(), error: status === 'aborted' ? error : undefined })
        return {
          kind: 'terminated', status, error, value: result?.value, redactValue: true,
          errorCode: status === 'failed' ? classifyRunFailureCode(failure, error, 'workflow_failed') : undefined,
        }
      })
    })()
  }

  /** Drive a target-native Node.js script (`meta.runtime: "node"`) with live redacted output & settlement. */
  private driveNodeScriptRun(run: ActiveRun<DslWorkflowRunHeader>, params: NodeScriptLaunchParams): void {
    const { header } = run
    const startedAt = Date.now()
    const scriptNode: WorkflowNodeState = compactObj({
      id: 'script-0',
      kind: 'script' as const,
      status: 'running' as const,
      label: header.name,
      nodeId: params.nodeId,
      effectiveCwd: params.cwd,
      startedAt,
    })
    run.progress.setNode(0, scriptNode)
    this.scheduleLiveEvent(run, true)

    const { host, redact } = this.core
    void (async () => {
      let result: RunNodeScriptOutput | undefined
      let failure: unknown
      try {
        result = await runTargetNodeScript(
          compactObj({
            name: header.name,
            script: params.script,
            args: params.args,
            nodeId: params.nodeId,
            cwd: params.cwd,
            timeoutMs: params.timeoutMs,
            signal: run.abort.signal,
            host,
            redact,
            onOutput: (snapshot: string) => {
              if (run.abort.signal.aborted || run.suspended === true) return
              scriptNode.streamOutput = snapshot
              this.scheduleLiveEvent(run, false)
            },
          }),
        )
      } catch (error) {
        failure = error
      }

      await this.core.executeSettlement(run, (hostClosing) => {
        if (this.core.isRunSuspending(run) && result === undefined) return { kind: 'suspended' }
        const finishedAt = Date.now()
        scriptNode.settledAt = finishedAt
        scriptNode.durationMs = Math.max(0, finishedAt - startedAt)
        if (result !== undefined) {
          scriptNode.status = 'done'
          if (result.output !== '') scriptNode.streamOutput = result.output
          if (result.result !== undefined) scriptNode.output = result.result
          return { kind: 'completed', value: result.result }
        }
        const aborted = hostClosing || run.userAborted === true || run.abort.signal.aborted || (failure instanceof HelmxError && failure.code === 'aborted')
        const error = redact(failure !== undefined ? errorMessageOf(failure) : 'node script failed')
        scriptNode.status = aborted ? 'aborted' : 'failed'
        scriptNode.error = error
        return {
          kind: 'terminated', status: scriptNode.status, error,
          errorCode: aborted ? 'aborted' : classifyRunFailureCode(failure, error, 'node_script_failed'),
        }
      })
    })()
  }
}
