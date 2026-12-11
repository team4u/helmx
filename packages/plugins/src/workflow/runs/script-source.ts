/**
 * runs/script-source.ts — Unified workflow script source resolution (`name` | `script` | `scriptPath` | `skill`)
 * shared across `workflows.save`, `workflows.run`, `SubagentWorkflow`, and nested DSL `workflow()`.
 *
 * Honesty invariants:
 * - Source fields are strictly mutually exclusive (`400 validation_error` when >1 provided or required source omitted);
 * - Remote `scriptPath` ALWAYS reads over EnvFabric (`isNodeOnline` + `executionEnv` + `readFileBounded`), failing
 *   immediately with `409 node_offline` when offline and NEVER silently falling back to Hub local disk;
 * - `skill: { skillId, path }` delegates to the host skill port (`Profile.skills` whitelist, active plugin ownership,
 *   and `Hub > ~/.agents/skills > node/workspace` priority);
 * - Enforces `MAX_SCRIPT_LENGTH` uniformly across all sources (`400 validation_error`).
 */
import { posix, win32 } from 'node:path'
import {
  HelmxError,
  assertSafeSkillRelativePath,
  assertSkillId,
  isAbsoluteTargetPath,
  isValidNodeId,
  pathRulesForShape,
  s,
  targetPathShape,
  type HostSkillReadOptions,
} from '@helmx/protocol'
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import { readFileBounded, type BoundedReadFailure } from '@helmx/env-io'
import type { WorkflowSkillRef } from '../../contracts.js'
import { MAX_SCRIPT_LENGTH } from '../dsl/index.js'
import type { WorkflowLibrary } from './library-store.js'
import type { WorkflowServiceHost } from './types.js'

const MAX_SCRIPT_READ_BYTES = MAX_SCRIPT_LENGTH * 4

/** Shared JSON Schema for `skill: { skillId, path }` across actions and model tools. */
export const WORKFLOW_SKILL_SOURCE_SCHEMA = s.object(
  {
    skillId: s.string({
      minLength: 1,
      description: 'Skill ID visible to the current conversation/profile or Hub',
    }),
    path: s.string({
      minLength: 1,
      description: 'Relative path to the companion script inside the skill bundle (e.g. workflows/review.js)',
    }),
  },
  { description: 'Load a companion workflow script directly from a Skill bundle' },
)

export function validateWorkflowSkillRef(raw: unknown): WorkflowSkillRef {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HelmxError('validation_error', 'skill 必须是 { skillId, path } 对象', 400)
  }
  const rec = raw as Record<string, unknown>
  for (const key of Object.keys(rec)) {
    if (key !== 'skillId' && key !== 'path') {
      throw new HelmxError('validation_error', `skill 包含未识别字段 "${key}"（仅支持 skillId 与 path）`, 400, {
        field: key,
      })
    }
  }
  const rawSkillId = rec['skillId']
  const rawPath = rec['path']
  if (typeof rawSkillId !== 'string' || rawSkillId.trim() === '') {
    throw new HelmxError('validation_error', 'skill.skillId 必须为非空字符串', 400)
  }
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    throw new HelmxError('validation_error', 'skill.path 必须为非空字符串', 400)
  }
  try {
    assertSkillId(rawSkillId)
  } catch (err) {
    throw new HelmxError(
      'validation_error',
      `skill.skillId 非法：${err instanceof Error ? err.message : String(err)}`,
      400,
      { skillId: rawSkillId },
    )
  }
  let normalizedPath: string
  try {
    normalizedPath = assertSafeSkillRelativePath(rawPath)
  } catch (err) {
    throw new HelmxError(
      'validation_error',
      `skill.path 非法：${err instanceof Error ? err.message : String(err)}`,
      400,
      { skillId: rawSkillId, path: rawPath },
    )
  }
  return { skillId: rawSkillId, path: normalizedPath }
}

/** Cross-platform display name derived from a script path (`review.js` / `review.mjs` -> `review`). */
export function deriveScriptPathLabel(scriptPath: string): string {
  const base = pathRulesForShape(targetPathShape(scriptPath)).basename(scriptPath)
  if (base.endsWith('.mjs')) return base.slice(0, -4)
  if (base.endsWith('.js')) return base.slice(0, -3)
  return base
}

/** Windows drive-relative path (`C:rel` or bare `C:`): depends on per-drive process cwd and must never bypass cwd guardrails. */
const WINDOWS_DRIVE_RELATIVE = /^[A-Za-z]:($|[^\\/])/

