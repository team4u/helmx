/**
 * Profile contract validation: the single boundary validator shared by the platform
 * `ProfileService` (persisting `profiles/<id>/profile.json`), the Hub HTTP body parser, and the
 * companion Skill Kit importer. Pure functions over the `Profile` DTO — no filesystem access.
 */
import {
  MODEL_REF_PATTERN,
  PROFILE_STARTERS_MAX_ITEMS,
  PROFILE_STARTER_LABEL_MAX_LENGTH,
  PROFILE_STARTER_PROMPT_MAX_LENGTH,
  PROMPT_MODEL_SCOPES,
  type Profile,
  type ProfileStarterPrompt,
  type PromptModelScope,
} from './assets.js'
import { MODEL_THINKING_LEVELS } from './conversation.js'
import { assertSkillId } from './skill-contract.js'
import { hasTemplateSlots } from './template-slots.js'
import { codePointLength, isJsonObject, isValidProfileId } from './utils.js'

/** Resident default Profile id: the `#1` host assistant, trigger routing target, and bootstrapped profile. */
export const DEFAULT_PROFILE_ID = 'assistant'

/** Valid thinking levels: the single `MODEL_THINKING_LEVELS` contract shared with templates and conversations. */
const THINKING_LEVELS: ReadonlySet<string> = new Set(MODEL_THINKING_LEVELS)

const MODEL_SCOPE_SET = new Set<string>(PROMPT_MODEL_SCOPES)
const ALLOWED_STARTER_KEYS = new Set(['label', 'prompt', 'pinToEmpty', 'autoSend', 'model', 'thinkingLevel', 'modelScope'])

const ALLOWED_PROFILE_KEYS = new Set([
  'id',
  'name',
  'model',
  'thinkingLevel',
  'nodeId',
  'cwd',
  'tags',
  'skills',
  'starters',
  'managedByPlugin',
  'restrictToCwd',
  'system',
])

export interface ProfileValidationOptions {
  /** Optional subject prefix (e.g. `profile 'foo' `) prepended to error messages. */
  prefix?: string
  /** Error sink; defaults to throwing a plain `Error` (HTTP boundary supplies `ValidationError`). */
  fail?: (message: string) => never
}

const defaultFail = (message: string): never => {
  throw new Error(message)
}

/** Validate a single starter prompt at the boundary: label is normalized by trimming, prompt preserves original text;
 * unknown fields are rejected (starters are user-editable data; silently dropping fields causes data loss in UI saves). */
function validateProfileStarter(item: unknown, at: string, fail: (message: string) => never): ProfileStarterPrompt {
  if (!isJsonObject(item)) fail(`${at} must be { label, prompt, pinToEmpty?, autoSend?, model?, thinkingLevel?, modelScope? } object`)
  const obj = item as Record<string, unknown>
  const label = obj['label']
  const prompt = obj['prompt']
  if (Object.keys(obj).some((key) => !ALLOWED_STARTER_KEYS.has(key))) {
    fail(`${at} may only accept label, prompt, pinToEmpty, autoSend, model, thinkingLevel, and modelScope fields`)
  }
  if (typeof label !== 'string') fail(`${at}.label must be a string`)
  const normalizedLabel = (label as string).trim()
  if (codePointLength(normalizedLabel) === 0) fail(`${at}.label cannot be empty after trimming`)
  if (codePointLength(normalizedLabel) > PROFILE_STARTER_LABEL_MAX_LENGTH) {
    fail(`${at}.label at most ${PROFILE_STARTER_LABEL_MAX_LENGTH} Unicode code points`)
  }
  if (typeof prompt !== 'string') fail(`${at}.prompt must be a string`)
  const promptText = prompt as string
  if (promptText.trim() === '') fail(`${at}.prompt cannot be pure whitespace`)
  if (codePointLength(promptText) > PROFILE_STARTER_PROMPT_MAX_LENGTH) {
    fail(`${at}.prompt at most ${PROFILE_STARTER_PROMPT_MAX_LENGTH} Unicode code points (preserves original text without truncation)`)
  }
  const starter: ProfileStarterPrompt = { label: normalizedLabel, prompt: promptText }
  const pinToEmpty = obj['pinToEmpty']
  if (pinToEmpty !== undefined) {
    if (typeof pinToEmpty !== 'boolean') fail(`${at}.pinToEmpty must be a boolean`)
    starter.pinToEmpty = pinToEmpty
  }
  const autoSend = obj['autoSend']
  if (autoSend !== undefined) {
    if (typeof autoSend !== 'boolean') fail(`${at}.autoSend must be a boolean`)
    if (autoSend) {
      if (hasTemplateSlots(promptText)) {
        fail(`${at}.autoSend cannot be enabled when prompt contains template slots`)
      }
      starter.autoSend = true
    }
  }
  const model = obj['model']
  if (model !== undefined) {
    if (typeof model !== 'string') fail(`${at}.model must be a string`)
    const modelStr = model as string
    if (modelStr !== '') {
      if (!MODEL_REF_PATTERN.test(modelStr)) {
        fail(`${at}.model must be in provider/model format or an empty string`)
      }
      starter.model = modelStr
    }
  }
  const thinkingLevel = obj['thinkingLevel']
  if (thinkingLevel !== undefined) {
    if (typeof thinkingLevel !== 'string') fail(`${at}.thinkingLevel must be a string`)
    const levelStr = thinkingLevel as string
    if (levelStr !== '') {
      if (!THINKING_LEVELS.has(levelStr)) {
        fail(`${at}.thinkingLevel is invalid (valid values: ${[...THINKING_LEVELS].join(' | ')})`)
      }
      starter.thinkingLevel = levelStr
    }
  }
  const modelScope = obj['modelScope']
  if (modelScope !== undefined) {
    if (typeof modelScope !== 'string') fail(`${at}.modelScope must be a string`)
    const scopeStr = modelScope as string
    if (scopeStr !== '') {
      if (!MODEL_SCOPE_SET.has(scopeStr)) {
        fail(`${at}.modelScope is invalid (valid values: ${PROMPT_MODEL_SCOPES.join(' | ')})`)
      }
      if (starter.model === undefined && starter.thinkingLevel === undefined) {
        fail(`${at}.modelScope requires model or thinkingLevel`)
      }
      starter.modelScope = scopeStr as PromptModelScope
    }
  }
  return starter
}

