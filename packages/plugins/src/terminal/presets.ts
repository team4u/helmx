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
  type TerminalKeybinding,
  type TerminalKeybindingStep,
  type TerminalLaunchConfig,
  type TerminalLaunchDoc,
  type TerminalPreferencesDoc,
  type TerminalPreset,
  type TerminalPresetModelOption,
  type TerminalPresetsDoc,
  type TerminalPublicPreset,
  type TerminalSession,
  type TerminalStatusStrategy,
} from './contracts.js'

const PRESET_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
const PROBE_BINARY_PATTERN = /^[A-Za-z0-9._-]{1,64}$/
const MODEL_FLAG_PATTERN = /^--?[A-Za-z0-9][A-Za-z0-9-]{0,31}$/
const KEYBINDING_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,63}$/
const KEYBINDING_ICON_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/
const MOBILE_TOOLBAR_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_:-]{0,79}$/
const MAX_PRESET_MODELS = 64
const STATUS_STRATEGIES: ReadonlySet<string> = new Set([
  'shell',
  'agent-hook',
  'agent-heuristic',
])

export const BUILTIN_TERMINAL_PRESETS: readonly TerminalPreset[] = Object.freeze([
  Object.freeze({
    id: 'shell',
    name: 'Shell',
    icon: 'terminal',
    statusStrategy: 'shell' as const,
    builtin: true,
  }),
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

const BUILTIN_PRESET_MAP = new Map<string, TerminalPreset>(
  BUILTIN_TERMINAL_PRESETS.map((p) => [p.id, p]),
)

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
    ...(preset.blockedPatterns !== undefined
      ? { blockedPatterns: [...preset.blockedPatterns] }
      : {}),
    ...(preset.workingPatterns !== undefined
      ? { workingPatterns: [...preset.workingPatterns] }
      : {}),
    ...(preset.modelFlag !== undefined ? { modelFlag: preset.modelFlag } : {}),
    ...(preset.defaultModel !== undefined ? { defaultModel: preset.defaultModel } : {}),
    ...(preset.models !== undefined ? { models: preset.models.map((m) => ({ ...m })) } : {}),
    ...(preset.builtin !== undefined ? { builtin: preset.builtin } : {}),
  }
}

/** Built-in preset launch configuration (code-defined defaults for `shell`, `agy`, `claude`, `codex`). */
export function builtinPresetLaunch(presetId: string): TerminalLaunchConfig | undefined {
  const builtin = BUILTIN_PRESET_MAP.get(presetId)
  if (builtin === undefined) return undefined
  return cloneLaunchConfig(builtin)
}

function cloneLaunchConfig(launch: TerminalLaunchConfig | undefined): TerminalLaunchConfig | undefined {
  if (launch === undefined) return undefined
  return {
    ...(launch.command !== undefined ? { command: launch.command } : {}),
    ...(launch.args !== undefined ? { args: [...launch.args] } : {}),
    ...(launch.env !== undefined ? { env: { ...launch.env } } : {}),
  }
}

function hasLaunchConfig(launch: TerminalLaunchConfig | undefined): boolean {
  return (
    launch !== undefined &&
    (launch.command !== undefined || launch.args !== undefined || launch.env !== undefined)
  )
}

/** Strip the sensitive launch configuration (`command` / `args` / `env`) from a preset for public projection. */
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
    throw new HelmxError(
      'validation_error',
      `Terminal title must be 1..${MAX_TITLE_LENGTH} characters`,
      400,
    )
  }
  if (hasControlChar(trimmed)) {
    throw new HelmxError(
      'validation_error',
      'Terminal title must not contain control characters',
      400,
    )
  }
  return trimmed
}