function isHomeRelativePath(rawPath: string): boolean {
  return rawPath === '~' || rawPath.startsWith('~/') || rawPath.startsWith('~\\')
}

/**
 * Strict lexical workspace containment mirroring kernel `Profile.restrictToCwd` (`isStrictlyInsideRoot`):
 * `target` must be strictly beneath `root` (never equal to `root` itself, immune to `/repo-evil` prefix collisions,
 * case-insensitive on Windows path shapes).
 */
function isStrictlyInsideWorkspace(target: string, root: string, shape: 'posix' | 'win32'): boolean {
  const isWin = shape === 'win32'
  const t = isWin ? target.toLowerCase() : target
  const r = isWin ? root.toLowerCase() : root
  if (t === r) return false
  const sep = isWin ? '\\' : '/'
  if (r.endsWith(sep)) {
    return t.startsWith(r) && t.length > r.length
  }
  return t.startsWith(r + sep)
}

/** Query whether a Profile enforces `restrictToCwd: true` (propagates fail-closed host read errors). */
export async function isProfileRestrictedToCwd(
  host: Pick<WorkflowServiceHost, 'isProfileRestrictedToCwd'>,
  profileId: string | undefined,
): Promise<boolean> {
  if (profileId === undefined || host.isProfileRestrictedToCwd === undefined) return false
  return (await host.isProfileRestrictedToCwd(profileId)) === true
}

function mapBoundedReadFailure(
  nodeId: string,
  safePath: string,
  failure: BoundedReadFailure,
  redact: (text: string) => string,
): HelmxError {
  switch (failure.stage) {
    case 'not_regular_file':
      return new HelmxError(
        'not_found',
        `工作流脚本不是普通文件（kind=${failure.fileKind}，node=${nodeId}）：${safePath}`,
        404,
        { nodeId, path: safePath, fileKind: failure.fileKind },
      )
    case 'size_exceeded':
    case 'read_exceeded':
      return new HelmxError(
        'validation_error',
        `工作流脚本超过大小上限（最大 ${MAX_SCRIPT_LENGTH} 字符，node=${nodeId}）：${safePath}`,
        400,
        { nodeId, path: safePath },
      )
    case 'binary_file':
      return new HelmxError(
        'validation_error',
        `工作流脚本为二进制文件，拒绝读取（node=${nodeId}）：${safePath}`,
        400,
        { nodeId, path: safePath },
      )
    case 'outside_dir':
      return new HelmxError('path_outside_workspace', `工作流脚本路径越界（node=${nodeId}）：${safePath}`, 403, {
        nodeId,
        path: safePath,
      })
    case 'file_changed':
    case 'size_mismatch':
      return new HelmxError(
        'io_error',
        `读取工作流脚本期间文件发生变化（node=${nodeId}）：${safePath}`,
        409,
        { nodeId, path: safePath },
      )
    case 'canonical':
    case 'open':
    case 'info':
    case 'read':
    case 'after_info': {
      const safeMsg = redact(failure.message)
      if (failure.code === 'not_found' || failure.code === 'not_directory' || failure.code === 'is_directory') {
        return new HelmxError(
          'not_found',
          `工作流脚本文件不存在（node=${nodeId}）：${safePath}`,
          404,
          { nodeId, path: safePath, code: failure.code },
        )
      }
      if (failure.code === 'aborted') {
        return new HelmxError('aborted', `读取工作流脚本已取消（node=${nodeId}）：${safePath}`, 499, {
          nodeId,
          path: safePath,
        })
      }
      if (failure.code === 'permission_denied') {
        return new HelmxError(
          'permission_denied',
          `无权读取工作流脚本文件（node=${nodeId}）：${safePath}`,
          403,
          { nodeId, path: safePath, code: failure.code },
        )
      }
      if (failure.code === 'invalid') {
        return new HelmxError(
          'validation_error',
          `工作流脚本路径非法（node=${nodeId}）：${safePath}（${safeMsg}）`,
          400,
          { nodeId, path: safePath, code: failure.code },
        )
      }
      return new HelmxError(
        'io_error',
        `读取工作流脚本失败（node=${nodeId}，${failure.code}）：${safePath}（${safeMsg}）`,
        nodeId === 'local' ? 500 : 502,
        { nodeId, path: safePath, code: failure.code },
      )
    }
  }
}

