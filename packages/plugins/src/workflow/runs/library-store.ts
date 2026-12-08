/**
 * runs/library-store.ts — Unified saved workflow library (`<dataDir>/workflows/<name>.js`)
 * and server-side persisted workflow launch presets (`ctx.kv('presets')`).
 */
import { randomBytes, randomUUID } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import {
  HelmxError,
  isAbsoluteTargetPath,
  isPlainObject,
  isValidNodeId,
  redactJsonValue,
} from '@helmx/protocol'
import type {
  SavedWorkflowDetail,
  SavedWorkflowSummary,
  WorkflowDeleteResult,
  WorkflowPreset,
  WorkflowPresetDeleteResult,
  WorkflowPresetHealth,
  WorkflowPresetLastRun,
  WorkflowPresetSaveResult,
  WorkflowPresetView,
  WorkflowSaveResult,
} from '../../contracts.js'
import {
  assertBoundarySafe,
  extractMeta,
  hasMetaDeclaration,
  MAX_SCRIPT_LENGTH,
  precheckScriptSyntax,
  validateWorkflowInputArgs,
  type WorkflowMeta,
} from '../dsl/index.js'
import { containsRedactedMarker, type WorkflowKvStore } from './run-repository.js'

export const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export const SAFE_PRESET_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const MAX_PRESET_NAME_CHARS = 120
export const MAX_PRESET_DESCRIPTION_CHARS = 500
const KV_PAGE_LIMIT = 1000

function fileStatsOf(path: string): { updatedAt: number; size: number } {
  try {
    const stats = statSync(path)
    return { updatedAt: Math.trunc(stats.mtimeMs), size: stats.size }
  } catch (error) {
    const err = error as NodeJS.ErrnoException
    throw new HelmxError('io_error', `cannot read file facts ${path}: ${err.message}`, 500, { path, code: err.code })
  }
}

function summaryFromSource(
  name: string,
  path: string,
  source: string,
  stats: { updatedAt: number; size: number },
): SavedWorkflowSummary {
  try {
    const { meta } = extractMeta(source)
    return {
      name,
      path,
      updatedAt: stats.updatedAt,
      size: stats.size,
      description: meta.description,
      ...(meta.runtime !== undefined ? { runtime: meta.runtime } : {}),
      ...(meta.whenToUse !== undefined ? { whenToUse: meta.whenToUse } : {}),
      ...(meta.phases !== undefined ? { phases: meta.phases } : {}),
      ...(meta.inputSchema !== undefined ? { inputSchema: meta.inputSchema } : {}),
    }
  } catch (error) {
    return {
      name,
      path,
      updatedAt: stats.updatedAt,
      size: stats.size,
      metadataError: error instanceof Error ? error.message : String(error),
    }
  }
}

export class WorkflowLibrary {
  constructor(private readonly dataDir: string) {}

  workflowsDir(): string {
    return join(this.dataDir, 'workflows')
  }

  list(): SavedWorkflowSummary[] {
    const dir = this.workflowsDir()
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch (error) {
      const err = error as NodeJS.ErrnoException
      if (err.code === 'ENOENT') return []
      throw new HelmxError('io_error', `cannot read workflows directory ${dir}: ${err.message}`, 500, { path: dir, code: err.code })
    }
    const out: SavedWorkflowSummary[] = []
    for (const entry of entries.sort()) {
      if (!entry.endsWith('.js')) continue
      const name = entry.slice(0, -3)
      if (!SAFE_NAME.test(name)) continue
      const path = join(dir, entry)
      let source: string
      try {
        source = readFileSync(path, 'utf-8')
      } catch (error) {
        const err = error as NodeJS.ErrnoException
        if (err.code === 'ENOENT') continue
        throw new HelmxError('io_error', `cannot read workflow script ${path}: ${err.message}`, 500, { path, code: err.code })
      }
      if (!hasMetaDeclaration(source)) continue
      out.push(summaryFromSource(name, path, source, fileStatsOf(path)))
    }
    return out
  }

  get(name: string): SavedWorkflowDetail {
    const path = this.resolveSavedName(name)
    const source = this.readScriptFile(path)
    return { ...summaryFromSource(name, path, source, fileStatsOf(path)), script: source }
  }

