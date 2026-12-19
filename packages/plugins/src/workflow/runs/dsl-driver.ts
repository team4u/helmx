/**
 * runs/dsl-driver.ts — Unified DSL workflow & target-native Node.js script driver:
 * live throttled event dispatch, progress/journal bridge, in-place reattach, and settlement.
 */
import { HelmxError, errorMessageOf, type ConversationSummary } from '@helmx/protocol'
import type { WorkflowNodeState } from '../../contracts.js'
import {
  JournalWriter,
  redactJournalEntry,
  type JournalReadResult,
  type WorkflowJournalEntry,
  type WorkflowRunResult,
  type WorkflowRuntimeEvent,
} from '../dsl/index.js'
import { runWorkflowWithProgress } from '../dsl/runtime.js'
import { MAX_JOURNAL_BYTES, MAX_JOURNAL_ROWS } from '../budgets.js'
import { runTargetNodeScript, type RunNodeScriptOutput } from './node-script-runner.js'
import { classifyRunFailureCode } from './recovery.js'
import { writeRedactedStderr, type RunCoordinatorCore } from './run-coordinator.js'
import { compactObj } from './run-repository.js'
import { isProfileRestrictedToCwd, resolveWorkflowScriptSource } from './script-source.js'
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
  constructor(
    private readonly core: RunCoordinatorCore,
    private readonly runtimeReadyGate: Promise<void>,
  ) {}

  private scheduleLiveEvent(run: ActiveRun, immediate: boolean): void {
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
        if (!this.core.closed && this.core.active.has(run.runId)) publish()
      }, NODE_EVENT_INTERVAL_MS - elapsed)
      run.pendingEventTimer.unref?.()
    }
  }

  reattachWorkflowRun(
    header: DslWorkflowRunHeader,
    detail: RunDetail,
    script: string,
    journal: JournalReadResult,
    releaseAdmission: () => void,
    inheritedEntries?: ReadonlySet<WorkflowJournalEntry>,
  ): Promise<void> {
    const parentId = header.conversationId ?? header.carrierConversationId
    const parent = parentId !== undefined ? this.core.deps.host.getConversation(parentId) : undefined
    const ownEntries = inheritedEntries === undefined ? journal.entries : journal.entries.filter((i) => !inheritedEntries.has(i))
    const initialSeq = ownEntries.reduce((max, item) => Math.max(max, item.seq + 1), 0)
    const writer = new JournalWriter(header.journalPath, true, initialSeq, {
      initialRows: journal.rows,
      maxBytes: MAX_JOURNAL_BYTES - ((journal.historyBytes ?? journal.bytes) - journal.bytes),
      maxRows: MAX_JOURNAL_ROWS - ((journal.historyRows ?? journal.rows) - journal.rows),
    })
    const run = this.core.createActiveRun(header, detail, releaseAdmission, writer)
    this.core.active.set(header.id, run)

    let resolveHorizon: () => void = () => {}
    const horizonGate = new Promise<void>((r) => {
      resolveHorizon = r
    })
    this.driveWorkflowRun(run, parent, writer, {
      script,
      args: detail.args,
      replayEntries: journal.entries,
      inPlaceResume: true,
      retryFailedCalls: false,
      resumeJournalIoErrors: journal.ioErrors > 0 ? [`journal ${header.id} has ${journal.ioErrors} corrupt/unreadable line(s)`] : undefined,
      runtimeReadyGate: this.runtimeReadyGate,
      onReattachHorizon: resolveHorizon,
    })
    return horizonGate
  }

  /** Single-flight lazy creation of a hidden `ownedBy: 'helmx'` carrier conversation when a standalone run first calls `agent()`. */
  private async ensureSpawnParentConversation(run: ActiveRun): Promise<number> {
    if (run.conversationId !== undefined) return run.conversationId
    if (run.carrierConversationId !== undefined) return run.carrierConversationId
    if (run.carrierCreatePromise !== undefined) return run.carrierCreatePromise

    const promise = (async (): Promise<number> => {
      if (this.core.closed || run.abort.signal.aborted || this.core.deps.host.isHostClosing?.() === true) {
        throw new HelmxError('aborted', '工作流已中止，拒绝创建载体会话', 409)
      }
      const createConversation = this.core.deps.host.createConversation
      if (createConversation === undefined) {
        throw new HelmxError('not_supported', '当前工作流宿主不支持创建独立运行的载体会话', 501)
      }
      const header = run.header as DslWorkflowRunHeader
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
      await this.core.deps.repo.flush()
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

  driveWorkflowRun(
    run: ActiveRun,
    parent: ConversationSummary | undefined,
    writer: JournalWriter,
    opts: {
      script: string
      args?: unknown
      replayEntries: readonly WorkflowJournalEntry[]
      inPlaceResume: boolean
      retryFailedCalls: boolean
      resumeJournalIoErrors?: string[]
      runtimeReadyGate?: Promise<void>
      onReattachHorizon?: () => void
    },
  ): void {
    const { host, repo, library, cancellation, redact, caps } = this.core.deps
    const engineHost = buildEngineHost(
      {
        host,
        redact,
        isClosed: () => this.core.closed,
        isCancelling: (id) => cancellation.isCancelling(id),
        isSuspending: (r) => this.core.isRunSuspending(r),
        ensureSpawnParentConversation: (r) => this.ensureSpawnParentConversation(r),
        persistChildConversationFact: (r, childId) => {
          try {
            this.core.saveLiveHeader(r)
            void repo.flush().catch((e) => writeRedactedStderr(redact, `workflow ${r.runId}: child ${childId} flush failed`, e))
          } catch (e) {
            writeRedactedStderr(redact, `workflow ${r.runId}: child ${childId} persist failed`, e)
          }
        },
        loadWorkflowRef: async (ref) => {
          try {
            const header = run.header as DslWorkflowRunHeader
            let effectiveParent = parent
            if (run.conversationId !== undefined) {
              try { effectiveParent = host.getConversation(run.conversationId) } catch { /* fall back to launch snapshot */ }
              if (effectiveParent === undefined && ref.scriptPath !== undefined) {
                throw new HelmxError(
                  'not_found',
                  `会话 ${run.conversationId} 不存在，无法校验嵌套 workflow({ scriptPath }) 的工作目录边界`,
                  404,
                  { conversationId: run.conversationId },
                )
              }
            }
            const inConv = run.conversationId !== undefined
            const restrictToCwd =
              ref.scriptPath !== undefined
                ? await isProfileRestrictedToCwd(host, inConv ? effectiveParent?.profileId : header.profileId)
                : false
            const loaded = await resolveWorkflowScriptSource(
              compactObj({
                source: ref,
                allowSavedName: true,
                conversationId: run.conversationId,
                nodeId: inConv ? (effectiveParent?.nodeId ?? 'local') : (header.nodeId ?? 'local'),
                cwd: inConv ? effectiveParent?.cwd : header.cwd,
                profileId: inConv ? undefined : header.profileId,
                restrictToCwd: restrictToCwd ? true : undefined,
                host,
                library,
                redact,
                signal: run.abort.signal,
              }),
            )
            return compactObj({ ok: true as const, script: loaded.script, path: loaded.scriptPath })
          } catch (error) {
            return { ok: false, message: errorMessageOf(error) }
          }
        },
      },
      run,
      parent,
    )

    let lastPersistAt = Date.now()
    const onEvent = (event: WorkflowRuntimeEvent): void => {
      if (this.core.closed) return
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
            args: opts.args,
            argsPrepared: true,
            host: engineHost,
            signal: run.abort.signal,
            isSuspended: () => this.core.isRunSuspending(run),
            runtimeReadyGate: opts.runtimeReadyGate,
            onReattachHorizon: opts.onReattachHorizon,
            ...caps,
            redact,
            onEvent,
            journal: compactObj({
              entries: opts.replayEntries.length > 0 ? opts.replayEntries : undefined,
              copyReplayResults: false,
              inPlaceResume: opts.inPlaceResume,
              retryFailedCalls: opts.retryFailedCalls,
              append: async (entry: Parameters<typeof redactJournalEntry>[0]) => {
                await writer.append(redactJournalEntry(entry, redact))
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
      await this.settleWorkflow(run, writer, opts.resumeJournalIoErrors, result, failure)
    })()
  }

  /** Drive a target-native Node.js script (`meta.runtime: "node"`) with live redacted output & settlement. */
  driveNodeScriptRun(run: ActiveRun, params: NodeScriptLaunchParams): void {
    const header = run.header as DslWorkflowRunHeader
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

    const { host, redact } = this.core.deps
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

  private async settleWorkflow(
    run: ActiveRun,
    writer: JournalWriter,
    resumeJournalIoErrors: string[] | undefined,
    result: WorkflowRunResult | undefined,
    failure?: unknown,
  ): Promise<void> {
    const { redact } = this.core.deps
    await writer.close().catch(() => {})
    await this.core.executeSettlement(run, (hostClosing) => {
      const journalIoErrors = [
        ...(result?.journalIoErrors ?? []),
        ...(resumeJournalIoErrors ?? []),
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
  }
}