export async function readNodeScriptFile(params: {
  rawPath: unknown
  nodeId: string
  cwd?: string
  restrictToCwd?: boolean
  host: Pick<WorkflowServiceHost, 'executionEnv' | 'isNodeOnline'>
  library: Pick<WorkflowLibrary, 'resolveExplicitPath' | 'readScriptFile'>
  redact: (text: string) => string
  signal?: AbortSignal
}): Promise<{ script: string; resolvedPath: string }> {
  const { rawPath, nodeId, cwd, restrictToCwd, host, library, redact, signal } = params
  if (typeof rawPath !== 'string' || rawPath.trim() === '' || rawPath.includes('\0')) {
    throw new HelmxError('validation_error', 'scriptPath 必须为不含空字节的非空字符串', 400)
  }
  if (!isValidNodeId(nodeId)) {
    throw new HelmxError('validation_error', `nodeId 格式非法：${String(nodeId)}`, 400, { nodeId })
  }
  const safeRawPath = redact(rawPath)

  const trimmedCwd = cwd !== undefined && cwd.trim() !== '' ? cwd : undefined
  let resolvedPath: string
  if (restrictToCwd === true) {
    // Enforce Profile.restrictToCwd strictly BEFORE any isNodeOnline / executionEnv / readFileBounded IO.
    if (trimmedCwd === undefined || !isAbsoluteTargetPath(trimmedCwd)) {
      throw new HelmxError(
        'path_outside_workspace',
        `path_outside_workspace: 当前 Profile 启用了 restrictToCwd，但缺少合法工作目录 cwd，拒绝读取 scriptPath（${safeRawPath}）`,
        403,
        { nodeId, path: safeRawPath },
      )
    }
    const safeCwd = redact(trimmedCwd)
    if (isHomeRelativePath(rawPath) || WINDOWS_DRIVE_RELATIVE.test(rawPath)) {
      throw new HelmxError(
        'path_outside_workspace',
        `path_outside_workspace: ${safeRawPath} 超出工作目录边界（${safeCwd}）；当前 Profile 启用了 restrictToCwd`,
        403,
        { nodeId, path: safeRawPath, cwd: safeCwd },
      )
    }
    const cwdShape = targetPathShape(trimmedCwd)
    if (cwdShape === undefined) {
      throw new HelmxError(
        'path_outside_workspace',
        `path_outside_workspace: 工作目录（${safeCwd}）路径形态无法识别；当前 Profile 启用了 restrictToCwd`,
        403,
        { nodeId, path: safeRawPath, cwd: safeCwd },
      )
    }
    if (isAbsoluteTargetPath(rawPath) && targetPathShape(rawPath) !== cwdShape) {
      throw new HelmxError(
        'path_outside_workspace',
        `path_outside_workspace: ${safeRawPath} 路径形态与工作目录（${safeCwd}）不一致；当前 Profile 启用了 restrictToCwd`,
        403,
        { nodeId, path: safeRawPath, cwd: safeCwd },
      )
    }
    const nodePath = cwdShape === 'win32' ? win32 : posix
    const normalizedCwd = nodePath.resolve(trimmedCwd)
    const lexicallyResolved = nodePath.resolve(normalizedCwd, rawPath)
    if (!isStrictlyInsideWorkspace(lexicallyResolved, normalizedCwd, cwdShape)) {
      const safeLexical = redact(lexicallyResolved)
      const safeNormCwd = redact(normalizedCwd)
      throw new HelmxError(
        'path_outside_workspace',
        `path_outside_workspace: ${safeRawPath} 解析为 ${safeLexical}，超出工作目录（${safeNormCwd}）；当前 Profile 启用了 restrictToCwd`,
        403,
        { nodeId, path: safeRawPath, resolvedPath: safeLexical, cwd: safeNormCwd },
      )
    }
    resolvedPath = lexicallyResolved
  } else if (isAbsoluteTargetPath(rawPath)) {
    resolvedPath = pathRulesForShape(targetPathShape(rawPath)).normalize(rawPath)
  } else if (isHomeRelativePath(rawPath)) {
    resolvedPath = rawPath
  } else if (trimmedCwd !== undefined) {
    resolvedPath = pathRulesForShape(targetPathShape(trimmedCwd)).join(trimmedCwd, rawPath)
  } else if (nodeId !== 'local') {
    throw new HelmxError(
      'validation_error',
      `远端节点 '${nodeId}' 上的相对 scriptPath（${safeRawPath}）需要提供 cwd 或改用绝对路径`,
      400,
      { nodeId, scriptPath: safeRawPath },
    )
  } else {
    resolvedPath = library.resolveExplicitPath(rawPath)
  }

  const safeResolvedPath = redact(resolvedPath)

  if (nodeId !== 'local') {
    if (host.isNodeOnline !== undefined && !host.isNodeOnline(nodeId)) {
      throw new HelmxError(
        'node_offline',
        `节点 '${nodeId}' 当前离线，无法读取工作流脚本 ${safeResolvedPath}（绝不回退本机磁盘）`,
        409,
        { nodeId, path: safeResolvedPath },
      )
    }
    if (host.executionEnv === undefined) {
      throw new HelmxError(
        'not_supported',
        `当前宿主未接线跨节点文件读取端口，无法读取节点 '${nodeId}' 上的脚本 ${safeResolvedPath}`,
        501,
        { nodeId, path: safeResolvedPath },
      )
    }
  }

  if (host.executionEnv === undefined) {
    // Only reachable on local unit-test WorkflowService mocks without a PluginHost executionEnv.
    const script = library.readScriptFile(resolvedPath)
    return { script, resolvedPath }
  }

  const envCwd = trimmedCwd ?? (nodeId === 'local' ? process.cwd() : '/')
  const env = host.executionEnv(nodeId, envCwd)
  let read: Awaited<ReturnType<typeof readFileBounded>>
  try {
    if (signal?.aborted) {
      throw new HelmxError('aborted', `读取工作流脚本已取消（node=${nodeId}）：${safeResolvedPath}`, 499, {
        nodeId,
        path: safeResolvedPath,
      })
    }
    const readContext = signal !== undefined ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT
    read = await readFileBounded(env, resolvedPath, {
      maxBytes: MAX_SCRIPT_READ_BYTES,
      rejectBinary: true,
      context: readContext,
      closeContext: BACKGROUND_CONTEXT,
    })
  } catch (error) {
    if (error instanceof HelmxError) throw error
    if (signal?.aborted) {
      throw new HelmxError('aborted', `读取工作流脚本已取消（node=${nodeId}）：${safeResolvedPath}`, 499, {
        nodeId,
        path: safeResolvedPath,
      })
    }
    if (nodeId !== 'local' && host.isNodeOnline !== undefined && !host.isNodeOnline(nodeId)) {
      throw new HelmxError(
        'node_offline',
        `节点 '${nodeId}' 读取期间离线，无法读取工作流脚本 ${safeResolvedPath}`,
        409,
        { nodeId, path: safeResolvedPath },
      )
    }
    const msg = redact(error instanceof Error ? error.message : String(error))
    throw new HelmxError(
      'io_error',
      `读取工作流脚本失败（node=${nodeId}）：${safeResolvedPath}（${msg}）`,
      nodeId === 'local' ? 500 : 502,
      { nodeId, path: safeResolvedPath },
    )
  }

  if (read.kind === 'absent') {
    throw new HelmxError(
      'not_found',
      `工作流脚本文件不存在（node=${nodeId}）：${safeResolvedPath}`,
      404,
      { nodeId, path: safeResolvedPath },
    )
  }
  if (read.kind === 'refused') {
    throw mapBoundedReadFailure(nodeId, safeResolvedPath, read.failure, redact)
  }
  if (read.text.length > MAX_SCRIPT_LENGTH) {
    throw new HelmxError(
      'validation_error',
      `工作流脚本 ${read.text.length} 字符，超过上限 ${MAX_SCRIPT_LENGTH}（node=${nodeId}）：${safeResolvedPath}`,
      400,
      { nodeId, path: safeResolvedPath },
    )
  }
  return { script: read.text, resolvedPath }
}

