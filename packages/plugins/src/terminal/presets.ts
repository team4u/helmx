/**
 * Built-in & custom terminal presets, command/args/env security validation,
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
    id: 'agy',
    name: 'Agy',
    icon: 'sparkles',
    command: 'agy',
    args: [],
    probeBinary: 'agy',
    statusStrategy: 'agent-heuristic' as const,
    blockedPatterns: ['Do you want to proceed?', '(y/n)', '[y/N]', '[Y/n]'],
    workingPatterns: ['esc to interrupt'],
    modelFlag: '--model',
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
    id: 'claude',
    name: 'Claude Code',
    icon: 'bot',
    command: 'claude',
    args: [],
    probeBinary: 'claude',
    statusStrategy: 'agent-hook' as const,
    blockedPatterns: ['Do you want to proceed?', 'Yes, allow', 'Allow once', '(y/n)'],
    workingPatterns: ['esc to interrupt'],
    modelFlag: '--model',
    defaultModel: 'claude-sonnet-4-6',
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
    id: 'codex',
    name: 'Codex',
    icon: 'code',
    command: 'codex',
    args: [],
    probeBinary: 'codex',
    statusStrategy: 'agent-heuristic' as const,
    blockedPatterns: ['Allow command?', '(y/n)', '[y/N]'],
    workingPatterns: ['esc to interrupt'],
    modelFlag: '--model',
    defaultModel: 'gpt-5.4',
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

function validationError(message: string, details?: Record<string, unknown>): HelmxError {
  return new HelmxError('validation_error', message, 400, details)
}

function assertValidDelayMs(delayMs: unknown, label: string): number {
  if (
    typeof delayMs !== 'number' ||
    !Number.isFinite(delayMs) ||
    !Number.isInteger(delayMs) ||
    delayMs < 0 ||
    delayMs > MAX_STEP_DELAY_MS
  ) {
    throw validationError(`${label} must be an integer between 0 and ${MAX_STEP_DELAY_MS}`)
  }
  return delayMs
}

function clonePreset(preset: TerminalPreset): TerminalPreset {
  return {
    id: preset.id,
    name: preset.name,
    ...(preset.icon !== undefined ? { icon: preset.icon } : {}),
    ...(preset.command !== undefined ? { command: preset.command } : {}),
    ...(preset.args !== undefined ? { args: [...preset.args] } : {}),
    ...(preset.env !== undefined ? { env: { ...preset.env } } : {}),
    ...(preset.probeBinary !== undefined ? { probeBinary: preset.probeBinary } : {}),
    ...(preset.statusStrategy !== undefined ? { statusStrategy: preset.statusStrategy } : {}),
    ...(preset.blockedPatterns !== undefined ? { blockedPatterns: [...preset.blockedPatterns] } : {}),
    ...(preset.workingPatterns !== undefined ? { workingPatterns: [...preset.workingPatterns] } : {}),
    ...(preset.modelFlag !== undefined ? { modelFlag: preset.modelFlag } : {}),
    ...(preset.defaultModel !== undefined ? { defaultModel: preset.defaultModel } : {}),
    ...(preset.models !== undefined ? { models: preset.models.map((m) => ({ ...m })) } : {}),
    ...(preset.builtin !== undefined ? { builtin: preset.builtin } : {}),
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

export function builtinPresetLaunch(presetId: string): TerminalLaunchConfig | undefined {
  return cloneLaunchConfig(BUILTIN_PRESET_MAP.get(presetId))
}

function hasLaunchConfig(launch: TerminalLaunchConfig | undefined): boolean {
  return launch !== undefined && (launch.command !== undefined || launch.args !== undefined || launch.env !== undefined)
}

export function toPublicPreset(preset: TerminalPreset): TerminalPublicPreset {
  const { command: _command, args: _args, env: _env, ...rest } = clonePreset(preset)
  void _command
  void _args
  void _env
  return rest
}

// ---------------------------------------------------------------------------
// Command, Args, Env, and Title security validators
// ---------------------------------------------------------------------------

export function validateTerminalTitle(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_TITLE_LENGTH) {
    throw validationError(`Terminal title must be 1..${MAX_TITLE_LENGTH} characters`)
  }
  if (hasControlChar(trimmed)) {
    throw validationError('Terminal title must not contain control characters')
  }
  return trimmed
}

/** Lexical shape of a workspace path: Windows (drive-absolute or leading `\\\\`) vs POSIX. */
function hasWindowsPathShape(p: string): boolean {
  return p.startsWith('\\\\') || /^[a-zA-Z]:[\\/]/.test(p)
}

/** Normalize a POSIX or Windows workspace path by trimming whitespace and stripping redundant trailing separators (roots keep theirs). */
export function normalizeWorkspaceCwd(rawCwd: string): string {
  const trimmed = rawCwd.trim()
  // Only Windows paths treat `\` as a separator; in POSIX names a backslash is an ordinary character.
  const isSep = hasWindowsPathShape(trimmed) ? isPathSeparator : (ch: string): boolean => ch === '/'
  // `C:\` and `\\server\share\` are complete roots: stripping their separator would turn them into
  // drive-relative / server-only fragments that no longer denote a directory.
  if (trimmed.length <= 1 || (hasWindowsPathShape(trimmed) && isWindowsRootPath(trimmed)) || trimmed === '/') return trimmed
  let end = trimmed.length
  while (end > 1 && isSep(trimmed[end - 1]!)) end -= 1
  const stripped = trimmed.slice(0, end)
  if (end === trimmed.length) return stripped
  // Redundant trailing separators were removed: `C:\\\\` is still the drive root and
  // `\\\\srv\\share\\\\` still the share root (a bare `C:` without any separator stays drive-relative).
  if (WINDOWS_DRIVE_ONLY_RE.test(stripped)) return `${stripped}\\`
  // A UNC path whose body is exactly `server\share` (one separator after the leading `\\`) is the share root.
  if (WINDOWS_UNC_ABSOLUTE_RE.test(stripped) && stripped.slice(2).split('\\').length === 2) return `${stripped}\\`
  return stripped
}