  save(request: { script: string; name?: string; overwrite?: boolean }): WorkflowSaveResult {
    if (typeof request.script !== 'string' || request.script.trim().length === 0) {
      throw new HelmxError('validation_error', 'save requires a non-empty script string', 400)
    }
    const script = request.script
    if (script.length > MAX_SCRIPT_LENGTH) {
      throw new HelmxError(
        'validation_error',
        `workflow script is ${script.length} chars, over the cap of ${MAX_SCRIPT_LENGTH}`,
        400,
      )
    }
    let meta: WorkflowMeta
    try {
      meta = precheckScriptSyntax(script).meta
    } catch (error) {
      throw new HelmxError(
        'workflow_script_invalid',
        `workflow script validation failed: ${error instanceof Error ? error.message : String(error)}`,
        400,
      )
    }

    const name = request.name ?? meta.name
    if (!SAFE_NAME.test(name)) {
      throw new HelmxError('validation_error', `workflow name "${name}" is invalid: must match ${SAFE_NAME.source}`, 400, { name })
    }
    if (request.name !== undefined && request.name !== meta.name) {
      throw new HelmxError(
        'validation_error',
        `save name ${request.name} disagrees with the script's meta.name "${meta.name}"; unify the names first`,
        400,
        { name: request.name, metaName: meta.name },
      )
    }

    const dir = this.workflowsDir()
    mkdirSync(dir, { recursive: true })
    const target = join(dir, `${name}.js`)
    const existing = this.savedEntryStats(name, target)
    if (existing !== undefined && request.overwrite !== true) {
      throw new HelmxError(
        'workflow_already_exists',
        `a workflow named ${name} already exists (${target}); overwrite: true is required to overwrite`,
        409,
        { name, path: target },
      )
    }

    const tmp = join(dir, `.save-${name}-${randomUUID()}.tmp`)
    try {
      const fd = openSync(tmp, 'wx', 0o644)
      try {
        writeSync(fd, script, null, 'utf8')
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      if (existing === undefined) {
        try {
          linkSync(tmp, target)
        } catch (error) {
          const err = error as NodeJS.ErrnoException
          if (err.code === 'EEXIST') {
            throw new HelmxError(
              'workflow_already_exists',
              `a workflow named ${name} already exists (concurrent write); overwrite: true is required`,
              409,
              { name, path: target },
            )
          }
          throw error
        }
        unlinkSync(tmp)
      } else {
        renameSync(tmp, target)
      }
    } catch (error) {
      try {
        unlinkSync(tmp)
      } catch {
        // Already consumed or never created.
      }
      if (error instanceof HelmxError) throw error
      const err = error as NodeJS.ErrnoException
      throw new HelmxError('io_error', `failed to write workflow definition ${target}: ${err.message}`, 500, {
        path: target,
        code: err.code,
      })
    }

    return {
      created: existing === undefined,
      workflow: summaryFromSource(name, target, script, fileStatsOf(target)),
    }
  }

  delete(name: string): WorkflowDeleteResult {
    if (!SAFE_NAME.test(name)) {
      throw new HelmxError('validation_error', `workflow name "${name}" is invalid: must match ${SAFE_NAME.source}`, 400, { name })
    }
    const dir = this.workflowsDir()
    const target = join(dir, `${name}.js`)
    let entry: ReturnType<typeof lstatSync>
    try {
      entry = lstatSync(target)
    } catch (error) {
      const err = error as NodeJS.ErrnoException
      if (err.code === 'ENOENT') throw new HelmxError('not_found', `workflow ${name} does not exist`, 404, { name, path: target })
      throw new HelmxError('io_error', `cannot read workflow entry ${target}: ${err.message}`, 500, { path: target, code: err.code })
    }
    if (entry.isSymbolicLink()) {
      const real = realpathSync(target)
      const expected = join(realpathSync(dir), `${name}.js`)
      if (real !== expected) {
        throw new HelmxError('validation_error', `workflow "${name}" is a symlink pointing outside the directory (${real}); refused`, 400, { name, real })
      }
    } else if (!entry.isFile()) {
      throw new HelmxError('validation_error', `workflow entry ${target} is not a regular file; refused`, 400, { name, path: target })
    }
    try {
      unlinkSync(target)
    } catch (error) {
      const err = error as NodeJS.ErrnoException
      throw new HelmxError('io_error', `failed to delete workflow definition ${target}: ${err.message}`, 500, { path: target, code: err.code })
    }
    return { deleted: true, name, path: target }
  }

  private savedEntryStats(name: string, target: string): { updatedAt: number; size: number } | undefined {
    try {
      const resolved = this.resolveSavedName(name)
      const stats = statSync(resolved)
      if (!stats.isFile()) {
        throw new HelmxError('validation_error', `workflow entry ${target} is not a regular file`, 400, { name, path: target })
      }
      return { updatedAt: Math.trunc(stats.mtimeMs), size: stats.size }
    } catch (error) {
      if (error instanceof HelmxError) throw error
      const err = error as NodeJS.ErrnoException
      if (err.code === 'ENOENT') return undefined
      throw new HelmxError('io_error', `cannot stat workflow entry ${target}: ${err.message}`, 500, { path: target, code: err.code })
    }
  }

  resolveSavedName(name: string): string {
    if (!SAFE_NAME.test(name)) {
      throw new HelmxError('validation_error', `workflow name "${name}" is invalid: must match ${SAFE_NAME.source}`, 400, { name })
    }
    const dir = this.workflowsDir()
    const target = join(dir, `${name}.js`)
    try {
      const real = realpathSync(target)
      const realDir = realpathSync(dir)
      if (real !== join(realDir, `${name}.js`)) {
        throw new HelmxError('validation_error', `workflow "${name}" is a symlink pointing outside the directory (${real}); refused`, 400, { name, real })
      }
      return target
    } catch (error) {
      if (error instanceof HelmxError) throw error
      const err = error as NodeJS.ErrnoException
      if (err.code === 'ENOENT') return target
      throw new HelmxError('io_error', `cannot resolve workflow path ${target}: ${err.message}`, 500, { path: target, code: err.code })
    }
  }

  resolveExplicitPath(scriptPath: string): string {
    return resolve(scriptPath)
  }

  readScriptFile(path: string): string {
    let source: string
    try {
      const st = statSync(path)
      if (!st.isFile()) throw new HelmxError('not_found', `workflow script is not a regular file: ${path}`, 404, { path })
      source = readFileSync(path, 'utf-8')
    } catch (error) {
      if (error instanceof HelmxError) throw error
      const err = error as NodeJS.ErrnoException
      throw new HelmxError('not_found', `workflow script file unreadable (${err.code ?? 'unknown'}): ${path}`, 404, { path, code: err.code })
    }
    if (source.length > MAX_SCRIPT_LENGTH) {
      throw new HelmxError('validation_error', `workflow script is ${source.length} chars, over the cap of ${MAX_SCRIPT_LENGTH}`, 400, { path })
    }
    return source
  }

  peekMeta(script: string): WorkflowMeta | undefined {
    try {
      return extractMeta(script).meta
    } catch {
      return undefined
    }
  }
}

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

function validatePersistedPreset(key: string, value: unknown): WorkflowPreset {
  const fail = (detail: string): never => {
    throw new HelmxError('workflow_preset_corrupt', `workflow preset ${key} ${detail}`, 500, { presetId: key })
  }
  if (!isPlainObject(value)) fail('is not an object')
  const rec = value as Record<string, unknown>
  if (rec['id'] !== key || !SAFE_PRESET_ID.test(key)) fail('id mismatch or invalid')
  if (typeof rec['name'] !== 'string' || rec['name'].trim() === '') fail('name invalid')
  if (typeof rec['workflowName'] !== 'string' || rec['workflowName'].trim() === '') fail('workflowName invalid')
  if (rec['description'] !== undefined && typeof rec['description'] !== 'string') fail('description invalid')
  if (rec['nodeId'] !== undefined && !isValidNodeId(rec['nodeId'])) fail('nodeId invalid')
  if (rec['cwd'] !== undefined && (typeof rec['cwd'] !== 'string' || rec['cwd'].trim() === '')) fail('cwd invalid')
  if (rec['profileId'] !== undefined && (typeof rec['profileId'] !== 'string' || rec['profileId'].trim() === '')) {
    fail('profileId invalid')
  }
  if (rec['args'] !== undefined && !isPlainObject(rec['args'])) fail('args must be a plain object')
  if (rec['confirmBeforeRun'] !== undefined && typeof rec['confirmBeforeRun'] !== 'boolean') {
    fail('confirmBeforeRun invalid')
  }
  if (rec['pinned'] !== undefined && typeof rec['pinned'] !== 'boolean') {
    fail('pinned invalid')
  }
  if (typeof rec['createdAt'] !== 'number' || !Number.isFinite(rec['createdAt'])) fail('createdAt invalid')
  if (typeof rec['updatedAt'] !== 'number' || !Number.isFinite(rec['updatedAt'])) fail('updatedAt invalid')
  return rec as unknown as WorkflowPreset
}

export function evaluatePresetHealth(
  preset: WorkflowPreset,
  workflowsByName: ReadonlyMap<string, SavedWorkflowSummary>,
): WorkflowPresetHealth {
  const workflow = workflowsByName.get(preset.workflowName)
  if (workflow === undefined) {
    return { status: 'missing_workflow', message: `关联工作流 "${preset.workflowName}" 不存在或已被删除` }
  }
  if (workflow.metadataError !== undefined) {
    return { status: 'metadata_error', message: `关联工作流元数据异常：${workflow.metadataError}` }
  }
  if (workflow.inputSchema !== undefined) {
    const checked = validateWorkflowInputArgs(workflow.inputSchema, preset.args)
    if (!checked.ok) return { status: 'invalid_args', message: checked.message }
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
    return new Map(this.library.list().map((wf) => [wf.name, wf]))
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
    if (preset === undefined) throw new HelmxError('not_found', `快捷预设不存在：${id}`, 404, { presetId: id })
    return preset
  }

  get(id: string, latestByPresetId?: ReadonlyMap<string, WorkflowPresetLastRun>): WorkflowPresetView {
    return this.toView(this.getRaw(id), this.workflowsMap(), latestByPresetId)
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
      throw new HelmxError('preset_already_exists', `预设 "${id}" 已存在；如需覆盖更新请传入 overwrite: true`, 409, {
        presetId: id,
      })
    }

    const trimmedName = typeof payload.name === 'string' ? payload.name.trim() : ''
    if (trimmedName === '' || trimmedName.length > MAX_PRESET_NAME_CHARS) {
      throw new HelmxError('validation_error', `预设名称必须为 1..${MAX_PRESET_NAME_CHARS} 字符的非空字符串`, 400)
    }

    let description: string | undefined
    if (payload.description !== undefined) {
      if (typeof payload.description !== 'string') throw new HelmxError('validation_error', '预设备注必须为字符串', 400)
      const trimmedDesc = payload.description.trim()
      if (trimmedDesc.length > MAX_PRESET_DESCRIPTION_CHARS) {
        throw new HelmxError('validation_error', `预设备注超过上限 ${MAX_PRESET_DESCRIPTION_CHARS} 字符`, 400)
      }
      if (trimmedDesc !== '') description = this.redact(trimmedDesc)
    }

    const workflowName = typeof payload.workflowName === 'string' ? payload.workflowName.trim() : ''
    if (workflowName === '') throw new HelmxError('validation_error', '预设必须指定有效的 workflowName', 400)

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
      throw new HelmxError('workflow_script_invalid', `关联工作流 "${workflowName}" 元数据异常：${workflowSummary.metadataError}`, 400, {
        workflowName,
      })
    }