export async function readSkillScript(params: {
  rawSkill: unknown
  conversationId?: number
  nodeId?: string
  cwd?: string
  profileId?: string
  host: Pick<WorkflowServiceHost, 'readSkillFile'>
}): Promise<{ script: string; skillSource: WorkflowSkillRef }> {
  const skill = validateWorkflowSkillRef(params.rawSkill)
  if (params.host.readSkillFile === undefined) {
    throw new HelmxError(
      'not_supported',
      `当前宿主不支持从 Skill 读取工作流脚本（${skill.skillId}/${skill.path}）`,
      501,
      { skillId: skill.skillId, path: skill.path },
    )
  }
  const readOptions: HostSkillReadOptions =
    params.conversationId !== undefined
      ? { conversationId: params.conversationId }
      : {
          ...(params.nodeId !== undefined ? { nodeId: params.nodeId } : {}),
          ...(params.cwd !== undefined && params.cwd.trim() !== '' ? { cwd: params.cwd } : {}),
          ...(params.profileId !== undefined ? { profileId: params.profileId } : {}),
        }
  const script = await params.host.readSkillFile(skill.skillId, skill.path, readOptions)
  if (script.length > MAX_SCRIPT_LENGTH) {
    throw new HelmxError(
      'validation_error',
      `Skill 伴生工作流脚本 ${skill.skillId}/${skill.path} 为 ${script.length} 字符，超过上限 ${MAX_SCRIPT_LENGTH}`,
      400,
      { skillId: skill.skillId, path: skill.path },
    )
  }
  return { script, skillSource: skill }
}

