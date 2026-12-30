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
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { nativeRealpathSync, sameCanonicalPath } from '@helmx/env-io'
import { errorMessageOf, HelmxError, isPlainObject, isValidNodeId, redactJsonValue, validateOrThrow } from '@helmx/protocol'
import { WORKFLOW_DATE_RULES_SCHEMA, WORKFLOW_NOTIFY_SCHEMA } from '../../contracts.js'
import type {
  SavedWorkflowDetail,
  SavedWorkflowSummary,
  WorkflowDeleteResult,
  WorkflowPreset,
  WorkflowPresetDeleteResult,
  WorkflowPresetHealth,
  WorkflowPresetLastRun,
  WorkflowPresetSaveRequest,
  WorkflowPresetSaveResult,
  WorkflowPresetView,
  WorkflowSaveResult,
} from '../../contracts.js'
import { listAllKvEntries } from '../../shared-helpers.js'
import { readSavedScript } from './script-source.js'
import type { HelmxHostApi, ResourceTick } from '@helmx/protocol'
import { WORKFLOW_PLUGIN_ID, workflowDefinitionRef } from '../reference-model.js'
import { materializeWorkflowDateRules } from '../date-rules.js'
import {
  assertBoundarySafe,
  canRunWithoutArgs,
  extractMeta,
  hasMetaDeclaration,
  MAX_SCRIPT_LENGTH,
  precheckScriptSyntax,
  validateWorkflowInputArgs,
  type WorkflowMeta,
} from '../dsl/index.js'
import {
  assertValidAbsoluteCwd,
  assertValidNodeIdOption,
  assertValidProfileId,
  compactObj,
  containsRedactedMarker,
  type WorkflowKvStore,
} from './run-repository.js'

export const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export const SAFE_PRESET_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const MAX_PRESET_NAME_CHARS = 120
export const MAX_PRESET_DESCRIPTION_CHARS = 500

function ioErr(action: string, path: string, error: unknown): HelmxError {
  const err = error as NodeJS.ErrnoException
  return new HelmxError('io_error', `${action} ${path}: ${err.message}`, 500, { path, code: err.code })
}

function fileStatsOf(path: string): { updatedAt: number; size: number } {
  try {
    const stats = statSync(path)
    return { updatedAt: Math.trunc(stats.mtimeMs), size: stats.size }
  } catch (error) {
    throw ioErr('cannot read file facts', path, error)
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
    return compactObj({
      name,
      path,
      updatedAt: stats.updatedAt,
      size: stats.size,
      description: meta.description,
      runtime: meta.runtime,
      whenToUse: meta.whenToUse,
      phases: meta.phases,
      inputSchema: meta.inputSchema,
      // 与无参启动同源判定（normalize → default 补全 → validate），供工作流库一键运行与全局搜索单真源消费。
      canRunWithoutArgs: canRunWithoutArgs(meta.inputSchema),
    })
  } catch (error) {
    return {
      name,
      path,
      updatedAt: stats.updatedAt,
      size: stats.size,
      metadataError: errorMessageOf(error),
      canRunWithoutArgs: false,
    }
  }
}

function assertSafeWorkflowName(name: string): void {
  if (!SAFE_NAME.test(name)) {
    throw new HelmxError('validation_error', `workflow name "${name}" is invalid: must match ${SAFE_NAME.source}`, 400, { name })
  }
}

function assertSymlinkInsideDir(dir: string, target: string, name: string): void {
  const real = nativeRealpathSync(target)
  if (!sameCanonicalPath(real, join(nativeRealpathSync(dir), `${name}.js`))) {
    throw new HelmxError('validation_error', `workflow "${name}" is a symlink pointing outside the directory (${real}); refused`, 400, {
      name,
      real,
    })
  }
}

export class WorkflowLibrary {
  constructor(private readonly dataDir: string, private readonly host: Pick<HelmxHostApi, 'assertResourceAccess'>) {}

  assertDefinition(name: string, tick: ResourceTick) {
    this.host.assertResourceAccess([workflowDefinitionRef(name)], tick)
  }

  assertPreset(id: string, tick: ResourceTick) {
    this.host.assertResourceAccess([{ provider: WORKFLOW_PLUGIN_ID, kind: 'preset', id }], tick)
  }

  visible(name: string, presetId?: string) {
    try {
      if (presetId) this.assertPreset(presetId, 'read')
      this.assertDefinition(name, 'read')
      return true
    } catch (error) {
      if (error instanceof HelmxError && error.code === 'resource_forbidden') return false
      throw error
    }
  }

  workflowsDir(): string {
    return join(this.dataDir, 'workflows')
  }