export function validateCommandAndArgs(
  command: string | undefined,
  args: readonly string[] | undefined,
): { command?: string; args?: string[] } {
  if (command !== undefined) {
    if (typeof command !== 'string') {
      throw new HelmxError('validation_error', 'command must be a string', 400)
    }
    const trimmed = command.trim()
    if (trimmed.length === 0 || trimmed.length > MAX_COMMAND_LENGTH) {
      throw new HelmxError(
        'validation_error',
        `command must be 1..${MAX_COMMAND_LENGTH} characters`,
        400,
      )
    }
    if (trimmed.includes('\0') || trimmed.includes('\n') || trimmed.includes('\r')) {
      throw new HelmxError(
        'validation_error',
        'command must not contain NUL, CR, or LF bytes',
        400,
      )
    }
    command = trimmed
  }

  let validatedArgs: string[] | undefined
  if (args !== undefined) {
    if (!Array.isArray(args)) {
      throw new HelmxError('validation_error', 'args must be an array of strings', 400)
    }
    if (args.length > MAX_ARGS_COUNT) {
      throw new HelmxError(
        'validation_error',
        `args exceeds maximum count of ${MAX_ARGS_COUNT}`,
        400,
      )
    }
    validatedArgs = []
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]
      if (typeof arg !== 'string') {
        throw new HelmxError('validation_error', `args[${i}] must be a string`, 400)
      }
      if (arg.includes('\0')) {
        throw new HelmxError('validation_error', `args[${i}] must not contain NUL bytes`, 400)
      }
      if (arg.length > MAX_ARG_LENGTH) {
        throw new HelmxError(
          'validation_error',
          `args[${i}] exceeds maximum length of ${MAX_ARG_LENGTH}`,
          400,
        )
      }
      validatedArgs.push(arg)
    }
  }

  return {
    ...(command !== undefined ? { command } : {}),
    ...(validatedArgs !== undefined ? { args: validatedArgs } : {}),
  }
}

export function validateEnvMap(
  env: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (env === undefined) return undefined
  if (typeof env !== 'object' || env === null || Array.isArray(env)) {
    throw new HelmxError('validation_error', 'env must be a plain string-to-string object', 400)
  }
  const entries = Object.entries(env)
  if (entries.length > MAX_ENV_ENTRIES) {
    throw new HelmxError(
      'validation_error',
      `env exceeds maximum of ${MAX_ENV_ENTRIES} entries`,
      400,
    )
  }

  const sanitized: Record<string, string> = {}
  for (const [key, value] of entries) {
    if (!ENV_KEY_PATTERN.test(key)) {
      throw new HelmxError(
        'validation_error',
        `Invalid environment variable name '${key}' (must match ${ENV_KEY_PATTERN.source})`,
        400,
        { key },
      )
    }
    if (RESERVED_ENV_KEYS.has(key)) {
      throw new HelmxError(
        'validation_error',
        `Environment variable '${key}' is reserved and cannot be set or overridden`,
        400,
        { key },
      )
    }
    if (typeof value !== 'string') {
      throw new HelmxError(
        'validation_error',
        `Environment variable '${key}' value must be a string`,
        400,
        { key },
      )
    }
    if (value.includes('\0')) {
      throw new HelmxError(
        'validation_error',
        `Environment variable '${key}' value must not contain NUL bytes`,
        400,
        { key },
      )
    }
    if (value.length > MAX_ENV_VALUE_LENGTH) {
      throw new HelmxError(
        'validation_error',
        `Environment variable '${key}' value exceeds maximum length of ${MAX_ENV_VALUE_LENGTH}`,
        400,
        { key },
      )
    }
    sanitized[key] = value
  }
  return sanitized
}

export function validateTerminalModel(raw: string): string {
  if (typeof raw !== 'string') {
    throw new HelmxError('validation_error', 'model must be a string', 400)
  }
  const trimmed = raw.trim()
  if (!MODEL_ID_PATTERN.test(trimmed)) {
    throw new HelmxError(
      'validation_error',
      `Invalid CLI model '${raw}' (must match ${MODEL_ID_PATTERN.source})`,
      400,
      { model: raw },
    )
  }
  return trimmed
}

/**
 * Strip any pre-existing `[modelFlag, value]` or `${modelFlag}=value` pair
 * (before `--`) and inject `[modelFlag, model]` cleanly into argv.
 */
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
    if (arg === '--') {
      passthroughIdx = i
      break
    }
    if (arg === modelFlag) {
      // Skip the flag and its paired value if present.
      if (i + 1 < source.length && source[i + 1] !== '--') {
        i += 1
      }
      continue
    }
    if (arg.startsWith(`${modelFlag}=`)) {
      continue
    }
    result.push(arg)
  }
  result.push(modelFlag, model)
  if (passthroughIdx !== -1) {
    result.push(...source.slice(passthroughIdx))
  }
  return result
}