export interface WorkflowScriptSourceInput {
  name?: string
  script?: string
  scriptPath?: string
  skill?: WorkflowSkillRef
}

export interface ResolvedWorkflowScriptSource {
  script: string
  savedName?: string
  scriptPath?: string
  skillSource?: WorkflowSkillRef
}

export async function resolveWorkflowScriptSource(params: {
  source: WorkflowScriptSourceInput
  allowSavedName: boolean
  conversationId?: number
  nodeId: string
  cwd?: string
  profileId?: string
  restrictToCwd?: boolean
  host: Pick<WorkflowServiceHost, 'executionEnv' | 'isNodeOnline' | 'readSkillFile'>
  library: Pick<WorkflowLibrary, 'resolveSavedName' | 'resolveExplicitPath' | 'readScriptFile'>
  redact: (text: string) => string
  signal?: AbortSignal
}): Promise<ResolvedWorkflowScriptSource> {
  const { source, allowSavedName } = params
  const provided = [
    allowSavedName ? source.name : undefined,
    source.script,
    source.scriptPath,
    source.skill,
  ].filter((v) => v !== undefined)

  if (provided.length === 0) {
    throw new HelmxError(
      'validation_error',
      allowSavedName
        ? '必须提供 name、script、scriptPath 或 skill 之一'
        : '必须提供 script、scriptPath 或 skill 之一',
      400,
    )
  }
  if (provided.length > 1) {
    throw new HelmxError(
      'validation_error',
      allowSavedName
        ? 'name、script、scriptPath 与 skill 四者互斥，请仅提供其一'
        : 'script、scriptPath 与 skill 三者互斥，请仅提供其一',
      400,
      { provided: provided.length },
    )
  }

  if (source.script !== undefined) {
    if (typeof source.script !== 'string') {
      throw new HelmxError('validation_error', 'script 必须为字符串', 400)
    }
    if (source.script.length > MAX_SCRIPT_LENGTH) {
      throw new HelmxError(
        'validation_error',
        `工作流脚本 ${source.script.length} 字符，超过上限 ${MAX_SCRIPT_LENGTH}`,
        400,
      )
    }
    return { script: source.script }
  }

  if (allowSavedName && source.name !== undefined) {
    if (typeof source.name !== 'string' || source.name.trim() === '') {
      throw new HelmxError('validation_error', 'name 必须为非空字符串', 400)
    }
    const path = params.library.resolveSavedName(source.name)
    const script = params.library.readScriptFile(path)
    return { script, savedName: source.name, scriptPath: path }
  }

  if (source.scriptPath !== undefined) {
    const loaded = await readNodeScriptFile({
      rawPath: source.scriptPath,
      nodeId: params.nodeId,
      ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
      ...(params.restrictToCwd === true ? { restrictToCwd: true } : {}),
      host: params.host,
      library: params.library,
      redact: params.redact,
      ...(params.signal !== undefined ? { signal: params.signal } : {}),
    })
    return { script: loaded.script, scriptPath: loaded.resolvedPath }
  }

  const loaded = await readSkillScript({
    rawSkill: source.skill,
    ...(params.conversationId !== undefined ? { conversationId: params.conversationId } : {}),
    nodeId: params.nodeId,
    ...(params.cwd !== undefined ? { cwd: params.cwd } : {}),
    ...(params.profileId !== undefined ? { profileId: params.profileId } : {}),
    host: params.host,
  })
  return { script: loaded.script, skillSource: loaded.skillSource }
}