    let nodeId: string | undefined
    if (payload.nodeId !== undefined) {
      if (!isValidNodeId(payload.nodeId)) {
        throw new HelmxError('validation_error', `nodeId 格式非法：${String(payload.nodeId)}`, 400, { nodeId: payload.nodeId })
      }
      if (payload.nodeId !== 'local') nodeId = payload.nodeId
    }

    let cwd: string | undefined
    if (payload.cwd !== undefined) {
      if (typeof payload.cwd !== 'string' || payload.cwd.trim() === '' || !isAbsoluteTargetPath(payload.cwd)) {
        throw new HelmxError('validation_error', `cwd 必须是非空绝对路径（收到 ${String(payload.cwd)}）`, 400, { cwd: payload.cwd })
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
        throw new HelmxError('validation_error', `profileId 不存在：${trimmedProfile}`, 400, { profileId: trimmedProfile })
      }
      profileId = trimmedProfile
    }

    let normalizedArgs: Record<string, unknown> | undefined
    if (payload.args !== undefined) {
      if (!isPlainObject(payload.args)) throw new HelmxError('validation_error', '预设 args 必须为 JSON 对象', 400)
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
        throw new HelmxError('validation_error', '预设 args 禁止包含已登记的明文机密；请改用凭据或运行时注入', 400)
      }
      if (containsRedactedMarker(cloned)) {
        throw new HelmxError('validation_error', '预设 args 包含脱敏占位符 [REDACTED]，请替换为真实非敏感参数后再保存', 400)
      }
      if (Object.keys(cloned).length > 0) normalizedArgs = cloned
    }

    if (workflowSummary.inputSchema !== undefined) {
      const checked = validateWorkflowInputArgs(workflowSummary.inputSchema, normalizedArgs)
      if (!checked.ok) throw new HelmxError('validation_error', checked.message, 400, { workflowName })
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

    return {
      created: existing === undefined,
      preset: this.toView(record, new Map([[workflowSummary.name, workflowSummary]]), latestByPresetId),
    }
  }

  async delete(id: string): Promise<WorkflowPresetDeleteResult> {
    this.ensureHydrated()
    if (!this.presets.has(id)) throw new HelmxError('not_found', `快捷预设不存在：${id}`, 404, { presetId: id })
    this.presets.delete(id)
    this.kv.delete(id)
    await this.kv.flush()
    return { deleted: true, id }
  }

  async flush(): Promise<void> {
    await this.kv.flush()
  }
}
