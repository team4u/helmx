export const AUTOMATION_CAPABILITY_ID = 'helmx.workflow-automation' as const

export interface WorkflowTrigger {
  kind: 'cron' | 'webhook'
  id: string
  rev: string
  deliveryId: string
  notify: 'auto' | 'always' | 'never'
}

export interface WorkflowAutomation {
  bind(presetId: string, passPayload: boolean): string
  run(input: { presetId: string; fingerprint: string; trigger: WorkflowTrigger; payload?: unknown }): Promise<{ id: string }>
  activeCron(id: string): string | undefined
  findDelivery(id: string, rev: string, deliveryId: string, since: number): string | undefined
}