  list(): SavedWorkflowSummary[] {
    const dir = this.workflowsDir()
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw ioErr('cannot read workflows directory', dir, error)
    }
    const out: SavedWorkflowSummary[] = []
    for (const entry of entries.sort()) {
      if (!entry.endsWith('.js')) continue
      const name = entry.slice(0, -3)
      if (!SAFE_NAME.test(name) || !this.visible(name)) continue
      const path = join(dir, entry)
      let source: string
      try {
        source = readFileSync(path, 'utf-8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw ioErr('cannot read workflow script', path, error)
      }
      if (!hasMetaDeclaration(source)) continue
      out.push(summaryFromSource(name, path, source, fileStatsOf(path)))
    }
    return out
  }

  get(name: string): SavedWorkflowDetail {
    const { scriptPath, script } = readSavedScript(this, name)
    return { ...summaryFromSource(name, scriptPath, script, fileStatsOf(scriptPath)), script }
  }

  save(request: { script: string; name?: string; overwrite?: boolean }): WorkflowSaveResult {
    const script = request.script
    if (typeof script !== 'string' || script.trim().length === 0) {
      throw new HelmxError('validation_error', 'save requires a non-empty script string', 400)
    }
    if (script.length > MAX_SCRIPT_LENGTH) {
      throw new HelmxError('validation_error', `workflow script is ${script.length} chars, over the cap of ${MAX_SCRIPT_LENGTH}`, 400)
    }
    let meta: WorkflowMeta
    try {
      meta = precheckScriptSyntax(script).meta
    } catch (error) {
      throw new HelmxError('workflow_script_invalid', `workflow script validation failed: ${errorMessageOf(error)}`, 400)
    }

    const name = request.name ?? meta.name
    assertSafeWorkflowName(name)
    this.assertDefinition(name, 'write')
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
      throw new HelmxError('workflow_already_exists', `a workflow named ${name} already exists (${target}); overwrite: true is required to overwrite`, 409, {
        name,
        path: target,
      })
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
      this.assertDefinition(name, 'write')
      if (existing === undefined) {
        try {
          linkSync(tmp, target)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
            throw new HelmxError('workflow_already_exists', `a workflow named ${name} already exists (concurrent write); overwrite: true is required`, 409, {
              name,
              path: target,
            })
          }
          throw error
        }
        unlinkSync(tmp)
      } else {
        renameSync(tmp, target)
      }
    } catch (error) {
      try { unlinkSync(tmp) } catch { /* already consumed */ }
      if (error instanceof HelmxError) throw error
      throw ioErr('failed to write workflow definition', target, error)
    }

    return { created: existing === undefined, workflow: summaryFromSource(name, target, script, fileStatsOf(target)) }
  }

  delete(name: string): WorkflowDeleteResult {
    assertSafeWorkflowName(name)
    this.assertDefinition(name, 'write')
    const dir = this.workflowsDir()
    const target = join(dir, `${name}.js`)
    let entry: ReturnType<typeof lstatSync>
    try {
      entry = lstatSync(target)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new HelmxError('not_found', `workflow ${name} does not exist`, 404, { name, path: target })
      }
      throw ioErr('cannot read workflow entry', target, error)
    }
    if (entry.isSymbolicLink()) assertSymlinkInsideDir(dir, target, name)
    else if (!entry.isFile()) {
      throw new HelmxError('validation_error', `workflow entry ${target} is not a regular file; refused`, 400, { name, path: target })
    }
    try {
      unlinkSync(target)
    } catch (error) {
      throw ioErr('failed to delete workflow definition', target, error)
    }
    return { deleted: true, name, path: target }
  }

  private savedEntryStats(name: string, target: string): { updatedAt: number; size: number } | undefined {
    try {
      const stats = statSync(this.resolveSavedName(name))
      if (!stats.isFile()) throw new HelmxError('validation_error', `workflow entry ${target} is not a regular file`, 400, { name, path: target })
      return { updatedAt: Math.trunc(stats.mtimeMs), size: stats.size }
    } catch (error) {
      if (error instanceof HelmxError) throw error
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw ioErr('cannot stat workflow entry', target, error)
    }
  }

  resolveSavedName(name: string): string {
    assertSafeWorkflowName(name)
    this.assertDefinition(name, 'read')
    const dir = this.workflowsDir()
    const target = join(dir, `${name}.js`)
    try {
      assertSymlinkInsideDir(dir, target, name)
      return target
    } catch (error) {
      if (error instanceof HelmxError) throw error
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return target
      throw ioErr('cannot resolve workflow path', target, error)
    }
  }

  resolveExplicitPath(scriptPath: string): string {
    return resolve(scriptPath)
  }

  readScriptFile(path: string): string {
    let source: string
    try {
      if (!statSync(path).isFile()) throw new HelmxError('not_found', `workflow script is not a regular file: ${path}`, 404, { path })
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

export type SavePresetPayload = Omit<WorkflowPresetSaveRequest, 'fromRunId' | 'workflowName'> & { workflowName: string }

function validatePersistedPreset(key: string, value: unknown): WorkflowPreset {
  const fail = (detail: string): never => {
    throw new HelmxError('workflow_preset_corrupt', `workflow preset ${key} ${detail}`, 500, { presetId: key })
  }
  const nonEmpty = (v: unknown): boolean => typeof v === 'string' && v.trim() !== ''
  if (!isPlainObject(value)) fail('is not an object')
  const rec = value as Record<string, unknown>
  if (rec['id'] !== key || !SAFE_PRESET_ID.test(key)) fail('id mismatch or invalid')
  if (!nonEmpty(rec['name'])) fail('name invalid')
  if (!nonEmpty(rec['workflowName'])) fail('workflowName invalid')
  if (rec['description'] !== undefined && typeof rec['description'] !== 'string') fail('description invalid')
  if (rec['nodeId'] !== undefined && !isValidNodeId(rec['nodeId'])) fail('nodeId invalid')
  for (const field of ['cwd', 'profileId']) {
    if (rec[field] !== undefined && !nonEmpty(rec[field])) fail(`${field} invalid`)
  }
  if (rec['args'] !== undefined && !isPlainObject(rec['args'])) fail('args must be a plain object')
  if (rec['notify'] !== undefined) {
    validateOrThrow(WORKFLOW_NOTIFY_SCHEMA, rec['notify'], `workflow preset ${key} notify invalid`, 'workflow_preset_corrupt', 500, { presetId: key })
  }
  if (rec['dateRules'] !== undefined) {
    validateOrThrow(WORKFLOW_DATE_RULES_SCHEMA, rec['dateRules'], `workflow preset ${key} dateRules invalid`, 'workflow_preset_corrupt', 500, { presetId: key })
  }
  for (const field of ['confirmBeforeRun', 'pinned']) {
    if (rec[field] !== undefined && typeof rec[field] !== 'boolean') fail(`${field} invalid`)
  }
  for (const field of ['createdAt', 'updatedAt']) {
    if (typeof rec[field] !== 'number' || !Number.isFinite(rec[field])) fail(`${field} invalid`)
  }
  return rec as unknown as WorkflowPreset
}

export function validatePresetArgs(
  preset: Pick<WorkflowPreset, 'args' | 'dateRules'>,
  workflow: Pick<SavedWorkflowSummary, 'name' | 'inputSchema'>,
  now: number,
): void {
  const schema = workflow.inputSchema
  const args = materializeWorkflowDateRules({ schema, args: preset.args, explicitArgs: preset.args, dateRules: preset.dateRules, now })
  if (schema !== undefined) {
    const checked = validateWorkflowInputArgs(schema, args)
    if (!checked.ok) throw new HelmxError('validation_error', checked.message, 400, { workflowName: workflow.name, errors: checked.errors })
  }
}

export function evaluatePresetHealth(
  preset: WorkflowPreset,
  workflowsByName: ReadonlyMap<string, SavedWorkflowSummary>,
  now = Date.now(),
): WorkflowPresetHealth {
  const workflow = workflowsByName.get(preset.workflowName)
  if (workflow === undefined) return { status: 'missing_workflow', message: `关联工作流 "${preset.workflowName}" 不存在或已被删除` }
  if (workflow.metadataError !== undefined) return { status: 'metadata_error', message: `关联工作流元数据异常：${workflow.metadataError}` }
  try { validatePresetArgs(preset, workflow, now) }
  catch (error) {
    if (!(error instanceof HelmxError) || error.code !== 'validation_error') throw error
    return { status: 'invalid_args', message: error.message }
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
    for (const entry of listAllKvEntries(this.kv)) {
      const preset = validatePersistedPreset(entry.key, entry.value)
      this.presets.set(preset.id, preset)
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
    health: WorkflowPresetHealth,
    latestByPresetId?: ReadonlyMap<string, WorkflowPresetLastRun>,
  ): WorkflowPresetView {
    return compactObj({
      ...preset,
      health,
      lastRun: latestByPresetId?.get(preset.id),
    })
  }

  private workflowsMap(): Map<string, SavedWorkflowSummary> {
    return new Map(this.library.list().map((wf) => [wf.name, wf]))
  }

  list(latestByPresetId?: ReadonlyMap<string, WorkflowPresetLastRun>): WorkflowPresetView[] {
    this.ensureHydrated()
    const workflowsByName = this.workflowsMap()
    const now = Date.now()
    const activityAt = (p: WorkflowPreset): number => Math.max(latestByPresetId?.get(p.id)?.createdAt ?? 0, p.updatedAt)
    return [...this.presets.values()]
      .filter(preset => this.library.visible(preset.workflowName, preset.id))
      .sort((a, b) => (b.pinned === true ? 1 : 0) - (a.pinned === true ? 1 : 0) || activityAt(b) - activityAt(a) || a.id.localeCompare(b.id))
      .map((preset) => this.toView(preset, evaluatePresetHealth(preset, workflowsByName, now), latestByPresetId))
  }

  getRaw(id: string): WorkflowPreset {
    this.library.assertPreset(id, 'read')
    this.ensureHydrated()
    const preset = this.presets.get(id)
    if (preset === undefined) throw new HelmxError('not_found', `快捷预设不存在：${id}`, 404, { presetId: id })
    this.library.assertDefinition(preset.workflowName, 'read')
    return preset
  }

  get(id: string, latestByPresetId?: ReadonlyMap<string, WorkflowPresetLastRun>): WorkflowPresetView {
    const preset = this.getRaw(id)
    return this.toView(preset, evaluatePresetHealth(preset, this.workflowsMap()), latestByPresetId)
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
        throw new HelmxError('validation_error', `预设 ID "${String(payload.id)}" 非法：须匹配 ${SAFE_PRESET_ID.source}`, 400, {
          presetId: payload.id,
        })
      }
      id = trimmedId
    } else {
      id = this.generatePresetId()
    }

    this.library.assertPreset(id, 'write')
    const existing = this.presets.get(id)
    if (existing !== undefined && payload.overwrite !== true) {
      throw new HelmxError('preset_already_exists', `预设 "${id}" 已存在；如需覆盖更新请传入 overwrite: true`, 409, { presetId: id })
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

    if (payload.notify !== undefined) validateOrThrow(WORKFLOW_NOTIFY_SCHEMA, payload.notify, 'Invalid preset notification policy')
    const validatedNodeId = assertValidNodeIdOption(payload.nodeId)
    const nodeId = validatedNodeId !== undefined && validatedNodeId !== 'local' ? validatedNodeId : undefined
    const cwd = assertValidAbsoluteCwd(payload.cwd)
    const profileId = await assertValidProfileId(payload.profileId, this.hasProfile)

    let normalizedArgs: Record<string, unknown> | undefined
    if (payload.args !== undefined) {
      if (!isPlainObject(payload.args)) throw new HelmxError('validation_error', '预设 args 必须为 JSON 对象', 400)
      let cloned: Record<string, unknown>
      try {
        cloned = JSON.parse(JSON.stringify(payload.args)) as Record<string, unknown>
        assertBoundarySafe(cloned, 'preset.args')
      } catch (error) {
        throw new HelmxError('validation_error', `预设 args 必须是合法的 JSON 数据：${errorMessageOf(error)}`, 400)
      }
      if (JSON.stringify(redactJsonValue(cloned, this.redact)) !== JSON.stringify(cloned)) {
        throw new HelmxError('validation_error', '预设 args 禁止包含已登记的明文机密；请改用凭据或运行时注入', 400)
      }
      if (containsRedactedMarker(cloned)) {
        throw new HelmxError('validation_error', '预设 args 包含脱敏占位符 [REDACTED]，请替换为真实非敏感参数后再保存', 400)
      }
      if (Object.keys(cloned).length > 0) normalizedArgs = cloned
    }

    const now = Date.now()
    // Validate the effective launch args while keeping the stored preset relative.
    validatePresetArgs({ args: normalizedArgs, dateRules: payload.dateRules }, workflowSummary, now)
    const record: WorkflowPreset = compactObj({
      id,
      name: this.redact(trimmedName),
      description,
      workflowName,
      nodeId,
      cwd,
      profileId,
      args: normalizedArgs,
      dateRules: payload.dateRules?.length ? payload.dateRules.map(({ preset, timezone, start, end, days }) =>
        compactObj({ preset, timezone, start, end, days })) : undefined,
      notify: payload.notify,
      confirmBeforeRun: payload.confirmBeforeRun === true ? true : undefined,
      pinned: payload.pinned === true ? true : undefined,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    })

    this.library.assertPreset(id, 'write')
    this.library.assertDefinition(workflowName, 'read')
    this.presets.set(id, record)
    this.kv.set(id, record)
    await this.kv.flush()
    this.library.assertPreset(id, 'read')
    this.library.assertDefinition(workflowName, 'read')
    return {
      created: existing === undefined,
      preset: this.toView(record, { status: 'ok' }, latestByPresetId),
    }
  }

  async delete(id: string): Promise<WorkflowPresetDeleteResult> {
    this.library.assertPreset(id, 'write')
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
