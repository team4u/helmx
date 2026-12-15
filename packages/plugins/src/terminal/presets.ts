/**
 * Built-in & custom terminal presets, command/args/env/keybinding security validation,
 * and full-chain `Profile.restrictToCwd` boundary enforcement.
 */
import {
  HelmxError,
  isAbsoluteTargetPath,
  normalizeTargetPath,
  targetPathShape,
  type TargetPlatform,
} from '@helmx/protocol'
import { hasControlChar } from '../shared-helpers.js'
import {
  DEFAULT_MOBILE_TOOLBAR_IDS,
  DEFAULT_TERMINAL_KEYBINDINGS,
  ENV_KEY_PATTERN,
  MAX_ARGS_COUNT,
  MAX_ARG_LENGTH,
  MAX_COMMAND_LENGTH,
  MAX_ENV_ENTRIES,
  MAX_ENV_VALUE_LENGTH,
  MAX_KEYBINDINGS,
  MAX_KEYBINDING_STEPS,
  MAX_MOBILE_TOOLBAR_IDS,
  MAX_PRESETS,
  MAX_STEP_DELAY_MS,
  MAX_STEP_TEXT_LENGTH,
  MAX_TITLE_LENGTH,
  MODEL_ID_PATTERN,
  RESERVED_ENV_KEYS,
  isAllowedNamedKey,
  type PresetSaveInput,
  type TerminalKeybinding,
  type TerminalKeybindingInput,
  type TerminalKeybindingStep,
  type TerminalKeybindingStepInput,
  type TerminalLaunchConfig,
  type TerminalLaunchDoc,
  type TerminalPreferencesDoc,
  type TerminalPreferencesSaveInput,
  type TerminalPreset,
  type TerminalPresetModelOption,
  type TerminalPresetsDoc,
  type TerminalPublicPreset,
  type TerminalSession,
  type TerminalStatusStrategy,
} from './contracts.js'

export type { PresetSaveInput, TerminalPreferencesSaveInput } from './contracts.js'

const PRESET_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
const PROCESS_SCOPE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/
const PROBE_BINARY_PATTERN = /^[A-Za-z0-9._-]{1,64}$/
const MODEL_FLAG_PATTERN = /^--?[A-Za-z0-9][A-Za-z0-9-]{0,31}$/
const KEYBINDING_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,63}$/
const KEYBINDING_ICON_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/
const MOBILE_TOOLBAR_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,79}$/
const MAX_PRESET_MODELS = 64
const STATUS_STRATEGIES: ReadonlySet<string> = new Set(['shell', 'agent-hook', 'agent-heuristic'])

