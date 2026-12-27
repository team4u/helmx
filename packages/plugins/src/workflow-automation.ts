import type { WorkflowNotifyPolicy, WorkflowTrigger } from './contracts-types.js'

export const AUTOMATION_CAPABILITY_ID = 'helmx.workflow-automation' as const

export interface WorkflowAutomation {
  bind(presetId: string, passPayload: boolean): string
  run(input: { presetId: string; fingerprint: string; trigger: WorkflowTrigger; notify?: WorkflowNotifyPolicy; payload?: unknown }): Promise<{ id: string }>
  activeCron(id: string): string | undefined
  findDelivery(id: string, rev: string, deliveryId: string, since: number): string | undefined
}