/** Extract a displayable folder basename from a POSIX or Windows working directory path. */
export function extractTerminalFolderName(cwd: string): string {
  const normalized = normalizeWorkspaceCwd(cwd)
  const parts = normalized.split(hasWindowsPathShape(normalized) ? /[\\/]/ : '/').filter(Boolean)
  let leaf = parts.pop() ?? normalized
  // `C:\` splits to `['C:']`; restore the separator so the title shows a real root, not a drive-relative fragment.
  if (WINDOWS_DRIVE_ONLY_RE.test(leaf) && normalized.endsWith('\\')) leaf = `${leaf}\\`
  // Strip any stray control characters so auto-generated titles always pass validation.
  const sanitized = Array.from(leaf)
    .filter((ch) => !hasControlChar(ch))
    .join('')
    .trim()
  return sanitized.length > 0 ? sanitized : '/'
}

function truncateWithEllipsis(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  const chars = Array.from(text)
  if (chars.length <= maxChars) return text
  if (maxChars === 1) return '…'
  return `${chars.slice(0, maxChars - 1).join('')}…`
}

/**
 * Format an auto-generated terminal title:
 * - Sequence 1 (default): `<presetName> (<folder>)`
 * - Sequence >= 2: `<presetName> #<n> (<folder>)` (prefix numbering survives narrow tab ellipsis)
 * Always bounded to `MAX_TITLE_LENGTH` so long POSIX directory names never fail creation.
 */
export function formatAutoTerminalTitle(
  presetName: string,
  folder: string,
  sequenceNumber?: number,
): string {
  const cleanPreset = presetName.trim() || 'Terminal'
  const cleanFolder = folder.trim() || '/'
  const seqPart = sequenceNumber !== undefined && sequenceNumber >= 2 ? ` #${sequenceNumber}` : ''
  const full = `${cleanPreset}${seqPart} (${cleanFolder})`
  if (full.length <= MAX_TITLE_LENGTH) return full

  // Fixed framing around preset and folder: `${seqPart} (` + `)` = seqPart.length + 3
  const frameLen = seqPart.length + 3
  const minFolderBudget = Math.min(cleanFolder.length, 8)
  const maxPresetBudget = Math.max(1, MAX_TITLE_LENGTH - frameLen - minFolderBudget)
  const boundedPreset = truncateWithEllipsis(cleanPreset, maxPresetBudget)
  const folderBudget = Math.max(1, MAX_TITLE_LENGTH - frameLen - boundedPreset.length)
  const boundedFolder = truncateWithEllipsis(cleanFolder, folderBudget)
  return `${boundedPreset}${seqPart} (${boundedFolder})`
}

