import { HelmxError, errorMessageOf } from '@helmx/protocol'
import type { WorkflowNotifyPolicy, WorkflowTrigger } from './contracts-types.js'

export const AUTOMATION_CAPABILITY_ID = 'helmx.workflow-automation' as const

/** Startup failures have no run header. Report them using the policy captured for this attempt. */
export class WorkflowLaunchError extends HelmxError {
  constructor(cause: unknown, readonly notify: WorkflowNotifyPolicy) {
    const error = cause instanceof HelmxError ? cause : new HelmxError('workflow_launch_failed', errorMessageOf(cause), 500)
    super(error.code, error.message, error.status, error.details)
    this.cause = cause
  }
}

export interface WorkflowAutomation {
  bind(presetId: string, passPayload: boolean): string
  run(input: { presetId: string; fingerprint: string; trigger: WorkflowTrigger; notify?: WorkflowNotifyPolicy; payload?: unknown }): Promise<{ id: string }>
  activeCron(id: string): string | undefined
  findDelivery(id: string, rev: string, deliveryId: string, since: number): string | undefined
}