export const BUILTIN_TERMINAL_PRESETS: readonly TerminalPreset[] = Object.freeze([
  Object.freeze({ id: 'shell', name: 'Shell', icon: 'terminal', statusStrategy: 'shell' as const, builtin: true }),
  Object.freeze({
    id: 'agy', name: 'Agy', icon: 'sparkles', command: 'agy', args: [], probeBinary: 'agy',
    statusStrategy: 'agent-heuristic' as const,
    blockedPatterns: ['Do you want to proceed?', '(y/n)', '[y/N]', '[Y/n]'],
    workingPatterns: ['esc to interrupt'], modelFlag: '--model',
    models: [
      { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
      { id: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
      { id: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
      { id: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
      { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
      { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
    ],
    builtin: true,
  }),
  Object.freeze({
    id: 'claude', name: 'Claude Code', icon: 'bot', command: 'claude', args: [], probeBinary: 'claude',
    statusStrategy: 'agent-hook' as const,
    blockedPatterns: ['Do you want to proceed?', 'Yes, allow', 'Allow once', '(y/n)'],
    workingPatterns: ['esc to interrupt'], modelFlag: '--model', defaultModel: 'claude-sonnet-4-6',
    models: [
      { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
      { id: 'claude-opus-4-6', label: 'Claude Opus 4.6' },
      { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5' },
      { id: 'sonnet', label: 'Sonnet (Alias)' },
      { id: 'opus', label: 'Opus (Alias)' },
      { id: 'haiku', label: 'Haiku (Alias)' },
    ],
    builtin: true,
  }),
  Object.freeze({
    id: 'codex', name: 'Codex', icon: 'code', command: 'codex', args: [], probeBinary: 'codex',
    statusStrategy: 'agent-heuristic' as const,
    blockedPatterns: ['Allow command?', '(y/n)', '[y/N]'],
    workingPatterns: ['esc to interrupt'], modelFlag: '--model', defaultModel: 'gpt-5.4',
    models: [
      { id: 'gpt-5.4', label: 'GPT-5.4' },
      { id: 'gpt-5.4-mini', label: 'GPT-5.4 Mini' },
      { id: 'o3', label: 'o3' },
      { id: 'o4-mini', label: 'o4-mini' },
    ],
    builtin: true,
  }),
])

const BUILTIN_PRESET_MAP = new Map<string, TerminalPreset>(BUILTIN_TERMINAL_PRESETS.map((p) => [p.id, p]))
const validationError = (message: string, details?: Record<string, unknown>) =>
  new HelmxError('validation_error', message, 400, details)

function assertValidDelayMs(delayMs: unknown, label: string): number {
  if (typeof delayMs !== 'number' || !Number.isInteger(delayMs) || delayMs < 0 || delayMs > MAX_STEP_DELAY_MS) {
    throw validationError(`${label} must be an integer between 0 and ${MAX_STEP_DELAY_MS}`)
  }
  return delayMs
}

function clonePreset(p: TerminalPreset): TerminalPreset {
  return {
    id: p.id, name: p.name,
    ...(p.icon !== undefined ? { icon: p.icon } : {}),
    ...(p.command !== undefined ? { command: p.command } : {}),
    ...(p.args !== undefined ? { args: [...p.args] } : {}),
    ...(p.env !== undefined ? { env: { ...p.env } } : {}),
    ...(p.probeBinary !== undefined ? { probeBinary: p.probeBinary } : {}),
    ...(p.statusStrategy !== undefined ? { statusStrategy: p.statusStrategy } : {}),
    ...(p.blockedPatterns !== undefined ? { blockedPatterns: [...p.blockedPatterns] } : {}),
    ...(p.workingPatterns !== undefined ? { workingPatterns: [...p.workingPatterns] } : {}),
    ...(p.modelFlag !== undefined ? { modelFlag: p.modelFlag } : {}),
    ...(p.defaultModel !== undefined ? { defaultModel: p.defaultModel } : {}),
    ...(p.models !== undefined ? { models: p.models.map((m) => ({ ...m })) } : {}),
    ...(p.builtin !== undefined ? { builtin: p.builtin } : {}),
  }
}

function cloneLaunchConfig(launch: TerminalLaunchConfig | undefined): TerminalLaunchConfig | undefined {
  if (launch === undefined) return undefined
  return {
    ...(launch.command !== undefined ? { command: launch.command } : {}),
    ...(launch.args !== undefined ? { args: [...launch.args] } : {}),
    ...(launch.env !== undefined ? { env: { ...launch.env } } : {}),
  }
}

export const builtinPresetLaunch = (presetId: string): TerminalLaunchConfig | undefined =>
  cloneLaunchConfig(BUILTIN_PRESET_MAP.get(presetId))

const hasLaunchConfig = (l: TerminalLaunchConfig | undefined): boolean =>
  l !== undefined && (l.command !== undefined || l.args !== undefined || l.env !== undefined)

export function toPublicPreset(preset: TerminalPreset): TerminalPublicPreset {
  const { command: _c, args: _a, env: _e, ...rest } = clonePreset(preset)
  void _c; void _a; void _e
  return rest
}

// ---------------------------------------------------------------------------
// Command, Args, Env, Title & Workspace Path Helpers
// ---------------------------------------------------------------------------

export function validateTerminalTitle(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_TITLE_LENGTH) {
    throw validationError(`Terminal title must be 1..${MAX_TITLE_LENGTH} characters`)
  }
  if (hasControlChar(trimmed)) throw validationError('Terminal title must not contain control characters')
  return trimmed
}

const WINDOWS_DRIVE_ONLY_RE = /^[a-zA-Z]:$/
const WINDOWS_DRIVE_ROOT_RE = /^[a-zA-Z]:\\$/
const WINDOWS_UNC_ABSOLUTE_RE = /^\\\\[^\\/?#]+\\[^\\/?#]+(?:\\|$)/
const WINDOWS_UNC_SHARE_ROOT_RE = /^\\\\[^\\/?#]+\\[^\\/?#]+\\$/
const WINDOWS_DRIVE_ABSOLUTE_RE = /^[a-zA-Z]:\\/
const WINDOWS_DRIVE_RELATIVE_RE = /^[a-zA-Z]:(?![\\/])/
const WINDOWS_NT_DEVICE_PREFIX_RE = /^\\\\[?.]/
const WINDOWS_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
const WINDOWS_RESERVED_DEVICE_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

const isPathSeparator = (ch: string): boolean => ch === '/' || ch === '\\'
const hasWindowsPathShape = (p: string): boolean => p.startsWith('\\\\') || /^[a-zA-Z]:[\\/]/.test(p)

export function isWindowsRootPath(p: string): boolean {
  return p === '\\' || p === '\\\\' || WINDOWS_DRIVE_ROOT_RE.test(p) || WINDOWS_UNC_SHARE_ROOT_RE.test(p)
}

export function normalizeWorkspaceCwd(rawCwd: string): string {
  const trimmed = rawCwd.trim()
  const isWin = hasWindowsPathShape(trimmed)
  const isSep = isWin ? isPathSeparator : (ch: string): boolean => ch === '/'
  if (trimmed.length <= 1 || (isWin && isWindowsRootPath(trimmed)) || trimmed === '/') return trimmed
  let end = trimmed.length
  while (end > 1 && isSep(trimmed[end - 1]!)) end -= 1
  const stripped = trimmed.slice(0, end)
  if (end === trimmed.length) return stripped
  if (WINDOWS_DRIVE_ONLY_RE.test(stripped)) return `${stripped}\\`
  if (WINDOWS_UNC_ABSOLUTE_RE.test(stripped) && stripped.slice(2).split('\\').length === 2) return `${stripped}\\`
  return stripped
}

export function extractTerminalFolderName(cwd: string): string {
  const normalized = normalizeWorkspaceCwd(cwd)
  const parts = normalized.split(hasWindowsPathShape(normalized) ? /[\\/]/ : '/').filter(Boolean)
  let leaf = parts.pop() ?? normalized
  if (WINDOWS_DRIVE_ONLY_RE.test(leaf) && normalized.endsWith('\\')) leaf = `${leaf}\\`
  const sanitized = Array.from(leaf).filter((ch) => !hasControlChar(ch)).join('').trim()
  return sanitized.length > 0 ? sanitized : '/'
}

function truncateWithEllipsis(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  const chars = Array.from(text)
  if (chars.length <= maxChars) return text
  return maxChars === 1 ? '…' : `${chars.slice(0, maxChars - 1).join('')}…`
}

export function formatAutoTerminalTitle(presetName: string, folder: string, sequenceNumber?: number): string {
  const cleanPreset = presetName.trim() || 'Terminal'
  const cleanFolder = folder.trim() || '/'
  const seqPart = sequenceNumber !== undefined && sequenceNumber >= 2 ? ` #${sequenceNumber}` : ''
  const full = `${cleanPreset}${seqPart} (${cleanFolder})`
  if (full.length <= MAX_TITLE_LENGTH) return full
  const frameLen = seqPart.length + 3
  const maxPresetBudget = Math.max(1, MAX_TITLE_LENGTH - frameLen - Math.min(cleanFolder.length, 8))
  const boundedPreset = truncateWithEllipsis(cleanPreset, maxPresetBudget)
  const boundedFolder = truncateWithEllipsis(cleanFolder, Math.max(1, MAX_TITLE_LENGTH - frameLen - boundedPreset.length))
  return `${boundedPreset}${seqPart} (${boundedFolder})`
}

export function allocateUniqueAutoTerminalTitle(params: {
  presetName: string
  cwd: string
  existingTitles: ReadonlySet<string>
}): string {
  const folder = extractTerminalFolderName(params.cwd)
  const base = formatAutoTerminalTitle(params.presetName, folder)
  if (!params.existingTitles.has(base)) return base
  const maxAttempts = params.existingTitles.size + 2
  for (let n = 2; n <= maxAttempts; n += 1) {
    const candidate = formatAutoTerminalTitle(params.presetName, folder, n)
    if (!params.existingTitles.has(candidate)) return candidate
  }
  return formatAutoTerminalTitle(params.presetName, folder, maxAttempts + 1)
}

export function validateCommandAndArgs(
  command: string | undefined,
  args: readonly string[] | undefined,
): { command?: string; args?: string[] } {
  if (command !== undefined) {
    if (typeof command !== 'string') throw validationError('command must be a string')
    const trimmed = command.trim()
    if (trimmed.length === 0 || trimmed.length > MAX_COMMAND_LENGTH) {
      throw validationError(`command must be 1..${MAX_COMMAND_LENGTH} characters`)
    }
    if (trimmed.includes('\0') || trimmed.includes('\n') || trimmed.includes('\r')) {
      throw validationError('command must not contain NUL, CR, or LF bytes')
    }
    command = trimmed
  }
  let validatedArgs: string[] | undefined
  if (args !== undefined) {
    if (!Array.isArray(args)) throw validationError('args must be an array of strings')
    if (args.length > MAX_ARGS_COUNT) throw validationError(`args exceeds maximum count of ${MAX_ARGS_COUNT}`)
    validatedArgs = args.map((arg, i) => {
      if (typeof arg !== 'string') throw validationError(`args[${i}] must be a string`)
      if (arg.includes('\0')) throw validationError(`args[${i}] must not contain NUL bytes`)
      if (arg.length > MAX_ARG_LENGTH) throw validationError(`args[${i}] exceeds maximum length of ${MAX_ARG_LENGTH}`)
      return arg
    })
  }
  return {
    ...(command !== undefined ? { command } : {}),
    ...(validatedArgs !== undefined ? { args: validatedArgs } : {}),
  }
}

export function validateEnvMap(env: Record<string, string> | undefined): Record<string, string> | undefined {
  if (env === undefined) return undefined
  if (typeof env !== 'object' || env === null || Array.isArray(env)) {
    throw validationError('env must be a plain string-to-string object')
  }
  const entries = Object.entries(env)
  if (entries.length > MAX_ENV_ENTRIES) throw validationError(`env exceeds maximum of ${MAX_ENV_ENTRIES} entries`)
  const sanitized: Record<string, string> = {}
  for (const [key, value] of entries) {
    if (!ENV_KEY_PATTERN.test(key)) {
      throw validationError(`Invalid environment variable name '${key}' (must match ${ENV_KEY_PATTERN.source})`, { key })
    }
    if (RESERVED_ENV_KEYS.has(key) || RESERVED_ENV_KEYS.has(key.toUpperCase())) {
      throw validationError(`Environment variable '${key}' is reserved and cannot be set or overridden`, { key })
    }
    if (typeof value !== 'string') throw validationError(`Environment variable '${key}' value must be a string`, { key })
    if (value.includes('\0')) throw validationError(`Environment variable '${key}' value must not contain NUL bytes`, { key })
    if (value.length > MAX_ENV_VALUE_LENGTH) {
      throw validationError(`Environment variable '${key}' value exceeds maximum length of ${MAX_ENV_VALUE_LENGTH}`, { key })
    }
    sanitized[key] = value
  }
  return sanitized
}

export function validateTerminalModel(raw: string): string {
  if (typeof raw !== 'string') throw validationError('model must be a string')
  const trimmed = raw.trim()
  if (!MODEL_ID_PATTERN.test(trimmed)) {
    throw validationError(`Invalid CLI model '${raw}' (must match ${MODEL_ID_PATTERN.source})`, { model: raw })
  }
  return trimmed
}

export function injectModelFlagArgs(args: readonly string[] | undefined, modelFlag: string, model: string): string[] {
  const result: string[] = []
  const source = args ?? []
  let passthroughIdx = -1
  for (let i = 0; i < source.length; i += 1) {
    const arg = source[i]!
    if (arg === '--') { passthroughIdx = i; break }
    if (arg === modelFlag) { if (i + 1 < source.length && source[i + 1] !== '--') i += 1; continue }
    if (arg.startsWith(`${modelFlag}=`)) continue
    result.push(arg)
  }
  result.push(modelFlag, model)
  if (passthroughIdx !== -1) result.push(...source.slice(passthroughIdx))
  return result
}

function validatePatternList(
  raw: readonly string[] | undefined,
  field: string,
  minTrimLen: number,
  maxLen: number,
  itemError: string,
): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length > 32) throw validationError(`${field} must be an array of at most 32 strings`)
  return raw.map((pat) => {
    if (typeof pat !== 'string' || pat.trim().length < minTrimLen || pat.length > maxLen || hasControlChar(pat)) {
      throw validationError(itemError)
    }
    return pat
  })
}

export function validatePresetSaveInput(input: PresetSaveInput): TerminalPreset {
  if (typeof input.id !== 'string' || !PRESET_ID_PATTERN.test(input.id.trim())) {
    throw validationError(`Invalid preset id '${String(input.id)}' (must match ${PRESET_ID_PATTERN.source})`)
  }
  const id = input.id.trim()
  const name = validateTerminalTitle(input.name)
  let icon: string | undefined
  if (input.icon !== undefined) {
    const t = input.icon.trim()
    if (t.length > 64 || hasControlChar(t)) throw validationError('Invalid preset icon name')
    if (t.length > 0) icon = t
  }
  const { command, args } = validateCommandAndArgs(input.command, input.args)
  const env = validateEnvMap(input.env)
  let probeBinary: string | undefined
  if (input.probeBinary !== undefined && input.probeBinary.trim().length > 0) {
    const pb = input.probeBinary.trim()
    if (!PROBE_BINARY_PATTERN.test(pb)) throw validationError(`Invalid probeBinary '${pb}'`)
    probeBinary = pb
  }
  let statusStrategy: TerminalStatusStrategy | undefined
  if (input.statusStrategy !== undefined) {
    if (!STATUS_STRATEGIES.has(input.statusStrategy)) throw validationError(`Invalid statusStrategy '${String(input.statusStrategy)}'`)
    statusStrategy = input.statusStrategy
  }
  const blockedPatterns = validatePatternList(input.blockedPatterns, 'blockedPatterns', 1, 160, 'Each blockedPattern must be a non-empty printable string (<= 160 chars)')
  const workingPatterns = validatePatternList(input.workingPatterns, 'workingPatterns', 3, 120, 'Each workingPattern must be a printable string (3..120 chars)')
  let modelFlag: string | undefined
  if (input.modelFlag !== undefined && input.modelFlag.trim().length > 0) {
    const flag = input.modelFlag.trim()
    if (!MODEL_FLAG_PATTERN.test(flag)) throw validationError(`Invalid modelFlag '${flag}' (must match ${MODEL_FLAG_PATTERN.source})`)
    modelFlag = flag
  }
  const defaultModel = input.defaultModel !== undefined && input.defaultModel.trim().length > 0 ? validateTerminalModel(input.defaultModel) : undefined
  let models: TerminalPresetModelOption[] | undefined
  if (input.models !== undefined) {
    if (!Array.isArray(input.models) || input.models.length > MAX_PRESET_MODELS) {
      throw validationError(`models must be an array of at most ${MAX_PRESET_MODELS} entries`)
    }
    const seen = new Set<string>()
    models = []
    for (const opt of input.models) {
      if (opt === null || typeof opt !== 'object') throw validationError('Each model option must be an object')
      const optId = validateTerminalModel(opt.id)
      const optLabel = validateTerminalTitle(opt.label)
      if (!seen.has(optId)) { seen.add(optId); models.push({ id: optId, label: optLabel }) }
    }
  }
  return {
    id, name,
    ...(icon !== undefined ? { icon } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(args !== undefined ? { args } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(probeBinary !== undefined ? { probeBinary } : {}),
    ...(statusStrategy !== undefined ? { statusStrategy } : {}),
    ...(blockedPatterns !== undefined ? { blockedPatterns } : {}),
    ...(workingPatterns !== undefined ? { workingPatterns } : {}),
    ...(modelFlag !== undefined ? { modelFlag } : {}),
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    ...(models !== undefined ? { models } : {}),
    builtin: BUILTIN_PRESET_MAP.has(id),
  }
}

export function mergePresets(doc: TerminalPresetsDoc, launch?: Readonly<Record<string, TerminalLaunchConfig>>): TerminalPreset[] {
  const hidden = new Set(doc.hiddenBuiltinIds ?? [])
  const customById = new Map<string, TerminalPublicPreset>((doc.items ?? []).map((item) => [item.id, item]))
  const joinLaunch = (presetId: string, preset: TerminalPreset): TerminalPreset => {
    const cfg = launch?.[presetId]
    if (cfg === undefined) return preset
    return clonePreset({
      ...preset,
      ...(cfg.command !== undefined ? { command: cfg.command } : {}),
      ...(cfg.args !== undefined ? { args: cfg.args } : {}),
      ...(cfg.env !== undefined ? { env: cfg.env } : {}),
    })
  }
  const result: TerminalPreset[] = []
  for (const builtin of BUILTIN_TERMINAL_PRESETS) {
    if (hidden.has(builtin.id)) continue
    const override = customById.get(builtin.id)
    if (override !== undefined) {
      result.push(joinLaunch(builtin.id, clonePreset({ ...override, builtin: true })))
      customById.delete(builtin.id)
    } else {
      result.push(joinLaunch(builtin.id, clonePreset(builtin)))
    }
  }
  for (const custom of customById.values()) result.push(joinLaunch(custom.id, clonePreset({ ...custom, builtin: false })))
  return result
}

export function savePresetInDoc(
  doc: TerminalPresetsDoc,
  input: PresetSaveInput,
  launch: Readonly<Record<string, TerminalLaunchConfig>> = {},
): { nextDoc: TerminalPresetsDoc; nextLaunch: Record<string, TerminalLaunchConfig>; saved: TerminalPublicPreset } {
  const validated = validatePresetSaveInput(input)
  const items = [...(doc.items ?? [])]
  const existingIdx = items.findIndex((p) => p.id === validated.id)
  const exists = existingIdx !== -1 || BUILTIN_PRESET_MAP.has(validated.id)
  if (existingIdx === -1 && items.length >= MAX_PRESETS) throw validationError(`Maximum of ${MAX_PRESETS} custom presets reached`)
  const prev = launch[validated.id] ?? builtinPresetLaunch(validated.id)
  const pick = <K extends keyof TerminalLaunchConfig>(k: K) =>
    validated[k] ?? (exists ? prev?.[k] : undefined)
  const resolvedLaunch = cloneLaunchConfig({
    ...(pick('command') !== undefined ? { command: pick('command') } : {}),
    ...(pick('args') !== undefined ? { args: pick('args') } : {}),
    ...(pick('env') !== undefined ? { env: pick('env') } : {}),
  })
  const publicItem = toPublicPreset(validated)
  if (existingIdx === -1) items.push(publicItem)
  else items[existingIdx] = publicItem
  const hiddenBuiltinIds = (doc.hiddenBuiltinIds ?? []).filter((id) => id !== validated.id)
  const nextLaunch: Record<string, TerminalLaunchConfig> = { ...launch }
  if (hasLaunchConfig(resolvedLaunch)) nextLaunch[validated.id] = resolvedLaunch!
  else delete nextLaunch[validated.id]
  return {
    nextDoc: { items, ...(hiddenBuiltinIds.length > 0 ? { hiddenBuiltinIds } : {}) },
    nextLaunch,
    saved: toPublicPreset(validated),
  }
}

export function deletePresetFromDoc(
  doc: TerminalPresetsDoc,
  presetId: string,
  launch: Readonly<Record<string, TerminalLaunchConfig>> = {},
): { nextDoc: TerminalPresetsDoc; nextLaunch: Record<string, TerminalLaunchConfig>; deleted: boolean; resetToBuiltin: boolean } {
  const id = presetId.trim()
  const items = [...(doc.items ?? [])]
  const existingIdx = items.findIndex((p) => p.id === id)
  const isBuiltin = BUILTIN_PRESET_MAP.has(id)
  if (existingIdx !== -1) {
    items.splice(existingIdx, 1)
    const nextLaunch = { ...launch }
    delete nextLaunch[id]
    return {
      nextDoc: { items, ...(doc.hiddenBuiltinIds ? { hiddenBuiltinIds: [...doc.hiddenBuiltinIds] } : {}) },
      nextLaunch, deleted: true, resetToBuiltin: isBuiltin,
    }
  }
  if (isBuiltin) throw validationError(`Built-in preset '${id}' has no custom override to delete`, { id })
  throw new HelmxError('not_found', `Preset '${id}' not found`, 404, { id })
}

export function pruneSessionLaunch(launch: TerminalLaunchDoc, keep: ReadonlySet<string>): TerminalLaunchDoc {
  const sessions: Record<string, TerminalLaunchConfig> = {}
  for (const [id, cfg] of Object.entries(launch.sessions ?? {})) if (keep.has(id)) sessions[id] = cfg
  return { sessions, presets: { ...(launch.presets ?? {}) } }
}

// ---------------------------------------------------------------------------
// Server-synced preferences validation & sanitization
// ---------------------------------------------------------------------------

function normalizeProcessScopeInput(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return ''
  const slashIdx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return (slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed).toLowerCase()
}

function cloneKeybinding(kb: TerminalKeybinding): TerminalKeybinding {
  return {
    id: kb.id, label: kb.label,
    ...(kb.icon !== undefined ? { icon: kb.icon } : {}),
    steps: kb.steps.map((st) => ({ kind: st.kind, value: st.value, ...(st.delayMs !== undefined ? { delayMs: st.delayMs } : {}) })),
    ...(kb.showInDesktop !== undefined ? { showInDesktop: kb.showInDesktop } : {}),
    ...(kb.processes !== undefined && kb.processes.length > 0 ? { processes: [...kb.processes] } : {}),
    ...(kb.target !== undefined ? { target: kb.target } : {}),
    ...(kb.builtin !== undefined ? { builtin: kb.builtin } : {}),
  }
}

export function normalizePreferencesDoc(raw: TerminalPreferencesDoc | undefined): TerminalPreferencesDoc {
  return {
    keybindings: Array.isArray(raw?.keybindings) ? raw.keybindings.map(cloneKeybinding) : DEFAULT_TERMINAL_KEYBINDINGS.map(cloneKeybinding),
    mobileToolbarIds: Array.isArray(raw?.mobileToolbarIds) ? [...raw.mobileToolbarIds] : [...DEFAULT_MOBILE_TOOLBAR_IDS],
    updatedAt: typeof raw?.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
  }
}

function validateKeybindingStep(raw: TerminalKeybindingStepInput, index: number): TerminalKeybindingStep {
  if (raw === null || typeof raw !== 'object') throw validationError(`steps[${index}] must be an object`)
  const { kind, value, delayMs } = raw
  if (kind !== 'key' && kind !== 'text' && kind !== 'delay' && kind !== 'raw') {
    throw validationError(`steps[${index}].kind must be one of key, text, delay, raw`)
  }
  if (kind === 'delay') {
    if (value !== undefined && typeof value !== 'string') throw validationError(`steps[${index}].value must be a string when provided`)
    const ms = assertValidDelayMs(delayMs, `steps[${index}].delayMs`)
    return { kind: 'delay', value: String(ms), delayMs: ms }
  }
  if (typeof value !== 'string') throw validationError(`steps[${index}].value must be a string`)
  if (kind === 'key') {
    if (!isAllowedNamedKey(value)) throw validationError(`steps[${index}].value '${value}' is not in the allowed named-key allowlist`, { key: value })
    return { kind: 'key', value }
  }
  if (value.length === 0 || value.length > MAX_STEP_TEXT_LENGTH) throw validationError(`steps[${index}].value must be 1..${MAX_STEP_TEXT_LENGTH} characters`)
  if (value.includes('\0')) throw validationError(`steps[${index}].value must not contain NUL bytes`)
  return delayMs !== undefined ? { kind, value, delayMs: assertValidDelayMs(delayMs, `steps[${index}].delayMs`) } : { kind, value }
}

function validateUniqueIdList(raw: readonly string[], field: string, maxCount: number, pattern: RegExp): string[] {
  if (!Array.isArray(raw)) throw validationError(`${field} must be an array of strings`)
  if (raw.length > maxCount) throw validationError(`${field} exceeds maximum count of ${maxCount}`)
  const seen = new Set<string>()
  const result: string[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i]
    if (typeof entry !== 'string' || !pattern.test(entry.trim())) throw validationError(`Invalid ${field}[${i}] value '${String(entry)}'`)
    const id = entry.trim()
    if (!seen.has(id)) { seen.add(id); result.push(id) }
  }
  return result
}

export function validateKeybindingsList(raw: readonly TerminalKeybindingInput[]): TerminalKeybinding[] {
  if (!Array.isArray(raw)) throw validationError('keybindings must be an array')
  if (raw.length > MAX_KEYBINDINGS) throw validationError(`keybindings exceeds maximum count of ${MAX_KEYBINDINGS}`)
  const seenIds = new Set<string>()
  const result: TerminalKeybinding[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i]
    if (item === null || typeof item !== 'object') throw validationError(`keybindings[${i}] must be an object`)
    if (typeof item.id !== 'string' || !KEYBINDING_ID_PATTERN.test(item.id.trim())) throw validationError(`Invalid keybinding id '${String(item.id)}'`)
    const id = item.id.trim()
    if (seenIds.has(id)) throw validationError(`Duplicate keybinding id '${id}'`, { id })
    seenIds.add(id)
    if (typeof item.label !== 'string') throw validationError(`keybindings[${i}].label must be a string`)
    const label = item.label.trim()
    if (label.length === 0 || label.length > 64 || hasControlChar(label)) throw validationError(`keybindings[${i}].label must be 1..64 printable characters`)
    let icon: string | undefined
    if (item.icon !== undefined) {
      if (typeof item.icon !== 'string' || !KEYBINDING_ICON_PATTERN.test(item.icon.trim())) {
        throw validationError(`keybindings[${i}].icon must be a valid icon identifier`)
      }
      icon = item.icon.trim()
    }
    if (!Array.isArray(item.steps) || item.steps.length === 0 || item.steps.length > MAX_KEYBINDING_STEPS) {
      throw validationError(`keybindings[${i}].steps must contain 1..${MAX_KEYBINDING_STEPS} steps`)
    }
    const steps = item.steps.map((st: TerminalKeybindingStepInput, idx: number) => validateKeybindingStep(st, idx))
    let processes: string[] | undefined
    if (item.processes !== undefined) {
      if (!Array.isArray(item.processes) || item.processes.length > 16) {
        throw validationError(`keybindings[${i}].processes must be an array of at most 16 process names`)
      }
      const seenProc = new Set<string>()
      const validProc: string[] = []
      for (const rawProc of item.processes) {
        const norm = typeof rawProc === 'string' ? normalizeProcessScopeInput(rawProc) : ''
        if (!PROCESS_SCOPE_PATTERN.test(norm)) {
          throw validationError(`keybindings[${i}].processes contains invalid process name '${String(rawProc)}'`)
        }
        if (!seenProc.has(norm)) { seenProc.add(norm); validProc.push(norm) }
      }
      if (validProc.length > 0) processes = validProc
    }
    let target: 'terminal' | 'sendbox' | undefined
    if (item.target !== undefined) {
      if (item.target !== 'terminal' && item.target !== 'sendbox') throw validationError(`keybindings[${i}].target must be 'terminal' or 'sendbox'`)
      target = item.target
    }
    result.push({
      id, label, steps,
      ...(icon !== undefined ? { icon } : {}),
      ...(typeof item.showInDesktop === 'boolean' ? { showInDesktop: item.showInDesktop } : {}),
      ...(processes !== undefined ? { processes } : {}),
      ...(target !== undefined ? { target } : {}),
      ...(typeof item.builtin === 'boolean' ? { builtin: item.builtin } : {}),
    })
  }
  return result
}

export const validateMobileToolbarIds = (raw: readonly string[]): string[] =>
  validateUniqueIdList(raw, 'mobileToolbarIds', MAX_MOBILE_TOOLBAR_IDS, MOBILE_TOOLBAR_ID_PATTERN)

export function applyPreferencesSave(
  current: TerminalPreferencesDoc | undefined,
  input: TerminalPreferencesSaveInput,
  nowMs: number,
): TerminalPreferencesDoc {
  const hasFull = input.keybindings !== undefined
  const hasInc = input.upsertKeybindings !== undefined || input.removeKeybindingIds !== undefined
  if (hasFull && hasInc) {
    throw validationError('keybindings cannot be combined with upsertKeybindings or removeKeybindingIds; use either full replacement or incremental patch fields')
  }
  const base = normalizePreferencesDoc(current)
  let nextKeybindings = base.keybindings
  let prunedToolbarIds: Set<string> | undefined
  if (hasFull) {
    nextKeybindings = validateKeybindingsList(input.keybindings!)
  } else if (hasInc) {
    const removeIds = new Set(input.removeKeybindingIds !== undefined ? validateUniqueIdList(input.removeKeybindingIds, 'removeKeybindingIds', MAX_KEYBINDINGS, KEYBINDING_ID_PATTERN) : [])
    const upserts = input.upsertKeybindings !== undefined ? validateKeybindingsList(input.upsertKeybindings) : []
    const upsertMap = new Map(upserts.map((kb) => [kb.id, kb]))
    const merged: TerminalKeybinding[] = []
    const seen = new Set<string>()
    for (const existing of base.keybindings) {
      if (removeIds.has(existing.id) && !upsertMap.has(existing.id)) continue
      merged.push(upsertMap.get(existing.id) ?? existing)
      seen.add(existing.id)
    }
    for (const item of upserts) if (!seen.has(item.id)) { merged.push(item); seen.add(item.id) }
    if (merged.length > MAX_KEYBINDINGS) throw validationError(`keybindings exceeds maximum count of ${MAX_KEYBINDINGS}`)
    nextKeybindings = merged
    if (removeIds.size > 0 && input.mobileToolbarIds === undefined) {
      prunedToolbarIds = new Set<string>()
      for (const id of removeIds) if (!seen.has(id)) prunedToolbarIds.add(`kb:${id}`)
    }
  }
  const nextMobileToolbarIds = input.mobileToolbarIds !== undefined
    ? validateMobileToolbarIds(input.mobileToolbarIds)
    : prunedToolbarIds && prunedToolbarIds.size > 0
      ? base.mobileToolbarIds.filter((entry) => !prunedToolbarIds.has(entry))
      : base.mobileToolbarIds
  return { keybindings: nextKeybindings, mobileToolbarIds: nextMobileToolbarIds, updatedAt: nowMs }
}

// ---------------------------------------------------------------------------
// Profile.restrictToCwd full-chain boundary & Windows path safety
// ---------------------------------------------------------------------------

export interface TerminalScopeGuardContext {
  restricted: boolean
  conversationNodeId?: string
  conversationCwd?: string
  platform?: TargetPlatform
  canonicalizePath?: (nodeId: string, targetPath: string) => Promise<string>
}

export interface ScopeCreateResolution {
  normalizedTarget: string
  normalizedRoot: string
  canonicalTarget?: string
  canonicalRoot?: string
}

const scopeError = (message: string, details?: Record<string, unknown>) =>
  new HelmxError('path_outside_workspace', message, 403, details)

function assertValidWindowsPathSegments(path: string): void {
  if (WINDOWS_CONTROL_CHAR_RE.test(path)) throw validationError('Windows path must not contain control characters', { path })
  const driveStripped = path.replace(/^[a-zA-Z]:/, '')
  if (driveStripped.includes(':')) throw validationError('Windows path must not contain Alternate Data Streams (extra ":")', { path })
  for (const rawSeg of driveStripped.split(/[\\/]/)) {
    const stem = rawSeg.replace(/[. ]+$/, '').split('.')[0] ?? ''
    if (WINDOWS_RESERVED_DEVICE_NAME_RE.test(stem)) {
      throw validationError(`Windows path segment '${rawSeg}' is a reserved device name`, { path, segment: rawSeg })
    }
  }
}

export function assertValidWindowsPathInput(rawPath: string): string {
  if (WINDOWS_CONTROL_CHAR_RE.test(rawPath)) throw validationError('Windows path must not contain control characters', { path: rawPath })
  const trimmed = rawPath.trim()
  if (WINDOWS_NT_DEVICE_PREFIX_RE.test(trimmed)) {
    throw validationError(`Windows NT device / extended-length path prefix is not allowed: '${trimmed}'`, { path: rawPath })
  }
  if (WINDOWS_DRIVE_RELATIVE_RE.test(trimmed)) {
    throw validationError(`Windows drive-relative path '${trimmed}' is not allowed; use an absolute path such as '${trimmed.slice(0, 2)}\\${trimmed.slice(2)}'`, { path: rawPath })
  }
  assertValidWindowsPathSegments(trimmed)
  return trimmed
}

export function assertAbsoluteWindowsPathInput(rawPath: string): string {
  const trimmed = assertValidWindowsPathInput(rawPath)
  if (!/^[a-zA-Z]:[\\/]/.test(trimmed) && !/^\\\\[^\\/?#]+\\[^\\/?#]+(?:[\\/]|$)/.test(trimmed)) {
    throw validationError(`Windows working directory '${trimmed}' must be an absolute drive (C:\\...) or UNC (\\\\server\\share\\...) path`, { path: rawPath })
  }
  return trimmed
}

export function normalizeWindowsRealPath(rawPath: string): string {
  let path = rawPath
  if (path.startsWith('\\\\?\\UNC\\')) path = `\\\\${path.slice(8)}`
  else if (path.startsWith('\\\\?\\')) path = path.slice(4)
  else if (WINDOWS_NT_DEVICE_PREFIX_RE.test(path)) {
    throw validationError(`Windows NT device path '${rawPath}' is not a valid directory`, { path: rawPath })
  }
  if (!WINDOWS_DRIVE_ABSOLUTE_RE.test(path) && !WINDOWS_UNC_ABSOLUTE_RE.test(path)) {
    throw validationError(`Windows real path '${rawPath}' is not a complete drive-absolute (C:\\...) or UNC (\\\\server\\share\\...) path`, { path: rawPath })
  }
  if (path.split('\\').some((seg) => seg === '.' || seg === '..')) {
    throw validationError(`Windows real path '${rawPath}' must not contain '.' or '..' segments`, { path: rawPath })
  }
  assertValidWindowsPathSegments(path)
  return path
}

function stripNonRootTrailingSep(p: string, isWin: boolean): string {
  if (p.length <= 1 || (isWin ? isWindowsRootPath(p) : p === '/')) return p
  const isSep = isWin ? isPathSeparator : (ch: string): boolean => ch === '/'
  let end = p.length
  while (end > 1 && isSep(p[end - 1]!)) end -= 1
  return p.slice(0, end)
}

export function isEqualOrInsideDirectory(target: string, root: string, shape: 'posix' | 'win32'): boolean {
  const isWin = shape === 'win32'
  const sep = isWin ? '\\' : '/'
  const fold = (p: string) => (isWin ? p.toLowerCase() : p)
  const normTarget = fold(stripNonRootTrailingSep(isWin ? target.replace(/\//g, '\\') : target, isWin))
  const normRoot = fold(stripNonRootTrailingSep(isWin ? root.replace(/\//g, '\\') : root, isWin))
  if (normTarget === normRoot) return true
  if (normTarget.split(sep).includes('..')) return false
  if (isWin) {
    if (WINDOWS_UNC_SHARE_ROOT_RE.test(normRoot)) return normTarget === normRoot.slice(0, -1) || normTarget.startsWith(normRoot)
    if (isWindowsRootPath(normRoot)) return normTarget.startsWith(normRoot)
  } else if (normRoot === '/') {
    return normTarget.startsWith('/')
  }
  return normTarget.startsWith(normRoot + sep)
}

function checkWindowsScopePaths(a: string, b: string, rawTarget: string): void {
  try {
    assertValidWindowsPathInput(a)
    assertValidWindowsPathInput(b)
  } catch (err) {
    throw scopeError(`path_outside_workspace: ${err instanceof Error ? err.message : String(err)}`, { cwd: rawTarget })
  }
}

function assertLexicalDirectoryContainment(rawTarget: string, rawRoot: string, platform: TargetPlatform) {
  const trimmed = rawTarget.trim()
  if (trimmed.length === 0 || trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    throw scopeError(`path_outside_workspace: '${rawTarget}' cannot be verified inside conversation cwd (${rawRoot})`, { cwd: rawTarget })
  }
  if (platform === 'win32') checkWindowsScopePaths(rawTarget, rawRoot, rawTarget)
  if (!isAbsoluteTargetPath(rawTarget)) {
    throw scopeError(`path_outside_workspace: relative path '${rawTarget}' is not allowed under Profile.restrictToCwd`, { cwd: rawTarget })
  }
  const normRoot = normalizeTargetPath(rawRoot, platform)
  const normTarget = normalizeTargetPath(rawTarget, platform)
  if (!normRoot.ok || !normTarget.ok) {
    throw scopeError(`path_outside_workspace: failed to normalize path '${rawTarget}' against conversation cwd (${rawRoot})`, { cwd: rawTarget })
  }
  const shape = platform === 'win32' ? 'win32' : targetPathShape(normRoot.path) ?? 'posix'
  if (shape === 'win32') checkWindowsScopePaths(normTarget.path, normRoot.path, rawTarget)
  if (!isEqualOrInsideDirectory(normTarget.path, normRoot.path, shape)) {
    throw scopeError(
      `path_outside_workspace: '${rawTarget}' resolves to '${normTarget.path}', outside conversation cwd (${normRoot.path}); this conversation is restricted by Profile.restrictToCwd`,
      { cwd: rawTarget, resolved: normTarget.path, root: normRoot.path },
    )
  }
  return {
    normalizedTarget: stripNonRootTrailingSep(normTarget.path, shape === 'win32'),
    normalizedRoot: stripNonRootTrailingSep(normRoot.path, shape === 'win32'),
    shape,
  }
}

function requireRestrictedScopeBounds(scope: TerminalScopeGuardContext) {
  if (!scope.conversationNodeId || !scope.conversationCwd) {
    throw scopeError('path_outside_workspace: restricted profile requires conversation nodeId and cwd')
  }
  return { conversationNodeId: scope.conversationNodeId, conversationCwd: scope.conversationCwd }
}

export async function assertCreateAllowedByScope(params: {
  scope?: TerminalScopeGuardContext
  nodeId: string
  cwd: string
  commandOverride?: string
  presets: ReadonlyArray<TerminalPreset>
}): Promise<ScopeCreateResolution | undefined> {
  const { scope } = params
  if (scope === undefined || !scope.restricted) return undefined
  const { conversationNodeId, conversationCwd } = requireRestrictedScopeBounds(scope)
  if (params.nodeId !== conversationNodeId) {
    throw scopeError(`path_outside_workspace: target node '${params.nodeId}' differs from conversation node '${conversationNodeId}' (Profile.restrictToCwd)`, { nodeId: params.nodeId, conversationNodeId })
  }
  const { normalizedTarget, normalizedRoot, shape } = assertLexicalDirectoryContainment(params.cwd, conversationCwd, scope.platform ?? 'posix')
  if (params.commandOverride !== undefined && params.commandOverride.trim().length > 0) {
    const allowed = new Set(params.presets.map((p) => p.command).filter((c): c is string => typeof c === 'string' && c.length > 0))
    if (!allowed.has(params.commandOverride.trim())) {
      throw scopeError(`path_outside_workspace: arbitrary command override '${params.commandOverride}' is forbidden under Profile.restrictToCwd; use an allowlisted preset instead`, { command: params.commandOverride })
    }
  }
  if (scope.canonicalizePath !== undefined) {
    let canonRoot: string
    let canonTarget: string
    try {
      canonRoot = await scope.canonicalizePath(params.nodeId, normalizedRoot)
      canonTarget = await scope.canonicalizePath(params.nodeId, normalizedTarget)
      if (shape === 'win32') {
        canonRoot = normalizeWindowsRealPath(canonRoot)
        canonTarget = normalizeWindowsRealPath(canonTarget)
      }
    } catch (err) {
      throw scopeError(`path_outside_workspace: failed to verify canonical containment for '${params.cwd}': ${err instanceof Error ? err.message : String(err)}`, { cwd: params.cwd })
    }
    if (!isEqualOrInsideDirectory(canonTarget, canonRoot, shape)) {
      throw scopeError(`path_outside_workspace: '${params.cwd}' canonically resolves to '${canonTarget}', outside conversation cwd (${canonRoot})`, { cwd: params.cwd, canonicalTarget: canonTarget, canonicalRoot: canonRoot })
    }
    return { normalizedTarget, normalizedRoot, canonicalTarget: canonTarget, canonicalRoot: canonRoot }
  }
  return { normalizedTarget, normalizedRoot }
}

export function assertTerminalAccessAllowedByScope(
  scope: TerminalScopeGuardContext | undefined,
  terminal: Pick<TerminalSession, 'id' | 'nodeId' | 'cwd'>,
): void {
  if (scope === undefined || !scope.restricted) return
  const { conversationNodeId, conversationCwd } = requireRestrictedScopeBounds(scope)
  if (terminal.nodeId !== conversationNodeId) {
    throw scopeError(`path_outside_workspace: terminal '${terminal.id}' belongs to node '${terminal.nodeId}', outside conversation node '${conversationNodeId}'`, { id: terminal.id, nodeId: terminal.nodeId })
  }
  assertLexicalDirectoryContainment(terminal.cwd, conversationCwd, scope.platform ?? 'posix')
}

export function filterTerminalsByScope<T extends Pick<TerminalSession, 'id' | 'nodeId' | 'cwd'>>(
  scope: TerminalScopeGuardContext | undefined,
  items: ReadonlyArray<T>,
): T[] {
  if (scope === undefined || !scope.restricted) return [...items]
  return items.filter((item) => {
    try { assertTerminalAccessAllowedByScope(scope, item); return true } catch { return false }
  })
}