/**
 * Allocate the first non-colliding auto-generated title against currently open terminal titles.
 * Uses pure set membership (`base`, then `#2`, `#3`, ...) with zero RegExp parsing.
 */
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
  if (entries.length > MAX_ENV_ENTRIES) {
    throw validationError(`env exceeds maximum of ${MAX_ENV_ENTRIES} entries`)
  }

  const sanitized: Record<string, string> = {}
  for (const [key, value] of entries) {
    if (!ENV_KEY_PATTERN.test(key)) {
      throw validationError(`Invalid environment variable name '${key}' (must match ${ENV_KEY_PATTERN.source})`, { key })
    }
    if (RESERVED_ENV_KEYS.has(key) || RESERVED_ENV_KEYS.has(key.toUpperCase())) {
      throw validationError(`Environment variable '${key}' is reserved and cannot be set or overridden`, { key })
    }
    if (typeof value !== 'string') {
      throw validationError(`Environment variable '${key}' value must be a string`, { key })
    }
    if (value.includes('\0')) {
      throw validationError(`Environment variable '${key}' value must not contain NUL bytes`, { key })
    }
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

export function injectModelFlagArgs(
  args: readonly string[] | undefined,
  modelFlag: string,
  model: string,
): string[] {
  const result: string[] = []
  const source = args ?? []
  let passthroughIdx = -1
  for (let i = 0; i < source.length; i += 1) {
    const arg = source[i]!
    if (arg === '--') { passthroughIdx = i; break }
    if (arg === modelFlag) {
      if (i + 1 < source.length && source[i + 1] !== '--') i += 1
      continue
    }
    if (arg.startsWith(`${modelFlag}=`)) continue
    result.push(arg)
  }
  result.push(modelFlag, model)
  if (passthroughIdx !== -1) result.push(...source.slice(passthroughIdx))
  return result
}

export type { PresetSaveInput } from './contracts.js'

function validatePatternList(
  raw: readonly string[] | undefined,
  field: string,
  minTrimLen: number,
  maxLen: number,
  itemError: string,
): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length > 32) {
    throw validationError(`${field} must be an array of at most 32 strings`)
  }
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
    const trimmedIcon = input.icon.trim()
    if (trimmedIcon.length > 64 || hasControlChar(trimmedIcon)) throw validationError('Invalid preset icon name')
    if (trimmedIcon.length > 0) icon = trimmedIcon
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
    if (!STATUS_STRATEGIES.has(input.statusStrategy)) {
      throw validationError(`Invalid statusStrategy '${String(input.statusStrategy)}'`)
    }
    statusStrategy = input.statusStrategy
  }

  const blockedPatterns = validatePatternList(
    input.blockedPatterns,
    'blockedPatterns',
    1,
    160,
    'Each blockedPattern must be a non-empty printable string (<= 160 chars)',
  )
  const workingPatterns = validatePatternList(
    input.workingPatterns,
    'workingPatterns',
    3,
    120,
    'Each workingPattern must be a printable string (3..120 chars)',
  )

  let modelFlag: string | undefined
  if (input.modelFlag !== undefined && input.modelFlag.trim().length > 0) {
    const flag = input.modelFlag.trim()
    if (!MODEL_FLAG_PATTERN.test(flag)) {
      throw validationError(`Invalid modelFlag '${flag}' (must match ${MODEL_FLAG_PATTERN.source})`)
    }
    modelFlag = flag
  }

  const defaultModel =
    input.defaultModel !== undefined && input.defaultModel.trim().length > 0
      ? validateTerminalModel(input.defaultModel)
      : undefined

  let models: TerminalPresetModelOption[] | undefined
  if (input.models !== undefined) {
    if (!Array.isArray(input.models) || input.models.length > MAX_PRESET_MODELS) {
      throw validationError(`models must be an array of at most ${MAX_PRESET_MODELS} entries`)
    }
    const seenIds = new Set<string>()
    models = []
    for (const option of input.models) {
      if (option === null || typeof option !== 'object') {
        throw validationError('Each model option must be an object')
      }
      const optionId = validateTerminalModel(option.id)
      const optionLabel = validateTerminalTitle(option.label)
      if (!seenIds.has(optionId)) {
        seenIds.add(optionId)
        models.push({ id: optionId, label: optionLabel })
      }
    }
  }

  return {
    id,
    name,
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

export function mergePresets(
  doc: TerminalPresetsDoc,
  launch?: Readonly<Record<string, TerminalLaunchConfig>>,
): TerminalPreset[] {
  const hidden = new Set(doc.hiddenBuiltinIds ?? [])
  const customById = new Map<string, TerminalPublicPreset>((doc.items ?? []).map((item) => [item.id, item]))

  const joinLaunch = (presetId: string, preset: TerminalPreset): TerminalPreset => {
    const config = launch?.[presetId]
    if (config === undefined) return preset
    return clonePreset({
      ...preset,
      ...(config.command !== undefined ? { command: config.command } : {}),
      ...(config.args !== undefined ? { args: config.args } : {}),
      ...(config.env !== undefined ? { env: config.env } : {}),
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
  for (const custom of customById.values()) {
    result.push(joinLaunch(custom.id, clonePreset({ ...custom, builtin: false })))
  }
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
  if (existingIdx === -1 && items.length >= MAX_PRESETS) {
    throw validationError(`Maximum of ${MAX_PRESETS} custom presets reached`)
  }
  const existingLaunch = launch[validated.id] ?? builtinPresetLaunch(validated.id)
  const resolvedLaunch = cloneLaunchConfig({
    ...((validated.command ?? (exists ? existingLaunch?.command : undefined)) !== undefined
      ? { command: validated.command ?? existingLaunch?.command }
      : {}),
    ...((validated.args ?? (exists ? existingLaunch?.args : undefined)) !== undefined
      ? { args: validated.args ?? existingLaunch?.args }
      : {}),
    ...((validated.env ?? (exists ? existingLaunch?.env : undefined)) !== undefined
      ? { env: validated.env ?? existingLaunch?.env }
      : {}),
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
): {
  nextDoc: TerminalPresetsDoc
  nextLaunch: Record<string, TerminalLaunchConfig>
  deleted: boolean
  resetToBuiltin: boolean
} {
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
      nextLaunch,
      deleted: true,
      resetToBuiltin: isBuiltin,
    }
  }
  if (isBuiltin) {
    throw validationError(`Built-in preset '${id}' has no custom override to delete`, { id })
  }
  throw new HelmxError('not_found', `Preset '${id}' not found`, 404, { id })
}

export function pruneSessionLaunch(launch: TerminalLaunchDoc, keep: ReadonlySet<string>): TerminalLaunchDoc {
  const sessions: Record<string, TerminalLaunchConfig> = {}
  for (const [id, config] of Object.entries(launch.sessions ?? {})) {
    if (keep.has(id)) sessions[id] = config
  }
  return { sessions, presets: { ...(launch.presets ?? {}) } }
}

// ---------------------------------------------------------------------------
// Server-synced preferences validation & sanitization
// ---------------------------------------------------------------------------

export type { TerminalPreferencesSaveInput } from './contracts.js'

function normalizeProcessScopeInput(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return ''
  const slashIdx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return (slashIdx >= 0 ? trimmed.slice(slashIdx + 1) : trimmed).toLowerCase()
}

function cloneKeybinding(kb: TerminalKeybinding): TerminalKeybinding {
  return {
    id: kb.id,
    label: kb.label,
    ...(kb.icon !== undefined ? { icon: kb.icon } : {}),
    steps: kb.steps.map((s) => ({
      kind: s.kind,
      value: s.value,
      ...(s.delayMs !== undefined ? { delayMs: s.delayMs } : {}),
    })),
    ...(kb.showInDesktop !== undefined ? { showInDesktop: kb.showInDesktop } : {}),
    ...(kb.processes !== undefined && kb.processes.length > 0 ? { processes: [...kb.processes] } : {}),
    ...(kb.target !== undefined ? { target: kb.target } : {}),
    ...(kb.builtin !== undefined ? { builtin: kb.builtin } : {}),
  }
}

export function normalizePreferencesDoc(raw: TerminalPreferencesDoc | undefined): TerminalPreferencesDoc {
  const keybindings = Array.isArray(raw?.keybindings)
    ? raw.keybindings.map(cloneKeybinding)
    : DEFAULT_TERMINAL_KEYBINDINGS.map(cloneKeybinding)
  const mobileToolbarIds = Array.isArray(raw?.mobileToolbarIds)
    ? [...raw.mobileToolbarIds]
    : [...DEFAULT_MOBILE_TOOLBAR_IDS]
  const updatedAt = typeof raw?.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0
  return { keybindings, mobileToolbarIds, updatedAt }
}

function validateKeybindingStep(raw: TerminalKeybindingStepInput, index: number): TerminalKeybindingStep {
  if (raw === null || typeof raw !== 'object') throw validationError(`steps[${index}] must be an object`)
  const { kind, value, delayMs } = raw
  if (kind !== 'key' && kind !== 'text' && kind !== 'delay' && kind !== 'raw') {
    throw validationError(`steps[${index}].kind must be one of key, text, delay, raw`)
  }
  if (kind === 'delay') {
    if (value !== undefined && typeof value !== 'string') {
      throw validationError(`steps[${index}].value must be a string when provided`)
    }
    const ms = assertValidDelayMs(delayMs, `steps[${index}].delayMs`)
    return { kind: 'delay', value: String(ms), delayMs: ms }
  }
  if (typeof value !== 'string') throw validationError(`steps[${index}].value must be a string`)

  if (kind === 'key') {
    if (!isAllowedNamedKey(value)) {
      throw validationError(`steps[${index}].value '${value}' is not in the allowed named-key allowlist`, { key: value })
    }
    return { kind: 'key', value }
  }
  if (value.length === 0 || value.length > MAX_STEP_TEXT_LENGTH) {
    throw validationError(`steps[${index}].value must be 1..${MAX_STEP_TEXT_LENGTH} characters`)
  }
  if (value.includes('\0')) throw validationError(`steps[${index}].value must not contain NUL bytes`)
  return delayMs !== undefined
    ? { kind, value, delayMs: assertValidDelayMs(delayMs, `steps[${index}].delayMs`) }
    : { kind, value }
}

export function validateKeybindingsList(raw: readonly TerminalKeybindingInput[]): TerminalKeybinding[] {
  if (!Array.isArray(raw)) throw validationError('keybindings must be an array')
  if (raw.length > MAX_KEYBINDINGS) throw validationError(`keybindings exceeds maximum count of ${MAX_KEYBINDINGS}`)

  const seenIds = new Set<string>()
  const result: TerminalKeybinding[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i]
    if (item === null || typeof item !== 'object') throw validationError(`keybindings[${i}] must be an object`)
    if (typeof item.id !== 'string' || !KEYBINDING_ID_PATTERN.test(item.id.trim())) {
      throw validationError(`Invalid keybinding id '${String(item.id)}'`)
    }
    const id = item.id.trim()
    if (seenIds.has(id)) throw validationError(`Duplicate keybinding id '${id}'`, { id })
    seenIds.add(id)

    if (typeof item.label !== 'string') throw validationError(`keybindings[${i}].label must be a string`)
    const label = item.label.trim()
    if (label.length === 0 || label.length > 64 || hasControlChar(label)) {
      throw validationError(`keybindings[${i}].label must be 1..64 printable characters`)
    }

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
    const steps = item.steps.map((s: TerminalKeybindingStepInput, idx: number) => validateKeybindingStep(s, idx))
    const showInDesktop = typeof item.showInDesktop === 'boolean' ? item.showInDesktop : undefined

    let processes: string[] | undefined
    if (item.processes !== undefined) {
      if (!Array.isArray(item.processes) || item.processes.length > 16) {
        throw validationError(`keybindings[${i}].processes must be an array of at most 16 process names`)
      }
      const seenProcesses = new Set<string>()
      const validatedProcesses: string[] = []
      for (const rawProcess of item.processes) {
        if (typeof rawProcess !== 'string') {
          throw validationError(`keybindings[${i}].processes contains invalid process name '${String(rawProcess)}'`)
        }
        const normalized = normalizeProcessScopeInput(rawProcess)
        if (!PROCESS_SCOPE_PATTERN.test(normalized)) {
          throw validationError(`keybindings[${i}].processes contains invalid process name '${String(rawProcess)}'`)
        }
        if (!seenProcesses.has(normalized)) {
          seenProcesses.add(normalized)
          validatedProcesses.push(normalized)
        }
      }
      if (validatedProcesses.length > 0) processes = validatedProcesses
    }

    let target: 'terminal' | 'sendbox' | undefined
    if (item.target !== undefined) {
      if (item.target !== 'terminal' && item.target !== 'sendbox') {
        throw validationError(`keybindings[${i}].target must be 'terminal' or 'sendbox'`)
      }
      target = item.target
    }
    const builtin = typeof item.builtin === 'boolean' ? item.builtin : undefined

    result.push({
      id,
      label,
      ...(icon !== undefined ? { icon } : {}),
      steps,
      ...(showInDesktop !== undefined ? { showInDesktop } : {}),
      ...(processes !== undefined ? { processes } : {}),
      ...(target !== undefined ? { target } : {}),
      ...(builtin !== undefined ? { builtin } : {}),
    })
  }
  return result
}

export function validateMobileToolbarIds(raw: readonly string[]): string[] {
  if (!Array.isArray(raw)) throw validationError('mobileToolbarIds must be an array of strings')
  if (raw.length > MAX_MOBILE_TOOLBAR_IDS) {
    throw validationError(`mobileToolbarIds exceeds maximum count of ${MAX_MOBILE_TOOLBAR_IDS}`)
  }
  const seen = new Set<string>()
  const result: string[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i]
    if (typeof entry !== 'string' || !MOBILE_TOOLBAR_ID_PATTERN.test(entry.trim())) {
      throw validationError(`Invalid mobileToolbarIds[${i}] value '${String(entry)}'`)
    }
    const id = entry.trim()
    if (!seen.has(id)) { seen.add(id); result.push(id) }
  }
  return result
}

function validateRemoveKeybindingIds(raw: readonly string[]): string[] {
  if (!Array.isArray(raw)) throw validationError('removeKeybindingIds must be an array of strings')
  if (raw.length > MAX_KEYBINDINGS) {
    throw validationError(`removeKeybindingIds exceeds maximum count of ${MAX_KEYBINDINGS}`)
  }
  const seen = new Set<string>()
  const result: string[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i]
    if (typeof entry !== 'string' || !KEYBINDING_ID_PATTERN.test(entry.trim())) {
      throw validationError(`Invalid removeKeybindingIds[${i}] value '${String(entry)}'`)
    }
    const id = entry.trim()
    if (!seen.has(id)) {
      seen.add(id)
      result.push(id)
    }
  }
  return result
}

export function applyPreferencesSave(
  current: TerminalPreferencesDoc | undefined,
  input: TerminalPreferencesSaveInput,
  nowMs: number,
): TerminalPreferencesDoc {
  const hasFullKeybindings = input.keybindings !== undefined
  const hasIncrementalKeybindings =
    input.upsertKeybindings !== undefined || input.removeKeybindingIds !== undefined
  if (hasFullKeybindings && hasIncrementalKeybindings) {
    throw validationError(
      'keybindings cannot be combined with upsertKeybindings or removeKeybindingIds; use either full replacement or incremental patch fields',
    )
  }

  const base = normalizePreferencesDoc(current)
  let nextKeybindings = base.keybindings
  let prunedToolbarIds: Set<string> | undefined

  if (hasFullKeybindings) {
    nextKeybindings = validateKeybindingsList(input.keybindings!)
  } else if (hasIncrementalKeybindings) {
    const removeIds = new Set(
      input.removeKeybindingIds !== undefined ? validateRemoveKeybindingIds(input.removeKeybindingIds) : [],
    )
    const upserts =
      input.upsertKeybindings !== undefined ? validateKeybindingsList(input.upsertKeybindings) : []
    const upsertMap = new Map(upserts.map((kb) => [kb.id, kb]))

    const merged: TerminalKeybinding[] = []
    const seen = new Set<string>()
    for (const existing of base.keybindings) {
      if (removeIds.has(existing.id) && !upsertMap.has(existing.id)) continue
      const replacement = upsertMap.get(existing.id)
      if (replacement !== undefined) {
        merged.push(replacement)
      } else {
        merged.push(existing)
      }
      seen.add(existing.id)
    }
    for (const item of upserts) {
      if (!seen.has(item.id)) {
        merged.push(item)
        seen.add(item.id)
      }
    }
    if (merged.length > MAX_KEYBINDINGS) {
      throw validationError(`keybindings exceeds maximum count of ${MAX_KEYBINDINGS}`)
    }
    nextKeybindings = merged

    if (removeIds.size > 0 && input.mobileToolbarIds === undefined) {
      prunedToolbarIds = new Set<string>()
      for (const removedId of removeIds) {
        if (!seen.has(removedId)) prunedToolbarIds.add(`kb:${removedId}`)
      }
    }
  }

  const nextMobileToolbarIds =
    input.mobileToolbarIds !== undefined
      ? validateMobileToolbarIds(input.mobileToolbarIds)
      : prunedToolbarIds !== undefined && prunedToolbarIds.size > 0
        ? base.mobileToolbarIds.filter((entry) => !prunedToolbarIds.has(entry))
        : base.mobileToolbarIds

  return {
    keybindings: nextKeybindings,
    mobileToolbarIds: nextMobileToolbarIds,
    updatedAt: nowMs,
  }
}

// ---------------------------------------------------------------------------
// Profile.restrictToCwd full-chain boundary enforcement
// ---------------------------------------------------------------------------

export interface TerminalScopeGuardContext {
  restricted: boolean
  conversationNodeId?: string
  conversationCwd?: string
  platform?: TargetPlatform
  canonicalizePath?: (nodeId: string, targetPath: string) => Promise<string>
}

function scopeError(message: string, details?: Record<string, unknown>): HelmxError {
  return new HelmxError('path_outside_workspace', message, 403, details)
}

function isPathSeparator(ch: string): boolean {
  return ch === '/' || ch === '\\'
}

// ---------------------------------------------------------------------------
// Windows path safety (pure lexical rules; never touches node:path so a Linux / macOS Hub
// can validate Windows node paths identically — `path.win32.resolve` depends on the host cwd)
// ---------------------------------------------------------------------------

const WINDOWS_DRIVE_ONLY_RE = /^[a-zA-Z]:$/
const WINDOWS_DRIVE_ROOT_RE = /^[a-zA-Z]:\\$/
/** `\\server\share[\...]`: exactly two leading separators, non-empty server and share. */
const WINDOWS_UNC_ABSOLUTE_RE = /^\\\\[^\\/?#]+\\[^\\/?#]+(?:\\|$)/
const WINDOWS_UNC_SHARE_ROOT_RE = /^\\\\[^\\/?#]+\\[^\\/?#]+\\$/
const WINDOWS_DRIVE_ABSOLUTE_RE = /^[a-zA-Z]:\\/
/** Drive-relative (`C:foo`) resolves against the per-drive cwd of the spawning process — never acceptable. */
const WINDOWS_DRIVE_RELATIVE_RE = /^[a-zA-Z]:(?![\\/])/
/** NT device / extended-length prefixes (`\\.\`, `\\?\): bypass Win32 path parsing and the normal device namespace. */
const WINDOWS_NT_DEVICE_PREFIX_RE = /^\\\\[?.]/
const WINDOWS_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
/** Reserved DOS device names; Win32 strips trailing dots / spaces before matching and ignores any extension. */
const WINDOWS_RESERVED_DEVICE_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i

export function isWindowsRootPath(p: string): boolean {
  // `\\` is what normalizeTargetPath emits for the drive-less root `\`; both spellings denote the same root.
  return p === '\\' || p === '\\\\' || WINDOWS_DRIVE_ROOT_RE.test(p) || WINDOWS_UNC_SHARE_ROOT_RE.test(p)
}

function windowsPathError(message: string, details?: Record<string, unknown>): HelmxError {
  return validationError(message, details)
}

/** Reject the segment-level hazards Win32 silently re-interprets: reserved device names, ADS colons, control chars. */
function assertValidWindowsPathSegments(path: string): void {
  if (WINDOWS_CONTROL_CHAR_RE.test(path)) {
    throw windowsPathError('Windows path must not contain control characters', { path })
  }
  // Anything after the drive letter must be free of `:` — a second colon is always an Alternate Data Stream.
  const driveStripped = path.replace(/^[a-zA-Z]:/, '')
  if (driveStripped.includes(':')) {
    throw windowsPathError('Windows path must not contain Alternate Data Streams (extra ":")', { path })
  }
  for (const rawSegment of driveStripped.split(/[\\/]/)) {
    // Win32 drops trailing dots and spaces, so `NUL.`, `NUL.txt` and `CON ` all denote the device.
    const stem = rawSegment.replace(/[. ]+$/, '').split('.')[0] ?? ''
    if (WINDOWS_RESERVED_DEVICE_NAME_RE.test(stem)) {
      throw windowsPathError(`Windows path segment '${rawSegment}' is a reserved device name`, { path, segment: rawSegment })
    }
  }
}

/**
 * Lexical pre-check of a caller-supplied Windows path before any remote resolution: rejects control
 * characters, NT device / extended prefixes (always refused on input — only `normalizeWindowsRealPath`
 * may strip them from trusted realpath results), drive-relative paths, ADS and reserved device names.
 * Returns the trimmed path.
 */
export function assertValidWindowsPathInput(rawPath: string): string {
  // Control characters are refused on the raw input: `trim()` would otherwise silently launder a
  // trailing newline / tab into an innocuous-looking path.
  if (WINDOWS_CONTROL_CHAR_RE.test(rawPath)) {
    throw windowsPathError('Windows path must not contain control characters', { path: rawPath })
  }
  const trimmed = rawPath.trim()
  if (WINDOWS_NT_DEVICE_PREFIX_RE.test(trimmed)) {
    throw windowsPathError(`Windows NT device / extended-length path prefix is not allowed: '${trimmed}'`, { path: rawPath })
  }
  if (WINDOWS_DRIVE_RELATIVE_RE.test(trimmed)) {
    throw windowsPathError(`Windows drive-relative path '${trimmed}' is not allowed; use an absolute path such as '${trimmed.slice(0, 2)}\\${trimmed.slice(2)}'`, { path: rawPath })
  }
  assertValidWindowsPathSegments(trimmed)
  return trimmed
}

/**
 * Strict Windows directory input check for terminal creation: applies `assertValidWindowsPathInput` AND
 * requires a complete drive-absolute (`C:\...` / `C:/...`) or UNC (`\\server\share...`) path so bare
 * relative paths (`work\app`) and drive-less rooted paths (`\work`) can never resolve against psmux's CWD.
 */
export function assertAbsoluteWindowsPathInput(rawPath: string): string {
  const trimmed = assertValidWindowsPathInput(rawPath)
  const isDriveAbsolute = /^[a-zA-Z]:[\\/]/.test(trimmed)
  const isUncAbsolute = /^\\\\[^\\/?#]+\\[^\\/?#]+(?:[\\/]|$)/.test(trimmed)
  if (!isDriveAbsolute && !isUncAbsolute) {
    throw windowsPathError(
      `Windows working directory '${trimmed}' must be an absolute drive (C:\\...) or UNC (\\\\server\\share\\...) path`,
      { path: rawPath },
    )
  }
  return trimmed
}

/**
 * Normalize a real path reported by a Windows node (e.g. `fs.realpath`, whose results may carry the
 * Win32 `GetFinalPathNameByHandleW` `\\?\` / `\\?\UNC\` prefixes) into the plain absolute spelling
 * handed back to `psmux -c`. Refuses anything that is not a complete drive-absolute or UNC path.
 */
export function normalizeWindowsRealPath(rawPath: string): string {
  let path = rawPath
  if (path.startsWith('\\\\?\\UNC\\')) path = `\\\\${path.slice(8)}`
  else if (path.startsWith('\\\\?\\')) path = path.slice(4)
  else if (WINDOWS_NT_DEVICE_PREFIX_RE.test(path)) {
    // `\\.\` device namespaces are never valid directories; only the `\\?\` spelling is stripped above.
    throw windowsPathError(`Windows NT device path '${rawPath}' is not a valid directory`, { path: rawPath })
  }
  if (!WINDOWS_DRIVE_ABSOLUTE_RE.test(path) && !WINDOWS_UNC_ABSOLUTE_RE.test(path)) {
    throw windowsPathError(
      `Windows real path '${rawPath}' is not a complete drive-absolute (C:\\...) or UNC (\\\\server\\share\\...) path`,
      { path: rawPath },
    )
  }
  if (path.split('\\').some((segment) => segment === '.' || segment === '..')) {
    // A realpath is fully resolved by definition; `.` / `..` can only come from an untrusted source.
    throw windowsPathError(`Windows real path '${rawPath}' must not contain '.' or '..' segments`, { path: rawPath })
  }
  assertValidWindowsPathSegments(path)
  return path
}

/** Strip redundant trailing separators while keeping every root form intact (`/`, `C:\`, `\`, `\\server\share\`). */
function stripNonRootTrailingSep(p: string, isWin: boolean): string {
  if (p.length <= 1) return p
  if (isWin ? isWindowsRootPath(p) : p === '/') return p
  // POSIX keeps `\` as an ordinary filename character: `proj\` is a sibling of `proj`, never the same dir.
  const isSep = isWin ? isPathSeparator : (ch: string): boolean => ch === '/'
  let end = p.length
  while (end > 1 && isSep(p[end - 1]!)) end -= 1
  return p.slice(0, end)
}

/**
 * Lexical segment-boundary containment: `target` equals `root` or lies beneath it. Windows paths fold
 * case and treat `C:\`, `\` and `\\server\share\` as roots (their separator is part of the root, so
 * `C:\work2` never matches root `C:\work` and `D:\work` never matches `C:\work`).
 */
export function isEqualOrInsideDirectory(target: string, root: string, shape: 'posix' | 'win32'): boolean {
  const isWin = shape === 'win32'
  const sep = isWin ? '\\' : '/'
  const fold = (p: string): string => (isWin ? p.toLowerCase() : p)
  // Windows accepts both separators interchangeably, so unify `/` to `\\` before comparing; POSIX keeps
  // `\\` as an ordinary character.
  const normTarget = fold(stripNonRootTrailingSep(isWin ? target.replace(/\//g, '\\') : target, isWin))
  const normRoot = fold(stripNonRootTrailingSep(isWin ? root.replace(/\//g, '\\') : root, isWin))
  if (normTarget === normRoot) return true
  // A `..` segment cannot be proven inside anything by prefix matching; callers must resolve it first.
  if (normTarget.split(sep).includes('..')) return false
  if (isWin) {
    if (WINDOWS_UNC_SHARE_ROOT_RE.test(normRoot)) {
      // Both `\\server\share` and `\\server\share\` name the same share root.
      return normTarget === normRoot.slice(0, -1) || normTarget.startsWith(normRoot)
    }
    if (isWindowsRootPath(normRoot)) return normTarget.startsWith(normRoot)
  } else if (normRoot === '/') {
    return normTarget.startsWith('/')
  }
  return normTarget.startsWith(normRoot + sep)
}

function assertLexicalDirectoryContainment(
  rawTarget: string,
  rawRoot: string,
  platform: TargetPlatform,
): { normalizedTarget: string; normalizedRoot: string; shape: 'posix' | 'win32' } {
  const trimmed = rawTarget.trim()
  if (trimmed.length === 0 || trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    throw scopeError(
      `path_outside_workspace: '${rawTarget}' cannot be verified inside conversation cwd (${rawRoot})`,
      { cwd: rawTarget },
    )
  }
  if (platform === 'win32') {
    // Refuse NT prefixes, ADS, reserved device names, and raw control chars (e.g. trailing TAB/LF)
    // before trimming or any remote resolution; the drive-relative form is rejected here too because
    // `isAbsoluteTargetPath` would only report it as a vague "relative path". Every refusal is reported
    // as a scope violation (403) like the rest of the containment chain.
    try {
      assertValidWindowsPathInput(rawTarget)
      assertValidWindowsPathInput(rawRoot)
    } catch (err) {
      throw scopeError(`path_outside_workspace: ${err instanceof Error ? err.message : String(err)}`, { cwd: rawTarget })
    }
  }
  if (!isAbsoluteTargetPath(rawTarget)) {
    throw scopeError(
      `path_outside_workspace: relative path '${rawTarget}' is not allowed under Profile.restrictToCwd`,
      { cwd: rawTarget },
    )
  }

  const normRoot = normalizeTargetPath(rawRoot, platform)
  const normTarget = normalizeTargetPath(rawTarget, platform)
  if (!normRoot.ok || !normTarget.ok) {
    throw scopeError(
      `path_outside_workspace: failed to normalize path '${rawTarget}' against conversation cwd (${rawRoot})`,
      { cwd: rawTarget },
    )
  }

  const shape = platform === 'win32' ? 'win32' : targetPathShape(normRoot.path) ?? 'posix'
  if (shape === 'win32') {
    // Normalization may reveal hazards the raw spelling hid (POSIX views such as `/c/work/NUL.txt`).
    try {
      assertValidWindowsPathInput(normTarget.path)
      assertValidWindowsPathInput(normRoot.path)
    } catch (err) {
      throw scopeError(`path_outside_workspace: ${err instanceof Error ? err.message : String(err)}`, { cwd: rawTarget })
    }
  }
  if (!isEqualOrInsideDirectory(normTarget.path, normRoot.path, shape)) {
    throw scopeError(
      `path_outside_workspace: '${rawTarget}' resolves to '${normTarget.path}', outside conversation cwd (${normRoot.path}); this conversation is restricted by Profile.restrictToCwd`,
      { cwd: rawTarget, resolved: normTarget.path, root: normRoot.path },
    )
  }
  const normalizedRoot = stripNonRootTrailingSep(normRoot.path, shape === 'win32')
  const normalizedTarget = stripNonRootTrailingSep(normTarget.path, shape === 'win32')
  return { normalizedTarget, normalizedRoot, shape }
}

function requireRestrictedScopeBounds(scope: TerminalScopeGuardContext): {
  conversationNodeId: string
  conversationCwd: string
} {
  if (!scope.conversationNodeId || !scope.conversationCwd) {
    throw scopeError('path_outside_workspace: restricted profile requires conversation nodeId and cwd')
  }
  return { conversationNodeId: scope.conversationNodeId, conversationCwd: scope.conversationCwd }
}

export interface ScopeCreateResolution {
  /** Lexically normalized target path (guaranteed inside `normalizedRoot`). */
  normalizedTarget: string
  /** Lexically normalized conversation root path. */
  normalizedRoot: string
  /** Canonical target path when `scope.canonicalizePath` was provided (`\\?\` stripped on win32). */
  canonicalTarget?: string
  /** Canonical root path when `scope.canonicalizePath` was provided (`\\?\` stripped on win32). */
  canonicalRoot?: string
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
    throw scopeError(
      `path_outside_workspace: target node '${params.nodeId}' differs from conversation node '${conversationNodeId}' (Profile.restrictToCwd)`,
      { nodeId: params.nodeId, conversationNodeId },
    )
  }

  const { normalizedTarget, normalizedRoot, shape } = assertLexicalDirectoryContainment(
    params.cwd,
    conversationCwd,
    scope.platform ?? 'posix',
  )

  if (params.commandOverride !== undefined && params.commandOverride.trim().length > 0) {
    const allowedCommands = new Set(
      params.presets.map((p) => p.command).filter((cmd): cmd is string => typeof cmd === 'string' && cmd.length > 0),
    )
    if (!allowedCommands.has(params.commandOverride.trim())) {
      throw scopeError(
        `path_outside_workspace: arbitrary command override '${params.commandOverride}' is forbidden under Profile.restrictToCwd; use an allowlisted preset instead`,
        { command: params.commandOverride },
      )
    }
  }

  if (scope.canonicalizePath !== undefined) {
    let canonRoot: string
    let canonTarget: string
    try {
      canonRoot = await scope.canonicalizePath(params.nodeId, normalizedRoot)
      canonTarget = await scope.canonicalizePath(params.nodeId, normalizedTarget)
      if (shape === 'win32') {
        // Windows real paths may come back with `\\?\` / `\\?\UNC\` prefixes; strip them once here so
        // the containment check and the `psmux -c` cwd both use the plain absolute spelling.
        canonRoot = normalizeWindowsRealPath(canonRoot)
        canonTarget = normalizeWindowsRealPath(canonTarget)
      }
    } catch (err) {
      throw scopeError(
        `path_outside_workspace: failed to verify canonical containment for '${params.cwd}': ${err instanceof Error ? err.message : String(err)}`,
        { cwd: params.cwd },
      )
    }
    if (!isEqualOrInsideDirectory(canonTarget, canonRoot, shape)) {
      throw scopeError(
        `path_outside_workspace: '${params.cwd}' canonically resolves to '${canonTarget}', outside conversation cwd (${canonRoot})`,
        { cwd: params.cwd, canonicalTarget: canonTarget, canonicalRoot: canonRoot },
      )
    }
    return {
      normalizedTarget,
      normalizedRoot,
      canonicalTarget: canonTarget,
      canonicalRoot: canonRoot,
    }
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
    throw scopeError(
      `path_outside_workspace: terminal '${terminal.id}' belongs to node '${terminal.nodeId}', outside conversation node '${conversationNodeId}'`,
      { id: terminal.id, nodeId: terminal.nodeId },
    )
  }
  assertLexicalDirectoryContainment(terminal.cwd, conversationCwd, scope.platform ?? 'posix')
}

export function filterTerminalsByScope<T extends Pick<TerminalSession, 'id' | 'nodeId' | 'cwd'>>(
  scope: TerminalScopeGuardContext | undefined,
  items: ReadonlyArray<T>,
): T[] {
  if (scope === undefined || !scope.restricted) return [...items]
  return items.filter((item) => {
    try {
      assertTerminalAccessAllowedByScope(scope, item)
      return true
    } catch {
      return false
    }
  })
}
