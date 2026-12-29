import { createHash } from 'node:crypto'
import { DEFAULT_PROFILE_ID, errorMessageOf, HelmxError, isPlainObject, redactJsonValue } from '@helmx/protocol'
import type { WorkflowPreset } from '../contracts.js'
import { encodeBoundedJson, MAX_WORKER_MESSAGE_BYTES } from './budgets.js'
import { assertBoundarySafe, precheckScriptSyntax, type WorkflowMeta } from './dsl/index.js'
import { validatePresetArgs } from './runs/library-store.js'
import { assertValidAbsoluteCwd, assertValidNodeIdOption, containsRedactedMarker } from './runs/run-repository.js'

const bindingPrefix = (passPayload: boolean): string => passPayload ? 'v1:payload:' : 'v1:preset:'
export const bindingPassesPayload = (fingerprint: string): boolean => fingerprint.startsWith(bindingPrefix(true))
export const automationSourceHash = (script: string): string => createHash('sha256').update(script).digest('hex')

export function automationTarget(preset: WorkflowPreset): { nodeId: string; cwd: string; profileId: string } {
  const cwd = assertValidAbsoluteCwd(preset.cwd)
  if (cwd === undefined) throw new HelmxError('validation_error', `自动触发预设 ${preset.id} 需要指定绝对 cwd`, 400, { presetId: preset.id })
  // Explicit coordinates prevent delayed carrier creation or node execution from inheriting changed defaults.
  return { nodeId: assertValidNodeIdOption(preset.nodeId) ?? 'local', cwd, profileId: preset.profileId ?? DEFAULT_PROFILE_ID }
}

export function prepareAutomationBinding(
  preset: WorkflowPreset,
  script: string,
  passPayload: boolean,
  now: number,
  redact: (text: string) => string,
  expectedFingerprint?: string,
): { meta: WorkflowMeta; fingerprint: string } {
  if (preset.confirmBeforeRun === true) {
    throw new HelmxError('workflow_confirmation_required', `预设 ${preset.id} 需要启动确认`, 409, { presetId: preset.id })
  }
  const target = automationTarget(preset)
  // Relative date rules belong to the binding. Their calendar values are computed on each launch.
  const input = encodeBoundedJson({
    id: preset.id, workflowName: preset.workflowName, sourceHash: automationSourceHash(script),
    ...target, args: preset.args, dateRules: preset.dateRules,
    passPayload,
  }, MAX_WORKER_MESSAGE_BYTES, 'workflow automation binding')!
  const fingerprint = bindingPrefix(passPayload) + createHash('sha256').update(input).digest('hex')
  if (expectedFingerprint !== undefined && fingerprint !== expectedFingerprint) {
    throw new HelmxError('workflow_binding_changed', `预设 ${preset.id} 的运行绑定已变更`, 409, { presetId: preset.id })
  }
  if (containsRedactedMarker(target) || Object.values(target).some(value => redact(value) !== value)) {
    throw new HelmxError('validation_error', `预设 ${preset.id} 的运行靶点含有登记的机密或脱敏占位符`, 400, { presetId: preset.id })
  }
  if (redact(script) !== script) {
    throw new HelmxError('workflow_approval_source_redacted', '源码含有登记的机密，无法保存完整的运行快照', 400)
  }
  let meta: WorkflowMeta
  try {
    meta = precheckScriptSyntax(script).meta
    assertBoundarySafe(preset.args, 'preset.args', true)
  } catch (error) {
    throw new HelmxError('validation_error', errorMessageOf(error), 400, { presetId: preset.id })
  }
  if (meta.name !== preset.workflowName) {
    throw new HelmxError('workflow_script_invalid', `预设 ${preset.id} 的定义名称与 meta.name 不一致`, 400, { presetId: preset.id })
  }
  if (preset.args !== undefined && (containsRedactedMarker(preset.args) || JSON.stringify(redactJsonValue(preset.args, redact)) !== JSON.stringify(preset.args))) {
    throw new HelmxError('validation_error', `预设 ${preset.id} 的参数含有登记的机密或脱敏占位符`, 400, { presetId: preset.id })
  }
  if (passPayload) {
    const properties = meta.inputSchema?.['properties']
    if (!isPlainObject(properties) || !Object.hasOwn(properties, 'webhook') || (preset.args !== undefined && Object.hasOwn(preset.args, 'webhook'))) {
      throw new HelmxError('validation_error', '传递 Webhook 请求体需要在 meta.inputSchema.properties 声明 webhook，并在预设 args 中留空', 400, { presetId: preset.id })
    }
    const isWebhookPath = (path: string) => path === '/webhook' || path.startsWith('/webhook/')
    if (preset.dateRules?.some(rule => isWebhookPath(rule.start) || isWebhookPath(rule.end))) {
      throw new HelmxError('validation_error', '自动传递的 webhook 参数不能同时由预设日期规则写入', 400, { presetId: preset.id })
    }
  }
  validatePresetArgs(preset, meta, now)
  return { meta, fingerprint }
}