export interface PresetSaveInput {
  id: string
  name: string
  icon?: string
  command?: string
  args?: string[]
  env?: Record<string, string>
  probeBinary?: string
  statusStrategy?: TerminalStatusStrategy
  blockedPatterns?: string[]
  workingPatterns?: string[]
  modelFlag?: string
  defaultModel?: string
  models?: TerminalPresetModelOption[]
}

export function validatePresetSaveInput(input: PresetSaveInput): TerminalPreset {
  if (typeof input.id !== 'string' || !PRESET_ID_PATTERN.test(input.id.trim())) {
    throw new HelmxError(
      'validation_error',
      `Invalid preset id '${String(input.id)}' (must match ${PRESET_ID_PATTERN.source})`,
      400,
    )
  }
  const id = input.id.trim()
  const name = validateTerminalTitle(input.name)

  let icon: string | undefined
  if (input.icon !== undefined) {
    const trimmedIcon = input.icon.trim()
    if (trimmedIcon.length > 64 || hasControlChar(trimmedIcon)) {
      throw new HelmxError('validation_error', 'Invalid preset icon name', 400)
    }
    if (trimmedIcon.length > 0) icon = trimmedIcon
  }

  const { command, args } = validateCommandAndArgs(input.command, input.args)
  const env = validateEnvMap(input.env)

  let probeBinary: string | undefined
  if (input.probeBinary !== undefined && input.probeBinary.trim().length > 0) {
    const pb = input.probeBinary.trim()
    if (!PROBE_BINARY_PATTERN.test(pb)) {
      throw new HelmxError(
        'validation_error',
        `Invalid probeBinary '${pb}'`,
        400,
      )
    }
    probeBinary = pb
  }

  let statusStrategy: TerminalStatusStrategy | undefined
  if (input.statusStrategy !== undefined) {
    if (!STATUS_STRATEGIES.has(input.statusStrategy)) {
      throw new HelmxError(
        'validation_error',
        `Invalid statusStrategy '${String(input.statusStrategy)}'`,
        400,
      )
    }
    statusStrategy = input.statusStrategy
  }

  let blockedPatterns: string[] | undefined
  if (input.blockedPatterns !== undefined) {
    if (!Array.isArray(input.blockedPatterns) || input.blockedPatterns.length > 32) {
      throw new HelmxError(
        'validation_error',
        'blockedPatterns must be an array of at most 32 strings',
        400,
      )
    }
    blockedPatterns = []
    for (const pat of input.blockedPatterns) {
      if (typeof pat !== 'string' || pat.trim().length === 0 || pat.length > 160 || hasControlChar(pat)) {
        throw new HelmxError(
          'validation_error',
          'Each blockedPattern must be a non-empty printable string (<= 160 chars)',
          400,
        )
      }
      blockedPatterns.push(pat)
    }
  }

  let workingPatterns: string[] | undefined
  if (input.workingPatterns !== undefined) {
    if (!Array.isArray(input.workingPatterns) || input.workingPatterns.length > 32) {
      throw new HelmxError(
        'validation_error',
        'workingPatterns must be an array of at most 32 strings',
        400,
      )
    }
    workingPatterns = []
    for (const pat of input.workingPatterns) {
      if (
        typeof pat !== 'string' ||
        pat.trim().length < 3 ||
        pat.length > 120 ||
        hasControlChar(pat)
      ) {
        throw new HelmxError(
          'validation_error',
          'Each workingPattern must be a printable string (3..120 chars)',
          400,
        )
      }
      workingPatterns.push(pat)
    }
  }

  let modelFlag: string | undefined
  if (input.modelFlag !== undefined && input.modelFlag.trim().length > 0) {
    const flag = input.modelFlag.trim()
    if (!MODEL_FLAG_PATTERN.test(flag)) {
      throw new HelmxError(
        'validation_error',
        `Invalid modelFlag '${flag}' (must match ${MODEL_FLAG_PATTERN.source})`,
        400,
      )
    }
    modelFlag = flag
  }

  let defaultModel: string | undefined
  if (input.defaultModel !== undefined && input.defaultModel.trim().length > 0) {
    defaultModel = validateTerminalModel(input.defaultModel)
  }

  let models: TerminalPresetModelOption[] | undefined
  if (input.models !== undefined) {
    if (!Array.isArray(input.models) || input.models.length > MAX_PRESET_MODELS) {
      throw new HelmxError(
        'validation_error',
        `models must be an array of at most ${MAX_PRESET_MODELS} entries`,
        400,
      )
    }
    const seenIds = new Set<string>()
    models = []
    for (const option of input.models) {
      if (option === null || typeof option !== 'object') {
        throw new HelmxError('validation_error', 'Each model option must be an object', 400)
      }
      const optionId = validateTerminalModel(option.id)
      const optionLabel = validateTerminalTitle(option.label)
      if (seenIds.has(optionId)) continue
      seenIds.add(optionId)
      models.push({ id: optionId, label: optionLabel })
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

/**
 * Merge built-in presets with persisted custom presets / overrides / hidden builtins.
 * When `launch` (the private launch doc map) is provided the effective launch configuration is
 * joined back in for internal use; without it only the public projection is produced.
 */
export function mergePresets(
  doc: TerminalPresetsDoc,
  launch?: Readonly<Record<string, TerminalLaunchConfig>>,
): TerminalPreset[] {
  const hidden = new Set(doc.hiddenBuiltinIds ?? [])
  const customById = new Map<string, TerminalPublicPreset>()
  for (const item of doc.items ?? []) {
    customById.set(item.id, item)
  }

  const joinLaunch = (presetId: string, preset: TerminalPreset): TerminalPreset => {
    if (launch === undefined) return preset
    const config = launch[presetId]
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

function resolvePresetLaunch(
  validated: TerminalPreset,
  exists: boolean,
  existingLaunch: TerminalLaunchConfig | undefined,
): TerminalLaunchConfig | undefined {
  // Omitted launch fields keep the existing configuration of an existing preset (so editing
  // metadata from the public projection never silently resets the command to a login shell).
  const command = validated.command ?? (exists ? existingLaunch?.command : undefined)
  const args = validated.args ?? (exists ? existingLaunch?.args : undefined)
  const env = validated.env ?? (exists ? existingLaunch?.env : undefined)
  return cloneLaunchConfig({
    ...(command !== undefined ? { command } : {}),
    ...(args !== undefined ? { args } : {}),
    ...(env !== undefined ? { env } : {}),
  })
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
    throw new HelmxError(
      'validation_error',
      `Maximum of ${MAX_PRESETS} custom presets reached`,
      400,
    )
  }
  const resolvedLaunch = resolvePresetLaunch(
    validated,
    exists,
    launch[validated.id] ?? builtinPresetLaunch(validated.id),
  )
  const publicItem = toPublicPreset(validated)
  if (existingIdx === -1) {
    items.push(publicItem)
  } else {
    items[existingIdx] = publicItem
  }
  const hiddenBuiltinIds = (doc.hiddenBuiltinIds ?? []).filter((id) => id !== validated.id)
  const nextLaunch: Record<string, TerminalLaunchConfig> = { ...launch }
  if (hasLaunchConfig(resolvedLaunch)) {
    nextLaunch[validated.id] = resolvedLaunch!
  } else {
    delete nextLaunch[validated.id]
  }
  return {
    nextDoc: {
      items,
      ...(hiddenBuiltinIds.length > 0 ? { hiddenBuiltinIds } : {}),
    },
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
      nextDoc: {
        items,
        ...(doc.hiddenBuiltinIds ? { hiddenBuiltinIds: [...doc.hiddenBuiltinIds] } : {}),
      },
      nextLaunch,
      deleted: true,
      resetToBuiltin: isBuiltin,
    }
  }

  if (isBuiltin) {
    throw new HelmxError(
      'validation_error',
      `Built-in preset '${id}' has no custom override to delete`,
      400,
      { id },
    )
  }

  throw new HelmxError('not_found', `Preset '${id}' not found`, 404, { id })
}

/** Remove the private launch configuration of terminal sessions that no longer exist. */
export function pruneSessionLaunch(
  launch: TerminalLaunchDoc,
  keep: ReadonlySet<string>,
): TerminalLaunchDoc {
  const sessions: Record<string, TerminalLaunchConfig> = {}
  for (const [id, config] of Object.entries(launch.sessions ?? {})) {
    if (keep.has(id)) sessions[id] = config
  }
  return { sessions, presets: { ...(launch.presets ?? {}) } }
}

// ---------------------------------------------------------------------------
// Server-synced preferences validation & sanitization
// ---------------------------------------------------------------------------

export interface TerminalPreferencesSaveInput {
  keybindings?: TerminalKeybinding[]
  mobileToolbarIds?: string[]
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
    ...(kb.presetIds !== undefined && kb.presetIds.length > 0 ? { presetIds: [...kb.presetIds] } : {}),
    ...(kb.target !== undefined ? { target: kb.target } : {}),
    ...(kb.builtin !== undefined ? { builtin: kb.builtin } : {}),
  }
}

export function normalizePreferencesDoc(
  raw: TerminalPreferencesDoc | undefined,
): TerminalPreferencesDoc {
  const keybindings =
    Array.isArray(raw?.keybindings) && raw.keybindings.length > 0
      ? raw.keybindings.map(cloneKeybinding)
      : Array.isArray(raw?.keybindings)
        ? []
        : DEFAULT_TERMINAL_KEYBINDINGS.map(cloneKeybinding)
  const mobileToolbarIds = Array.isArray(raw?.mobileToolbarIds)
    ? [...raw.mobileToolbarIds]
    : [...DEFAULT_MOBILE_TOOLBAR_IDS]
  const updatedAt =
    typeof raw?.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0
  return { keybindings, mobileToolbarIds, updatedAt }
}

function validateKeybindingStep(raw: TerminalKeybindingStep, index: number): TerminalKeybindingStep {
  if (raw === null || typeof raw !== 'object') {
    throw new HelmxError('validation_error', `steps[${index}] must be an object`, 400)
  }
  const { kind, value, delayMs } = raw
  if (kind !== 'key' && kind !== 'text' && kind !== 'delay' && kind !== 'raw') {
    throw new HelmxError(
      'validation_error',
      `steps[${index}].kind must be one of key, text, delay, raw`,
      400,
    )
  }
  if (typeof value !== 'string') {
    throw new HelmxError('validation_error', `steps[${index}].value must be a string`, 400)
  }

  if (kind === 'key') {
    if (!isAllowedNamedKey(value)) {
      throw new HelmxError(
        'validation_error',
        `steps[${index}].value '${value}' is not in the allowed named-key allowlist`,
        400,
        { key: value },
      )
    }
    return { kind: 'key', value }
  }

  if (kind === 'delay') {
    if (
      typeof delayMs !== 'number' ||
      !Number.isFinite(delayMs) ||
      !Number.isInteger(delayMs) ||
      delayMs < 0 ||
      delayMs > MAX_STEP_DELAY_MS
    ) {
      throw new HelmxError(
        'validation_error',
        `steps[${index}].delayMs must be an integer between 0 and ${MAX_STEP_DELAY_MS}`,
        400,
      )
    }
    return { kind: 'delay', value: '', delayMs }
  }

  // `text` or `raw`
  if (value.length === 0 || value.length > MAX_STEP_TEXT_LENGTH) {
    throw new HelmxError(
      'validation_error',
      `steps[${index}].value must be 1..${MAX_STEP_TEXT_LENGTH} characters`,
      400,
    )
  }
  if (value.includes('\0')) {
    throw new HelmxError('validation_error', `steps[${index}].value must not contain NUL bytes`, 400)
  }
  if (delayMs !== undefined) {
    if (
      typeof delayMs !== 'number' ||
      !Number.isFinite(delayMs) ||
      !Number.isInteger(delayMs) ||
      delayMs < 0 ||
      delayMs > MAX_STEP_DELAY_MS
    ) {
      throw new HelmxError(
        'validation_error',
        `steps[${index}].delayMs must be an integer between 0 and ${MAX_STEP_DELAY_MS}`,
        400,
      )
    }
    return { kind, value, delayMs }
  }
  return { kind, value }
}

export function validateKeybindingsList(raw: readonly TerminalKeybinding[]): TerminalKeybinding[] {
  if (!Array.isArray(raw)) {
    throw new HelmxError('validation_error', 'keybindings must be an array', 400)
  }
  if (raw.length > MAX_KEYBINDINGS) {
    throw new HelmxError(
      'validation_error',
      `keybindings exceeds maximum count of ${MAX_KEYBINDINGS}`,
      400,
    )
  }

  const seenIds = new Set<string>()
  const result: TerminalKeybinding[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i]
    if (item === null || typeof item !== 'object') {
      throw new HelmxError('validation_error', `keybindings[${i}] must be an object`, 400)
    }
    if (typeof item.id !== 'string' || !KEYBINDING_ID_PATTERN.test(item.id.trim())) {
      throw new HelmxError(
        'validation_error',
        `Invalid keybinding id '${String(item.id)}'`,
        400,
      )
    }
    const id = item.id.trim()
    if (seenIds.has(id)) {
      throw new HelmxError('validation_error', `Duplicate keybinding id '${id}'`, 400, { id })
    }
    seenIds.add(id)

    if (typeof item.label !== 'string') {
      throw new HelmxError('validation_error', `keybindings[${i}].label must be a string`, 400)
    }
    const label = item.label.trim()
    if (label.length === 0 || label.length > 64 || hasControlChar(label)) {
      throw new HelmxError(
        'validation_error',
        `keybindings[${i}].label must be 1..64 printable characters`,
        400,
      )
    }

    let icon: string | undefined
    if (item.icon !== undefined) {
      if (typeof item.icon !== 'string' || !KEYBINDING_ICON_PATTERN.test(item.icon.trim())) {
        throw new HelmxError(
          'validation_error',
          `keybindings[${i}].icon must be a valid icon identifier`,
          400,
        )
      }
      icon = item.icon.trim()
    }

    if (
      !Array.isArray(item.steps) ||
      item.steps.length === 0 ||
      item.steps.length > MAX_KEYBINDING_STEPS
    ) {
      throw new HelmxError(
        'validation_error',
        `keybindings[${i}].steps must contain 1..${MAX_KEYBINDING_STEPS} steps`,
        400,
      )
    }
    const steps = item.steps.map((s: TerminalKeybindingStep, idx: number) =>
      validateKeybindingStep(s, idx),
    )
    const showInDesktop =
      typeof item.showInDesktop === 'boolean' ? item.showInDesktop : undefined
    let presetIds: string[] | undefined
    if (item.presetIds !== undefined) {
      if (!Array.isArray(item.presetIds) || item.presetIds.length > 16) {
        throw new HelmxError(
          'validation_error',
          `keybindings[${i}].presetIds must be an array of at most 16 preset IDs`,
          400,
        )
      }
      const seenPresets = new Set<string>()
      const validatedPresets: string[] = []
      for (const rawPresetId of item.presetIds) {
        if (typeof rawPresetId !== 'string' || !PRESET_ID_PATTERN.test(rawPresetId.trim())) {
          throw new HelmxError(
            'validation_error',
            `keybindings[${i}].presetIds contains invalid preset id '${String(rawPresetId)}'`,
            400,
          )
        }
        const pid = rawPresetId.trim()
        if (!seenPresets.has(pid)) {
          seenPresets.add(pid)
          validatedPresets.push(pid)
        }
      }
      if (validatedPresets.length > 0) presetIds = validatedPresets
    }
    let target: 'terminal' | 'sendbox' | undefined
    if (item.target !== undefined) {
      if (item.target !== 'terminal' && item.target !== 'sendbox') {
        throw new HelmxError(
          'validation_error',
          `keybindings[${i}].target must be 'terminal' or 'sendbox'`,
          400,
        )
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
      ...(presetIds !== undefined ? { presetIds } : {}),
      ...(target !== undefined ? { target } : {}),
      ...(builtin !== undefined ? { builtin } : {}),
    })
  }
  return result
}

export function validateMobileToolbarIds(raw: readonly string[]): string[] {
  if (!Array.isArray(raw)) {
    throw new HelmxError('validation_error', 'mobileToolbarIds must be an array of strings', 400)
  }
  if (raw.length > MAX_MOBILE_TOOLBAR_IDS) {
    throw new HelmxError(
      'validation_error',
      `mobileToolbarIds exceeds maximum count of ${MAX_MOBILE_TOOLBAR_IDS}`,
      400,
    )
  }
  const seen = new Set<string>()
  const result: string[] = []
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i]
    if (typeof entry !== 'string' || !MOBILE_TOOLBAR_ID_PATTERN.test(entry.trim())) {
      throw new HelmxError(
        'validation_error',
        `Invalid mobileToolbarIds[${i}] value '${String(entry)}'`,
        400,
      )
    }
    const id = entry.trim()
    if (seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  return result
}

export function applyPreferencesSave(
  current: TerminalPreferencesDoc | undefined,
  input: TerminalPreferencesSaveInput,
  nowMs: number,
): TerminalPreferencesDoc {
  const base = normalizePreferencesDoc(current)
  const keybindings =
    input.keybindings !== undefined ? validateKeybindingsList(input.keybindings) : base.keybindings
  const mobileToolbarIds =
    input.mobileToolbarIds !== undefined
      ? validateMobileToolbarIds(input.mobileToolbarIds)
      : base.mobileToolbarIds
  return {
    keybindings,
    mobileToolbarIds,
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

function isHomeRelative(rawPath: string): boolean {
  return rawPath === '~' || rawPath.startsWith('~/') || rawPath.startsWith('~\\')
}

function stripTrailingSep(p: string, sep: '/' | '\\'): string {
  if (p.length <= 1) return p
  let end = p.length
  while (end > 1 && p[end - 1] === sep) end -= 1
  return p.slice(0, end)
}

/**
 * Containment check allowing `target === root` OR `target` strictly beneath `root`
 * (immune to `/repo-evil` sibling prefix collisions).
 */
export function isEqualOrInsideDirectory(
  target: string,
  root: string,
  shape: 'posix' | 'win32',
): boolean {
  const isWin = shape === 'win32'
  const sep = isWin ? '\\' : '/'
  const normTarget = stripTrailingSep(isWin ? target.toLowerCase() : target, sep)
  const normRoot = stripTrailingSep(isWin ? root.toLowerCase() : root, sep)
  if (normTarget === normRoot) return true
  if (normRoot === sep || (isWin && /^[a-z]:\\$/.test(normRoot))) {
    return normTarget.startsWith(normRoot)
  }
  return normTarget.startsWith(normRoot + sep)
}

function assertLexicalDirectoryContainment(
  rawTarget: string,
  rawRoot: string,
  platform: TargetPlatform,
): { normalizedTarget: string; normalizedRoot: string; shape: 'posix' | 'win32' } {
  if (rawTarget.trim().length === 0 || isHomeRelative(rawTarget.trim())) {
    throw new HelmxError(
      'path_outside_workspace',
      `path_outside_workspace: '${rawTarget}' cannot be verified inside conversation cwd (${rawRoot})`,
      403,
      { cwd: rawTarget },
    )
  }
  if (!isAbsoluteTargetPath(rawTarget)) {
    throw new HelmxError(
      'path_outside_workspace',
      `path_outside_workspace: relative path '${rawTarget}' is not allowed under Profile.restrictToCwd`,
      403,
      { cwd: rawTarget },
    )
  }

  const normRoot = normalizeTargetPath(rawRoot, platform)
  const normTarget = normalizeTargetPath(rawTarget, platform)
  if (!normRoot.ok || !normTarget.ok) {
    throw new HelmxError(
      'path_outside_workspace',
      `path_outside_workspace: failed to normalize path '${rawTarget}' against conversation cwd (${rawRoot})`,
      403,
      { cwd: rawTarget },
    )
  }

  const shape = platform === 'win32' ? 'win32' : targetPathShape(normRoot.path) ?? 'posix'
  if (!isEqualOrInsideDirectory(normTarget.path, normRoot.path, shape)) {
    throw new HelmxError(
      'path_outside_workspace',
      `path_outside_workspace: '${rawTarget}' resolves to '${normTarget.path}', outside conversation cwd (${normRoot.path}); this conversation is restricted by Profile.restrictToCwd`,
      403,
      { cwd: rawTarget, resolved: normTarget.path, root: normRoot.path },
    )
  }

  return { normalizedTarget: normTarget.path, normalizedRoot: normRoot.path, shape }
}

/**
 * Full-chain `Profile.restrictToCwd` guard for `terminal.create`:
 * 1. Enforces identical `nodeId`;
 * 2. Enforces lexical AND canonical `cwd` containment within `conversation.cwd`;
 * 3. Forbids arbitrary non-preset `command` overrides.
 */
export async function assertCreateAllowedByScope(params: {
  scope?: TerminalScopeGuardContext
  nodeId: string
  cwd: string
  commandOverride?: string
  presets: ReadonlyArray<TerminalPreset>
}): Promise<void> {
  const { scope } = params
  if (scope === undefined || !scope.restricted) return

  if (!scope.conversationNodeId || !scope.conversationCwd) {
    throw new HelmxError(
      'path_outside_workspace',
      'path_outside_workspace: restricted profile requires conversation nodeId and cwd',
      403,
    )
  }

  if (params.nodeId !== scope.conversationNodeId) {
    throw new HelmxError(
      'path_outside_workspace',
      `path_outside_workspace: target node '${params.nodeId}' differs from conversation node '${scope.conversationNodeId}' (Profile.restrictToCwd)`,
      403,
      { nodeId: params.nodeId, conversationNodeId: scope.conversationNodeId },
    )
  }

  const platform = scope.platform ?? 'posix'
  const { normalizedTarget, normalizedRoot, shape } = assertLexicalDirectoryContainment(
    params.cwd,
    scope.conversationCwd,
    platform,
  )

  // Disallow arbitrary command overrides not present in effective presets.
  if (params.commandOverride !== undefined && params.commandOverride.trim().length > 0) {
    const allowedCommands = new Set(
      params.presets
        .map((p) => p.command)
        .filter((cmd): cmd is string => typeof cmd === 'string' && cmd.length > 0),
    )
    if (!allowedCommands.has(params.commandOverride.trim())) {
      throw new HelmxError(
        'path_outside_workspace',
        `path_outside_workspace: arbitrary command override '${params.commandOverride}' is forbidden under Profile.restrictToCwd; use an allowlisted preset instead`,
        403,
        { command: params.commandOverride },
      )
    }
  }

  // Canonical containment check (defends against symlink escapes when node is online).
  if (scope.canonicalizePath !== undefined) {
    let canonRoot: string
    let canonTarget: string
    try {
      canonRoot = await scope.canonicalizePath(params.nodeId, normalizedRoot)
      canonTarget = await scope.canonicalizePath(params.nodeId, normalizedTarget)
    } catch (err) {
      throw new HelmxError(
        'path_outside_workspace',
        `path_outside_workspace: failed to verify canonical containment for '${params.cwd}': ${err instanceof Error ? err.message : String(err)}`,
        403,
        { cwd: params.cwd },
      )
    }
    if (!isEqualOrInsideDirectory(canonTarget, canonRoot, shape)) {
      throw new HelmxError(
        'path_outside_workspace',
        `path_outside_workspace: '${params.cwd}' canonically resolves to '${canonTarget}', outside conversation cwd (${canonRoot})`,
        403,
        { cwd: params.cwd, canonicalTarget: canonTarget, canonicalRoot: canonRoot },
      )
    }
  }
}

/**
 * Enforce `Profile.restrictToCwd` on target-scoped actions (`read`, `send`,
 * `wait`, `restart`, `rename`, `close`).
 */
export function assertTerminalAccessAllowedByScope(
  scope: TerminalScopeGuardContext | undefined,
  terminal: Pick<TerminalSession, 'id' | 'nodeId' | 'cwd'>,
): void {
  if (scope === undefined || !scope.restricted) return
  if (!scope.conversationNodeId || !scope.conversationCwd) {
    throw new HelmxError(
      'path_outside_workspace',
      'path_outside_workspace: restricted profile requires conversation nodeId and cwd',
      403,
    )
  }
  if (terminal.nodeId !== scope.conversationNodeId) {
    throw new HelmxError(
      'path_outside_workspace',
      `path_outside_workspace: terminal '${terminal.id}' belongs to node '${terminal.nodeId}', outside conversation node '${scope.conversationNodeId}'`,
      403,
      { id: terminal.id, nodeId: terminal.nodeId },
    )
  }
  assertLexicalDirectoryContainment(
    terminal.cwd,
    scope.conversationCwd,
    scope.platform ?? 'posix',
  )
}

/** Filter terminal lists to entries permitted under `Profile.restrictToCwd`. */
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
