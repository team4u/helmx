import type { WorkflowNodeState, WorkflowProgressEntry } from '../../contracts.js'

export interface RunProgressSnapshot {
  nodes?: WorkflowNodeState[]
  progress?: WorkflowProgressEntry[]
  nodeEpoch?: number
  progressEpoch?: number
  progressCount?: number
  /** Present when recovery retained progress on both sides of a gap. */
  progressIndexes?: number[]
}

export class RunProgress {
  private readonly nodes = new Map<number, WorkflowNodeState>()
  private readonly timeline: WorkflowProgressEntry[] = []
  private nextEntry = 0
  private nodeEpoch: number
  private progressEpoch: number
  private progressCount: number

  constructor(private readonly timelineCap: number, private recovered: RunProgressSnapshot = {}) {
    this.nodeEpoch = recovered.nodeEpoch ?? 0
    this.progressEpoch = recovered.progressEpoch ?? 0
    this.progressCount = recovered.progressCount ?? recovered.progress?.length ?? 0
  }

  nodeAt(index: number): WorkflowNodeState | undefined { return this.nodes.get(index) }

  setNode(index: number, node: WorkflowNodeState, retainEpoch = false): void {
    if (!retainEpoch && this.recovered.nodes !== undefined) this.nodeEpoch++
    delete this.recovered.nodes
    this.nodes.set(index, node)
  }

  append(entry: WorkflowProgressEntry): void {
    if (this.recovered.progress !== undefined) {
      this.progressEpoch++
      this.progressCount = 0
      delete this.recovered.progress
      delete this.recovered.progressIndexes
    }
    this.progressCount++
    this.timeline[this.nextEntry] = entry
    this.nextEntry = (this.nextEntry + 1) % this.timelineCap
  }

  get nodeCount(): number { return this.recovered.nodes?.length ?? this.nodes.size }

  orderedNodes(): WorkflowNodeState[] {
    if (this.recovered.nodes !== undefined) return this.recovered.nodes.slice()
    return [...this.nodes.entries()].sort(([a], [b]) => a - b).map(([, node]) => node)
  }

  snapshot(): RunProgressSnapshot {
    const nodes = this.orderedNodes()
    const progress = this.recovered.progress?.slice(-this.timelineCap) ??
      (this.timeline.length < this.timelineCap ? this.timeline.slice() : [...this.timeline.slice(this.nextEntry), ...this.timeline.slice(0, this.nextEntry)])
    return {
      nodes: nodes.length > 0 ? nodes : undefined,
      progress: progress.length > 0 ? progress : undefined,
      nodeEpoch: this.nodeEpoch,
      progressEpoch: this.progressEpoch,
      progressCount: this.progressCount,
      progressIndexes: this.recovered.progressIndexes?.slice(-this.timelineCap),
    }
  }

  settleInflight(settlement: InflightSettlement): void {
    if (this.recovered.nodes !== undefined) this.recovered.nodes = settleInflightNodes(this.recovered.nodes, settlement)
    for (const [index, node] of this.nodes) this.nodes.set(index, settleInflightNode(node, settlement))
  }
}

type InflightSettlement = { status: 'aborted' | 'failed'; settledAt: number; error?: string }

function settleInflightNode(node: WorkflowNodeState, { status, settledAt, error }: InflightSettlement): WorkflowNodeState {
  if (node.status !== 'running' && node.status !== 'pending') return node
  const updated = { ...node, status, settledAt }
  if (node.startedAt !== undefined) updated.durationMs = Math.max(0, settledAt - node.startedAt)
  else delete updated.durationMs
  if (error !== undefined) updated.error = error
  else delete updated.error
  return updated
}

export function settleInflightNodes(nodes: readonly WorkflowNodeState[], settlement: InflightSettlement): WorkflowNodeState[] {
  return nodes.map((node) => settleInflightNode(node, settlement))
}
