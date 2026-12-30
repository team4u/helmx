import { assertPin, delegationOrigins, HelmxError, pinAction, type ActionManifest, type HelmxHostApi, type ResourceDelegation, type ResourceTick } from '@helmx/protocol'
import { createHash } from 'node:crypto'
import type { WorkflowRunSummary } from '../../contracts.js'
import { canonicalJsonStringify, omitUndefined } from '../dsl/boundary.js'
import type { ActionBinding, JournalWriteInput, WorkflowJournalEntry } from '../dsl/types.js'
import type { ActiveRun, RunDetail } from './types.js'
import { WORKFLOW_PLUGIN_ID } from '../reference-model.js'

export const DSL_VERSION = 1

// env.exec is the DSL's own command. Its receipt has no plugin action in the host registry.
export const envExecManifest: ActionManifest = {
  pluginId: 'env', id: 'exec', description: 'env.exec',
  inputSchema: { type: 'object', required: ['command'] },
  outputSchema: {
    type: 'object', additionalProperties: false, required: ['ok', 'exitCode', 'output', 'timedOut'],
    properties: { ok: { type: 'boolean' }, exitCode: { type: ['integer', 'null'] }, output: { type: 'string' }, timedOut: { type: 'boolean' } },
  },
}

export function assertWorkflowReceipt(host: Pick<HelmxHostApi, 'assertReceiptAccess' | 'assertResourceAccess'>,
  binding: ActionBinding, caller?: number, delegation?: ResourceDelegation) {
  const { pin, disclosure } = binding
  if (pin.pluginId === envExecManifest.pluginId && pin.actionId === envExecManifest.id) {
    assertPin(pin, pinAction(envExecManifest))
    const read = disclosure?.reads[0]
    const node = read?.chain[0]
    if (!read || read.chain.length !== 1 || disclosure?.reads.length !== 1 || node?.provider !== 'core:nodes' || node.kind !== 'node' ||
        (delegation?.allowActions && !delegation.allowActions.includes('env.exec'))) {
      throw new HelmxError('resource_forbidden', '无法核实命令回执的节点与委托', 403)
    }
    host.assertResourceAccess(read.chain, 'read', caller, { ...delegation, subjects: [...new Set([...delegation?.subjects ?? [], ...read.subjects])], query: true })
    return
  }
  host.assertReceiptAccess(pin, binding.resources ?? [], binding.target, caller, delegation, disclosure?.reads)
}

type AccessHost = Pick<HelmxHostApi, 'assertResourceAccess'>

export const runResources = (id: string) => [
  { provider: WORKFLOW_PLUGIN_ID, kind: 'run', id },
  { provider: WORKFLOW_PLUGIN_ID, kind: 'runs', id: 'all' },
]

export function assertRunAccess(host: AccessHost, runId: string, tick: ResourceTick, conversationId?: number, delegation?: ResourceDelegation): void {
  // A new run has a server-generated id. Its collection is the narrowest grant available before launch.
  host.assertResourceAccess(runResources(runId), tick, conversationId, delegation)
}

export function canReadRun(host: AccessHost, runId: string, conversationId?: number): boolean {
  try { assertRunAccess(host, runId, 'read', conversationId); return true }
  catch (error) {
    if (error instanceof HelmxError && error.code === 'resource_forbidden') return false
    throw error
  }
}

// A script can copy any received value into a label, log, later node or its final return.
// Keep the presentation independent from the evidence so restored access works immediately.
export function statusOnly(run: WorkflowRunSummary, denied = false): WorkflowRunSummary {
  const { result: _result, resultPreview: _preview, progress: _progress, liveOutput: _live,
    error: _error, errorCode: _code, args: _args, journalIoErrors: _io, nodes, ...status } = run
  return omitUndefined({
    ...status,
    nodes: nodes?.map(({ id, kind, status, cached, conversationId, startedAt, settledAt, durationMs }) =>
      omitUndefined({ id, label: id, kind, status, cached, conversationId, startedAt, settledAt, durationMs })),
    ...(denied && {
      errorCode: 'workflow_delivery_failed',
      error: '[workflow_delivery_failed] 无法确认原资源的当前读取权限，已隐藏运行结果与步骤内容。',
    }),
  })
}

const digest = (value: unknown) => createHash('sha256').update(canonicalJsonStringify(value)).digest('hex')
export const receiptKey = (binding: ActionBinding) => digest([binding.runId, binding.pin, binding.target ?? null, binding.disclosure?.digest ?? null])
export const receiptDigest = (detail: RunDetail) => digest([detail.id, detail.delegation, detail.receiptKeys?.slice().sort()])

function receiptBinding(row: JournalWriteInput): ActionBinding | undefined {
  if (row.type !== 'action' || !row.ok || typeof row.binding !== 'object') return
  if (row.binding.manifest.resource || row.binding.disclosure?.reads.length) return row.binding
}

// Assign once in journal order, oldest run first. Replay filtering must not renumber keys.
export function indexJournalReceipt(ordinals: Map<string, number>, row: JournalWriteInput): void {
  const binding = receiptBinding(row)
  if (!binding) return
  const key = receiptKey(binding)
  if (!ordinals.has(key)) ordinals.set(key, ordinals.size)
}

export function receiptBindings(entries: readonly WorkflowJournalEntry[]): Map<string, ActionBinding> {
  const bindings = new Map<string, ActionBinding>()
  for (const row of entries) {
    const binding = receiptBinding(row)
    if (binding) bindings.set(receiptKey(binding), binding)
  }
  return bindings
}

// Index only results actually disclosed to this run. A replay can consume a subset of its ancestors.
export function rememberReceipt(run: ActiveRun, binding: ActionBinding): void {
  if (run.header.kind !== 'workflow' || !binding.disclosure || (binding.manifest.resource && (!binding.resources?.length || !binding.target))) {
    throw new HelmxError('resource_changed', '缺少动作回执定位信息', 409)
  }
  const receipts = run.receipts ??= new Map()
  const key = receiptKey(binding)
  // An in-place replay can retain logs from steps it has not reached yet.
  if (receipts.has(key)) return
  const index = run.receiptOrdinals?.get(key)
  if (index === undefined) throw new HelmxError('workflow_record_corrupt', '已交付动作缺少账本回执', 409)
  receipts.set(key, binding)
  run.header.receiptIndexes = [...(run.header.receiptIndexes ?? []), index]
  run.detail.receiptKeys = [...(run.detail.receiptKeys ?? []), key]
  run.header.receiptDigest = receiptDigest(run.detail)
}

// An explicit resume must retain both callers' restrictions across the next restart.
export function resumeDelegation(previous: ResourceDelegation, current: ResourceDelegation): ResourceDelegation {
  if ((previous.principal && current.principal && previous.principal !== current.principal) ||
      (previous.allowActions && current.allowActions && previous.conversationId !== current.conversationId)) {
    throw new HelmxError('resource_forbidden', '原运行与续跑委托范围冲突', 403)
  }
  const allowed = current.allowActions && new Set(current.allowActions)
  const allowActions = previous.allowActions?.filter(id => !allowed || allowed.has(id)) ?? current.allowActions
  return {
    subjects: [...new Set([...previous.subjects, ...current.subjects])],
    allowActions,
    ...delegationOrigins(previous, current),
    principal: previous.principal ?? current.principal,
    query: previous.query || current.query,
  }
}