/** Shared Profile starters validation (used by both the platform ProfileService and HTTP parseProfileBody). */
export function validateProfileStarters(raw: unknown, opts: ProfileValidationOptions = {}): ProfileStarterPrompt[] {
  const prefix = opts.prefix ?? ''
  const fail = opts.fail ?? defaultFail
  if (!Array.isArray(raw)) {
    fail(`${prefix}starters must be an array of { label, prompt } objects`)
  }
  const items = raw as unknown[]
  if (items.length > PROFILE_STARTERS_MAX_ITEMS) {
    fail(`${prefix}starters at most ${PROFILE_STARTERS_MAX_ITEMS} items`)
  }
  return items.map((item, index) => validateProfileStarter(item, `${prefix}starters[${index}]`, fail))
}

/** Validate Profile input at the boundary (shared by create/update); returns the normalized persistable shape. */
export function validateProfileInput(input: unknown): Profile {
  if (!isJsonObject(input)) throw new Error('profile must be an object')
  const id = input['id']
  if (typeof id !== 'string' || !isValidProfileId(id)) {
    throw new Error(`illegal profile id: ${String(id)} (only allows a-z 0-9 and hyphen)`)
  }
  const prefix = `profile '${id}' `
  for (const key of Object.keys(input)) {
    if (!ALLOWED_PROFILE_KEYS.has(key)) {
      throw new Error(`${prefix}contains unknown field '${key}'`)
    }
  }
  const profile: Profile = { id }
  const name = input['name']
  if (name !== undefined) {
    if (typeof name !== 'string' || name.trim() === '') {
      throw new Error(`${prefix}name cannot be empty`)
    }
    profile.name = name
  }
  const model = input['model']
  if (model !== undefined) {
    if (typeof model !== 'string') throw new Error(`${prefix}model must be a string`)
    profile.model = model
  }
  const thinkingLevel = input['thinkingLevel']
  if (thinkingLevel !== undefined) {
    if (typeof thinkingLevel !== 'string' || !THINKING_LEVELS.has(thinkingLevel)) {
      throw new Error(`${prefix}thinkingLevel is invalid (valid values: ${[...THINKING_LEVELS].join(' | ')})`)
    }
    profile.thinkingLevel = thinkingLevel
  }
  const nodeId = input['nodeId']
  if (nodeId !== undefined) {
    if (typeof nodeId !== 'string' || nodeId === '') {
      throw new Error(`${prefix}nodeId must be a non-empty string when present (compute node ID)`)
    }
    profile.nodeId = nodeId
  }
  const cwd = input['cwd']
  if (cwd !== undefined) {
    if (typeof cwd !== 'string' || cwd === '') {
      throw new Error(`${prefix}cwd must be a non-empty string when present (target platform absolute path)`)
    }
    profile.cwd = cwd
  }
  const tags = input['tags']
  if (tags !== undefined) {
    if (!Array.isArray(tags) || tags.some((t) => typeof t !== 'string')) {
      throw new Error(`${prefix}tags must be a string array`)
    }
    profile.tags = [...tags] as string[]
  }
  // Skill allowlist: elements must be valid skill IDs; duplicates are deduplicated before persisting ([] is preserved
  // to disable all skills). Saving not-yet-installed IDs is permitted since skill directories are runtime state;
  // runtime checks availability uniformly via isSkillAvailable.
  const skills = input['skills']
  if (skills !== undefined) {
    if (!Array.isArray(skills) || skills.some((s) => typeof s !== 'string')) {
      throw new Error(`${prefix}skills must be a string array (skill ID allowlist; defaults to all enabled, empty array disables all)`)
    }
    const deduped: string[] = []
    for (const skillId of skills) {
      assertSkillId(skillId)
      if (!deduped.includes(skillId)) deduped.push(skillId)
    }
    profile.skills = deduped
  }
  // Profile prompt templates (starters): up to 20 items; label is trimmed, non-empty, and <=24 code points (persisted trimmed);
  // prompt must not be pure whitespace and preserves original text (<=4000 code points, never truncated).
  // An empty array [] is explicitly persisted (meaning "cleared custom starters"); omitted leaves field unset.
  const starters = input['starters']
  if (starters !== undefined) {
    profile.starters = validateProfileStarters(starters, { prefix })
  }
  const managedByPlugin = input['managedByPlugin']
  if (managedByPlugin !== undefined) {
    if (typeof managedByPlugin !== 'string' || managedByPlugin.trim() === '') {
      throw new Error(`${prefix}managedByPlugin must be a non-empty string when present (owning plugin ID)`)
    }
    profile.managedByPlugin = managedByPlugin
  }
  const restrictToCwd = input['restrictToCwd']
  if (restrictToCwd !== undefined) {
    if (typeof restrictToCwd !== 'boolean') {
      throw new Error(`${prefix}restrictToCwd must be a boolean when present (cwd guardrail for file tools, defaults to false)`)
    }
    profile.restrictToCwd = restrictToCwd
  }
  return profile
}
