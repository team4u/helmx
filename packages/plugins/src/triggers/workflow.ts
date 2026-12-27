import { HelmxError, type HelmxPluginContext } from '@helmx/protocol'
import { WORKFLOW_PLUGIN_ID } from '../workflow/reference-model.js'
import { AUTOMATION_CAPABILITY_ID, WorkflowLaunchError, type WorkflowAutomation } from '../workflow-automation.js'
import type { TriggerKind, TriggerTargetState } from './contracts.js'

// Resolve on every operation so a disabled provider cannot be used through a stale handle.
export function workflowProvider(ctx: HelmxPluginContext): WorkflowAutomation | undefined {
  return ctx.consume<WorkflowAutomation>(AUTOMATION_CAPABILITY_ID).find(p => p.pluginId === WORKFLOW_PLUGIN_ID)?.impl
}

function requireWorkflow(ctx: HelmxPluginContext): WorkflowAutomation {
  const provider = workflowProvider(ctx)
  if (!provider) throw new HelmxError('workflow_unavailable', 'Enable the workflow plugin to use an automated preset', 409)
  return provider
}

export function bindWorkflow(ctx: HelmxPluginContext, target: TriggerTargetState): void {
  if (target.workflowPresetId !== undefined && target.workflowFingerprint === undefined) {
    target.workflowFingerprint = requireWorkflow(ctx).bind(target.workflowPresetId, target.passPayload === true)
  }
}

export function shouldNotifyLaunchFailure(target: TriggerTargetState, error: unknown): boolean {
  return (error instanceof WorkflowLaunchError ? error.notify : target.notify) !== 'never'
}

export function launchWorkflow(
  ctx: HelmxPluginContext, kind: TriggerKind, target: TriggerTargetState & { id: string; rev: string }, deliveryId: string, payload?: unknown,
): Promise<{ id: string }> {
  if (ctx.host.isClosing) throw new HelmxError('runtime_closing', 'The runtime is closing', 409)
  const { workflowPresetId: presetId, workflowFingerprint: fingerprint, id, rev, notify } = target
  if (!presetId || !fingerprint) throw new HelmxError('workflow_binding_missing', 'Bind the working preset before launching', 409)
  return requireWorkflow(ctx).run({ presetId, fingerprint, trigger: { kind, id, rev, deliveryId }, notify: notify === 'inherit' ? undefined : notify, payload })
}
