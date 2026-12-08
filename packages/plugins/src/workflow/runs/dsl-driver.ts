/**
 * runs/dsl-driver.ts — Unified DSL workflow & target-native Node.js script driver:
 * live throttled event dispatch, progress/journal bridge, in-place reattach, and settlement.
 */
import { HelmxError, errorMessageOf, redactJsonValue, type ConversationSummary } from '@helmx/protocol'
import type { WorkflowNodeState, WorkflowProgressEntry } from '../../contracts.js'
import {
  JournalWriter,
  redactJournalEntry,
  runWorkflow,
  settleInflightNodes,
  type JournalReadResult,
  type WorkflowJournalEntry,
  type WorkflowRunResult,
  type WorkflowRuntimeEvent,
} from '../dsl/index.js'
import { runTargetNodeScript, type RunNodeScriptOutput } from './node-script-runner.js'
import { applyTerminalResumability, classifyRunFailureCode } from './recovery.js'
import { parseDslNodeIndex, writeRedactedStderr, type RunCoordinatorCore } from './run-coordinator.js'
import { formatResultPreview } from './run-repository.js'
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
    const now = Date.now()
    if (immediate || now - run.lastEventAt >= NODE_EVENT_INTERVAL_MS) {
      if (run.pendingEventTimer !== undefined) {
        clearTimeout(run.pendingEventTimer)
        run.pendingEventTimer = undefined
      }
      publish()
    } else if (run.pendingEventTimer === undefined) {
      run.pendingEventTimer = setTimeout(() => {
        run.pendingEventTimer = undefined
        if (!this.core.closed && this.core.active.has(run.runId)) publish()
      }, NODE_EVENT_INTERVAL_MS - (now - run.lastEventAt))
      run.pendingEventTimer.unref?.()
    }
  }

  reattachWorkflowRun(
    header: DslWorkflowRunHeader,
    detail: RunDetail,
    script: string,
    journal: JournalReadResult,
    inheritedEntries?: ReadonlySet<WorkflowJournalEntry>,
  ): Promise<void> {
    const parentId = header.conversationId ?? header.carrierConversationId
    const parent = parentId !== undefined ? this.core.deps.host.getConversation(parentId) : undefined
    const ownEntries =
      inheritedEntries === undefined ? journal.entries : journal.entries.filter((item) => !inheritedEntries.has(item))
    const initialSeq = ownEntries.reduce((max, item) => Math.max(max, item.seq + 1), 0)
    const writer = new JournalWriter(header.journalPath, true, initialSeq)
    const run = this.core.createActiveRun(header, detail, writer)
    if (detail.progress) run.timeline = [...detail.progress]
    for (const id of header.childConversationIds ?? []) run.childConversations.add(id)
    this.core.active.set(header.id, run)

    let resolveHorizon: () => void = () => {}
    const horizonGate = new Promise<void>((r) => {
      resolveHorizon = r
    })
    const resumeJournalIoErrors =
      journal.ioErrors > 0 ? [`journal ${header.id} has ${journal.ioErrors} corrupt/unreadable line(s)`] : undefined

    this.driveWorkflowRun(run, parent, writer, {
      script,
      args: detail.args,
      replayEntries: journal.entries,
      ...(inheritedEntries !== undefined && inheritedEntries.size > 0 ? { inheritedEntries } : {}),
      inPlaceResume: true,
      retryFailedCalls: false,
      resumeJournalIoErrors,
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
      const tags = [
        'workflow',
        'workflow:standalone',
        ...(header.savedName !== undefined ? [`workflow:${header.savedName}`] : []),
      ]
      const created = await createConversation({
        title: `[workflow] ${header.name}`,
        ownedBy: 'helmx',
        tags,
        ...(header.profileId !== undefined ? { profileId: header.profileId } : {}),
        ...(header.nodeId !== undefined ? { nodeId: header.nodeId } : {}),
        ...(header.cwd !== undefined ? { cwd: header.cwd } : {}),
      })
      run.carrierConversationId = created.id
      header.carrierConversationId = created.id
      header.updatedAt = Date.now()
      const { repo } = this.core.deps
      repo.saveHeader(header)
      await repo.flush()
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
      inheritedEntries?: ReadonlySet<WorkflowJournalEntry>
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
          r.header.childConversationIds = [...r.childConversations]
          try {
            repo.saveHeader(r.header)
            void repo.flush().catch((e) =>
              writeRedactedStderr(redact, `workflow ${r.runId}: child ${childId} flush failed`, e),
            )
          } catch (e) {
            writeRedactedStderr(redact, `workflow ${r.runId}: child ${childId} persist failed`, e)
          }
        },
        loadWorkflowRef: async (ref) => {
          try {
            const header = run.header as DslWorkflowRunHeader
            let effectiveParent = parent
            if (run.conversationId !== undefined) {
              try {
                effectiveParent = host.getConversation(run.conversationId)
              } catch {
                // Fall back to the parent snapshot captured at run launch if the conversation was removed.
              }
              if (effectiveParent === undefined && ref.scriptPath !== undefined) {
                throw new HelmxError(
                  'not_found',
                  `会话 ${run.conversationId} 不存在，无法校验嵌套 workflow({ scriptPath }) 的工作目录边界`,
                  404,
                  { conversationId: run.conversationId },
                )
              }
            }
            const targetNodeId =
              run.conversationId !== undefined ? (effectiveParent?.nodeId ?? 'local') : (header.nodeId ?? 'local')
            const targetCwd = run.conversationId !== undefined ? effectiveParent?.cwd : header.cwd
            const targetProfileId = run.conversationId === undefined ? header.profileId : undefined
            const restrictProfileId =
              run.conversationId !== undefined ? effectiveParent?.profileId : header.profileId
            const restrictToCwd =
              ref.scriptPath !== undefined ? await isProfileRestrictedToCwd(host, restrictProfileId) : false
            const loaded = await resolveWorkflowScriptSource({
              source: ref,
              allowSavedName: true,
              ...(run.conversationId !== undefined ? { conversationId: run.conversationId } : {}),
              nodeId: targetNodeId,
              ...(targetCwd !== undefined ? { cwd: targetCwd } : {}),
              ...(targetProfileId !== undefined ? { profileId: targetProfileId } : {}),
              ...(restrictToCwd ? { restrictToCwd: true } : {}),
              host,
              library,
              redact,
              signal: run.abort.signal,
            })
            return {
              ok: true,
              script: loaded.script,
              ...(loaded.scriptPath !== undefined ? { path: loaded.scriptPath } : {}),
            }
          } catch (error) {
            return { ok: false, message: errorMessageOf(error) }
          }
        },
      },
      run,
      parent,
    )

    const appendRunTimeline = (entry: WorkflowProgressEntry): void => {
      const cap = caps.timelineCap
      if (run.timeline.length >= cap * 2) run.timeline.splice(0, run.timeline.length - cap + 1)
      run.timeline.push(entry)
    }

    let runEnded = false

    const onEvent = (event: WorkflowRuntimeEvent): void => {
      if (this.core.closed || runEnded) return
      let immediate = false
      if (event.type === 'node') {
        const idx = parseDslNodeIndex(event.node.id, run.nodesByIndex.size)
        run.nodesByIndex.set(idx, event.node)
        immediate = event.node.status === 'done' || event.node.status === 'failed' || event.node.status === 'aborted'
      } else if (event.type === 'phase') {
        appendRunTimeline({ at: event.at, kind: 'phase', index: event.index, title: event.title })
        immediate = true
      } else {
        appendRunTimeline({ at: event.at, kind: 'log', message: event.message })
      }

      const now = Date.now()
      if (now - run.lastPersistAt >= PROGRESS_PERSIST_INTERVAL_MS || immediate) {
        run.lastPersistAt = now
        run.header.nodes = this.core.orderedNodesOf(run)
        if (run.timeline.length > 0) run.header.progress = run.timeline.slice(-caps.timelineCap)
        run.header.updatedAt = now
        try {
          repo.saveHeader(run.header)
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
        result = await runWorkflow({
          runId: run.runId,
          script: opts.script,
          ...(opts.args !== undefined ? { args: opts.args } : {}),
          host: engineHost,
          signal: run.abort.signal,
          isSuspended: () => this.core.isRunSuspending(run),
          ...(opts.runtimeReadyGate !== undefined ? { runtimeReadyGate: opts.runtimeReadyGate } : {}),
          ...(opts.onReattachHorizon !== undefined ? { onReattachHorizon: opts.onReattachHorizon } : {}),
          ...caps,
          redact,
          onEvent,
          journal: {
            ...(opts.replayEntries.length > 0 ? { entries: opts.replayEntries } : {}),
            ...(opts.inheritedEntries !== undefined && opts.inheritedEntries.size > 0
              ? { inheritedEntries: opts.inheritedEntries }
              : {}),
            inPlaceResume: opts.inPlaceResume,
            retryFailedCalls: opts.retryFailedCalls,
            append: async (entry) => {
              await writer.append(redactJournalEntry(entry, redact))
            },
          },
        })
      } catch (error) {
        failure = error
      } finally {
        runEnded = true
      }
      await this.settleWorkflow(run, writer, opts.resumeJournalIoErrors, result, failure)
    })()
  }

  /** Drive a target-native Node.js script (`meta.runtime: "node"`) with live redacted output & settlement. */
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
    this.scheduleLiveEvent(run, true)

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
            this.scheduleLiveEvent(run, false)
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
            if (result.output !== '') run.detail.liveOutput = result.output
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
        getNotifyInfo: () => ({ ...(parent !== undefined ? { parentConversationId: parent.id } : {}) }),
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
    await this.core.executeSettlement(run, {
      applyOutcome: async (hostClosing) => {
        const header = run.header as DslWorkflowRunHeader
        const suspending = this.core.isRunSuspending(run) && result?.status !== 'completed'
        if (suspending) {
          header.status = 'running'
          header.phase = 'suspended'
        } else if (result !== undefined) {
          header.status =
            result.status === 'killed'
              ? 'aborted'
              : hostClosing && result.status !== 'completed'
                ? 'aborted'
                : result.status
          header.phase = 'settled'
          if (result.error !== undefined) header.error = redact(result.error)
          if (header.status === 'failed') {
            header.errorCode = classifyRunFailureCode(failure, result.error, 'workflow_failed')
          } else {
            delete header.errorCode
          }
          if (result.value !== undefined) {
            const redactedVal = redactJsonValue(result.value, redact)
            run.detail.result = redactedVal
            header.hasResult = true
            const preview = formatResultPreview(redactedVal)
            if (preview !== '') header.resultPreview = preview
            else delete header.resultPreview
          }
        } else {
          header.status = hostClosing ? 'aborted' : 'failed'
          header.phase = 'settled'
          const message = failure !== undefined ? errorMessageOf(failure) : 'unknown workflow failure'
          header.error = redact(message)
          if (header.status === 'failed') {
            header.errorCode = classifyRunFailureCode(failure, message, 'workflow_failed')
          } else {
            delete header.errorCode
          }
        }

        const journalIoErrors = [
          ...(result?.journalIoErrors ?? []),
          ...(resumeJournalIoErrors ?? []),
          ...(writer.agentIoErrors > 0 ? [`${writer.agentIoErrors} journal agent-line append(s) failed`] : []),
        ]
        if (journalIoErrors.length > 0) header.journalIoErrors = journalIoErrors.map((m) => redact(m))

        const rawFinalNodes =
          result !== undefined && result.nodes.length > 0 ? result.nodes : this.core.orderedNodesOf(run)
        const finalNodes =
          !suspending && header.status !== 'completed'
            ? settleInflightNodes(rawFinalNodes, {
                status: 'aborted',
                settledAt: Date.now(),
                ...(header.status === 'aborted' && header.error !== undefined ? { error: header.error } : {}),
              })
            : rawFinalNodes
        if (!suspending || finalNodes.length > 0) {
          header.nodes = finalNodes
          run.detail.nodes = finalNodes
          if (!suspending) {
            run.nodesByIndex.clear()
            for (let i = 0; i < finalNodes.length; i++) {
              const node = finalNodes[i]!
              run.nodesByIndex.set(parseDslNodeIndex(node.id, i), node)
            }
          }
        }
        const finalTimeline = result !== undefined && result.timeline.length > 0 ? result.timeline : run.timeline
        if (!suspending || finalTimeline.length > 0) {
          header.progress = finalTimeline
          run.detail.progress = finalTimeline
        }

        if (!suspending) applyTerminalResumability(header, run.detail, this.core.resumabilityContext())
        return { suspending }
      },
      getNotifyInfo: () => ({ ...(run.conversationId !== undefined ? { parentConversationId: run.conversationId } : {}) }),
    })
  }
}
