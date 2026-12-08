/**
 * runs/preset-store.ts — Server-side persisted workflow presets (`ctx.kv('presets')`).
 *
 * Responsibilities:
 * - CRUD + strict boundary validation for named workflow launch configurations;
 * - Cross-device sync between desktop & mobile Web, CLI, and Agent actions;
 * - Honest health evaluation against live workflow definitions (`missing_workflow`,
 *   `metadata_error`, `invalid_args`) and O(1) `lastRun` attachment from RunRepository;
 * - Refuses registered secret plaintext inside preset `args` instead of silently persisting `[REDACTED]`.
 */
import { randomBytes } from 'node:crypto'
import {
  HelmxError,
  isAbsoluteTargetPath,
  isValidNodeId,
  redactJsonValue,
} from '@helmx/protocol'
import type {
  SavedWorkflowSummary,
  WorkflowPreset,
  WorkflowPresetDeleteResult,
  WorkflowPresetHealth,
  WorkflowPresetLastRun,
  WorkflowPresetSaveResult,
  WorkflowPresetView,
} from '../../contracts.js'
import { assertBoundarySafe, validateWorkflowInputArgs } from '../dsl/index.js'
import type { WorkflowLibrary } from './library-store.js'
import { containsRedactedMarker, type WorkflowKvStore } from './run-repository.js'

export const SAFE_PRESET_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const MAX_PRESET_NAME_CHARS = 120
export const MAX_PRESET_DESCRIPTION_CHARS = 500
const KV_PAGE_LIMIT = 1000

export interface PresetStoreOptions {
  kv: WorkflowKvStore<WorkflowPreset>
  library: WorkflowLibrary
  redact: (text: string) => string
  hasProfile?: (profileId: string) => boolean | Promise<boolean>
}

export interface SavePresetPayload {
  id?: string
  name: string
  description?: string
  workflowName: string
  nodeId?: string
  cwd?: string
  profileId?: string
  args?: Record<string, unknown>
  confirmBeforeRun?: boolean
  pinned?: boolean
  overwrite?: boolean
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function validatePersistedPreset(key: string, value: unknown): WorkflowPreset {
  if (!isPlainRecord(value)) {
    throw new HelmxError('workflow_preset_corrupt', `workflow preset ${key} is not an object`, 500, { presetId: key })
  }
  if (value['id'] !== key || !SAFE_PRESET_ID.test(key)) {
    throw new HelmxError('workflow_preset_corrupt', `workflow preset ${key} id mismatch or invalid`, 500, { presetId: key })
  }
  if (typeof value['name'] !== 'string' || value['name'].trim() === '') {
    throw new HelmxError('workflow_preset_corrupt', `workflow preset ${key} name invalid`, 500, { presetId: key })
  }
  if (typeof value['workflowName'] !== 'string' || value['workflowName'].trim() === '') {
    throw new HelmxError('workflow_preset_corrupt', `workflow preset ${key} workflowName invalid`, 500, { presetId: key })
  }
  if (value['description'] !== undefined && typeof value['description'] !== 'string') {
    throw new HelmxError('workflow_preset_corrupt', `workflow preset ${key} description invalid`, 500, { presetId: key })
  }
  if (value['nodeId'] !== undefined && !isValidNodeId(value['nodeId'])) {
    throw new HelmxError('workflow_preset_corrupt', `workflow preset ${key} nodeId invalid`, 500, { presetId: key })
  }
  if (value['cwd'] !== undefined && (typeof value['cwd'] !== 'string' || value['cwd'].trim() === '')) {
    throw new HelmxError('workflow_preset_corrupt', `workflow preset ${key} cwd invalid`, 500, { presetId: key })
  }
  if (value['profileId'] !== undefined && (typeof value['profileId'] !== 'string' || value['profileId'].trim() === '')) {
    throw new HelmxError('workflow_preset_corrupt', `workflow preset ${key} profileId invalid`, 500, { presetId: key })
  }
  if (value['args'] !== undefined && !isPlainRecord(value['args'])) {
    throw new HelmxError('workflow_preset_corrupt', `workflow preset ${key} args must be a plain object`, 500, { presetId: key })
  }
  if (value['confirmBeforeRun'] !== undefined && typeof value['confirmBeforeRun'] !== 'boolean') {
    throw new HelmxError('workflow_preset_corrupt', `workflow preset ${key} confirmBeforeRun invalid`, 500, { presetId: key })
  }
  if (value['pinned'] !== undefined && typeof value['pinned'] !== 'boolean') {
    throw new HelmxError('workflow_preset_corrupt', `workflow preset ${key} pinned invalid`, 500, { presetId: key })
  }
  if (typeof value['createdAt'] !== 'number' || !Number.isFinite(value['createdAt'])) {
    throw new HelmxError('workflow_preset_corrupt', `workflow preset ${key} createdAt invalid`, 500, { presetId: key })
  }
  if (typeof value['updatedAt'] !== 'number' || !Number.isFinite(value['updatedAt'])) {
    throw new HelmxError('workflow_preset_corrupt', `workflow preset ${key} updatedAt invalid`, 500, { presetId: key })
  }
  return value as unknown as WorkflowPreset
}

export function evaluatePresetHealth(
  preset: WorkflowPreset,
  workflowsByName: ReadonlyMap<string, SavedWorkflowSummary>,
): WorkflowPresetHealth {
  const workflow = workflowsByName.get(preset.workflowName)
  if (workflow === undefined) {
    return {
      status: 'missing_workflow',
      message: `关联工作流 "${preset.workflowName}" 不存在或已被删除`,
    }
  }
  if (workflow.metadataError !== undefined) {
    return {
      status: 'metadata_error',
      message: `关联工作流元数据异常：${workflow.metadataError}`,
    }
  }
  if (workflow.inputSchema !== undefined) {
    const checked = validateWorkflowInputArgs(workflow.inputSchema, preset.args)
    if (!checked.ok) {
      return {
        status: 'invalid_args',
        message: checked.message,
      }
    }
  }
  return { status: 'ok' }
}

export class PresetStore {
  private readonly kv: WorkflowKvStore<WorkflowPreset>
  private readonly library: WorkflowLibrary
  private readonly redact: (text: string) => string
  private readonly hasProfile: PresetStoreOptions['hasProfile']
  private readonly presets = new Map<string, WorkflowPreset>()
  private hydrated = false

  constructor(options: PresetStoreOptions) {
    this.kv = options.kv
    this.library = options.library
    this.redact = options.redact
    this.hasProfile = options.hasProfile
  }

  init(): void {
    this.presets.clear()
    let cursor: string | undefined
    for (;;) {
      const page = this.kv.list({ limit: KV_PAGE_LIMIT, ...(cursor !== undefined ? { cursor } : {}) })
      for (const entry of page.items) {
        const preset = validatePersistedPreset(entry.key, entry.value)
        this.presets.set(preset.id, preset)
      }
      if (page.nextCursor === undefined) break
      cursor = page.nextCursor
    }
    this.hydrated = true
  }

  private ensureHydrated(): void {
    if (!this.hydrated) this.init()
  }

  private generatePresetId(): string {
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const candidate = `preset_${randomBytes(4).toString('hex')}`
      if (!this.presets.has(candidate)) return candidate
    }
    return `preset_${randomBytes(8).toString('hex')}`
  }

  private toView(
    preset: WorkflowPreset,
    workflowsByName: ReadonlyMap<string, SavedWorkflowSummary>,
    latestByPresetId?: ReadonlyMap<string, WorkflowPresetLastRun>,
  ): WorkflowPresetView {
    const lastRun = latestByPresetId?.get(preset.id)
    return {
      ...preset,
      health: evaluatePresetHealth(preset, workflowsByName),
      ...(lastRun !== undefined ? { lastRun } : {}),
    }
  }

  private workflowsMap(): Map<string, SavedWorkflowSummary> {
    const map = new Map<string, SavedWorkflowSummary>()
    for (const wf of this.library.list()) map.set(wf.name, wf)
    return map
  }

  list(latestByPresetId?: ReadonlyMap<string, WorkflowPresetLastRun>): WorkflowPresetView[] {
    this.ensureHydrated()
    const workflowsByName = this.workflowsMap()
    const activityAt = (preset: WorkflowPreset): number =>
      Math.max(latestByPresetId?.get(preset.id)?.createdAt ?? 0, preset.updatedAt)
    return [...this.presets.values()]
      .sort(
        (a, b) =>
          (b.pinned === true ? 1 : 0) - (a.pinned === true ? 1 : 0) ||
          activityAt(b) - activityAt(a) ||
          a.id.localeCompare(b.id),
      )
      .map((preset) => this.toView(preset, workflowsByName, latestByPresetId))
  }

  getRaw(id: string): WorkflowPreset {
    this.ensureHydrated()
    const preset = this.presets.get(id)
    if (preset === undefined) {
      throw new HelmxError('not_found', `快捷预设不存在：${id}`, 404, { presetId: id })
    }
    return preset
  }

  get(id: string, latestByPresetId?: ReadonlyMap<string, WorkflowPresetLastRun>): WorkflowPresetView {
    const preset = this.getRaw(id)
    return this.toView(preset, this.workflowsMap(), latestByPresetId)
  }

  async save(
    payload: SavePresetPayload,
    latestByPresetId?: ReadonlyMap<string, WorkflowPresetLastRun>,
  ): Promise<WorkflowPresetSaveResult> {
    this.ensureHydrated()

    let id: string
    if (payload.id !== undefined) {
      const trimmedId = typeof payload.id === 'string' ? payload.id.trim() : ''
      if (!SAFE_PRESET_ID.test(trimmedId)) {
        throw new HelmxError(
          'validation_error',
          `预设 ID "${String(payload.id)}" 非法：须匹配 ${SAFE_PRESET_ID.source}`,
          400,
          { presetId: payload.id },
        )
      }
      id = trimmedId
    } else {
      id = this.generatePresetId()
    }

    const existing = this.presets.get(id)
    if (existing !== undefined && payload.overwrite !== true) {
      throw new HelmxError(
        'preset_already_exists',
        `预设 "${id}" 已存在；如需覆盖更新请传入 overwrite: true`,
        409,
        { presetId: id },
      )
    }

    const trimmedName = typeof payload.name === 'string' ? payload.name.trim() : ''
    if (trimmedName === '' || trimmedName.length > MAX_PRESET_NAME_CHARS) {
      throw new HelmxError(
        'validation_error',
        `预设名称必须为 1..${MAX_PRESET_NAME_CHARS} 字符的非空字符串`,
        400,
      )
    }

    let description: string | undefined
    if (payload.description !== undefined) {
      if (typeof payload.description !== 'string') {
        throw new HelmxError('validation_error', '预设备注必须为字符串', 400)
      }
      const trimmedDesc = payload.description.trim()
      if (trimmedDesc.length > MAX_PRESET_DESCRIPTION_CHARS) {
        throw new HelmxError(
          'validation_error',
          `预设备注超过上限 ${MAX_PRESET_DESCRIPTION_CHARS} 字符`,
          400,
        )
      }
      if (trimmedDesc !== '') description = this.redact(trimmedDesc)
    }

    const workflowName = typeof payload.workflowName === 'string' ? payload.workflowName.trim() : ''
    if (workflowName === '') {
      throw new HelmxError('validation_error', '预设必须指定有效的 workflowName', 400)
    }

    let workflowSummary: SavedWorkflowSummary
    try {
      workflowSummary = this.library.get(workflowName)
    } catch (error) {
      if (error instanceof HelmxError && error.code === 'not_found') {
        throw new HelmxError('not_found', `关联工作流 "${workflowName}" 不存在`, 404, { workflowName })
      }
      throw error
    }
    if (workflowSummary.metadataError !== undefined) {
      throw new HelmxError(
        'workflow_script_invalid',
        `关联工作流 "${workflowName}" 元数据异常：${workflowSummary.metadataError}`,
        400,
        { workflowName },
      )
    }

    let nodeId: string | undefined
    if (payload.nodeId !== undefined) {
      if (!isValidNodeId(payload.nodeId)) {
        throw new HelmxError('validation_error', `nodeId 格式非法：${String(payload.nodeId)}`, 400, {
          nodeId: payload.nodeId,
        })
      }
      if (payload.nodeId !== 'local') nodeId = payload.nodeId
    }

    let cwd: string | undefined
    if (payload.cwd !== undefined) {
      if (typeof payload.cwd !== 'string' || payload.cwd.trim() === '' || !isAbsoluteTargetPath(payload.cwd)) {
        throw new HelmxError(
          'validation_error',
          `cwd 必须是非空绝对路径（收到 ${String(payload.cwd)}）`,
          400,
          { cwd: payload.cwd },
        )
      }
      cwd = payload.cwd
    }

    let profileId: string | undefined
    if (payload.profileId !== undefined) {
      if (typeof payload.profileId !== 'string' || payload.profileId.trim() === '') {
        throw new HelmxError('validation_error', 'profileId 必须为非空字符串', 400)
      }
      const trimmedProfile = payload.profileId.trim()
      if (this.hasProfile !== undefined && !(await this.hasProfile(trimmedProfile))) {
        throw new HelmxError('validation_error', `profileId 不存在：${trimmedProfile}`, 400, {
          profileId: trimmedProfile,
        })
      }
      profileId = trimmedProfile
    }

    let normalizedArgs: Record<string, unknown> | undefined
    if (payload.args !== undefined) {
      if (!isPlainRecord(payload.args)) {
        throw new HelmxError('validation_error', '预设 args 必须为 JSON 对象', 400)
      }
      let cloned: Record<string, unknown>
      try {
        cloned = JSON.parse(JSON.stringify(payload.args)) as Record<string, unknown>
        assertBoundarySafe(cloned, 'preset.args')
      } catch (error) {
        throw new HelmxError(
          'validation_error',
          `预设 args 必须是合法的 JSON 数据：${error instanceof Error ? error.message : String(error)}`,
          400,
        )
      }
      const redacted = redactJsonValue(cloned, this.redact)
      if (JSON.stringify(redacted) !== JSON.stringify(cloned)) {
        throw new HelmxError(
          'validation_error',
          '预设 args 禁止包含已登记的明文机密；请改用凭据或运行时注入',
          400,
        )
      }
      if (containsRedactedMarker(cloned)) {
        throw new HelmxError(
          'validation_error',
          '预设 args 包含脱敏占位符 [REDACTED]，请替换为真实非敏感参数后再保存',
          400,
        )
      }
      if (Object.keys(cloned).length > 0) normalizedArgs = cloned
    }

    if (workflowSummary.inputSchema !== undefined) {
      const checked = validateWorkflowInputArgs(workflowSummary.inputSchema, normalizedArgs)
      if (!checked.ok) {
        throw new HelmxError('validation_error', checked.message, 400, { workflowName })
      }
    }

    const now = Date.now()
    const record: WorkflowPreset = {
      id,
      name: this.redact(trimmedName),
      ...(description !== undefined ? { description } : {}),
      workflowName,
      ...(nodeId !== undefined ? { nodeId } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(profileId !== undefined ? { profileId } : {}),
      ...(normalizedArgs !== undefined ? { args: normalizedArgs } : {}),
      ...(payload.confirmBeforeRun === true ? { confirmBeforeRun: true } : {}),
      ...(payload.pinned === true ? { pinned: true } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }

    this.presets.set(id, record)
    this.kv.set(id, record)
    await this.kv.flush()

    const workflowsByName = new Map<string, SavedWorkflowSummary>([[workflowSummary.name, workflowSummary]])
    return {
      created: existing === undefined,
      preset: this.toView(record, workflowsByName, latestByPresetId),
    }
  }

  async delete(id: string): Promise<WorkflowPresetDeleteResult> {
    this.ensureHydrated()
    if (!this.presets.has(id)) {
      throw new HelmxError('not_found', `快捷预设不存在：${id}`, 404, { presetId: id })
    }
    this.presets.delete(id)
    this.kv.delete(id)
    await this.kv.flush()
    return { deleted: true, id }
  }

  async flush(): Promise<void> {
    await this.kv.flush()
  }
}
