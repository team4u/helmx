/** Pure Profile DTO boundary validator shared by ProfileService, HTTP routes, and plugins. */
import { PROFILE_STARTERS_MAX_ITEMS, type Profile, type ProfileStarterPrompt } from './assets.js'
import { MODEL_THINKING_LEVELS } from './conversation.js'
import { validateProfileResources } from './resources.js'
import { validatePromptItemFields } from './prompt-fields-validation.js'
import { assertSkillId } from './skill-contract.js'
import { isJsonObject, isValidProfileId } from './utils.js'

/** Bootstrapped personal assistant profile. A profile never identifies a message recipient. */
export const DEFAULT_PROFILE_ID = 'assistant'

const THINKING_LEVELS: ReadonlySet<string> = new Set(MODEL_THINKING_LEVELS)
const ALLOWED_STARTER_KEYS = new Set(['label', 'prompt', 'pinToEmpty', 'autoSend', 'model', 'thinkingLevel', 'modelScope'])
const ALLOWED_PROFILE_KEYS = new Set([
  'id', 'name', 'model', 'thinkingLevel', 'nodeId', 'cwd',
  'tags', 'skills', 'starters', 'resources', 'managedByPlugin', 'restrictToCwd', 'system',
])

export interface ProfileValidationOptions {
  /** Optional subject prefix (e.g. `profile 'foo' `) prepended to error messages. */
  prefix?: string
  /** Error sink; defaults to throwing a plain `Error`. */
  fail?: (message: string) => never
}

const defaultFail = (message: string): never => {
  throw new Error(message)
}

function validateProfileStarter(item: unknown, at: string, fail: (message: string) => never): ProfileStarterPrompt {
  if (!isJsonObject(item)) fail(`${at} must be { label, prompt, pinToEmpty?, autoSend?, model?, thinkingLevel?, modelScope? } object`)
  const obj = item as Record<string, unknown>
  if (Object.keys(obj).some((key) => !ALLOWED_STARTER_KEYS.has(key))) {
    fail(`${at} may only accept label, prompt, pinToEmpty, autoSend, model, thinkingLevel, and modelScope fields`)
  }
  const fields = validatePromptItemFields(obj, `${at}.`, fail, ' (preserves original text without truncation)')
  const starter: ProfileStarterPrompt = { ...fields }
  if (obj['pinToEmpty'] !== undefined) {
    if (typeof obj['pinToEmpty'] !== 'boolean') fail(`${at}.pinToEmpty must be a boolean`)
    starter.pinToEmpty = obj['pinToEmpty']
  }
  return starter
}

/** Shared Profile starters validation (used by ProfileService and normalizeProfileBody). */
export function validateProfileStarters(raw: unknown, opts: ProfileValidationOptions = {}): ProfileStarterPrompt[] {
  const prefix = opts.prefix ?? ''
  const fail = opts.fail ?? defaultFail
  if (!Array.isArray(raw)) fail(`${prefix}starters must be an array of { label, prompt } objects`)
  const items = raw as unknown[]
  if (items.length > PROFILE_STARTERS_MAX_ITEMS) fail(`${prefix}starters at most ${PROFILE_STARTERS_MAX_ITEMS} items`)
  return items.map((item, index) => validateProfileStarter(item, `${prefix}starters[${index}]`, fail))
}

/** Validate Profile input at the boundary (create/update) and return the normalized persistable shape. */
export function validateProfileInput(input: unknown): Profile {
  if (!isJsonObject(input)) throw new Error('profile must be an object')
  const id = input['id']
  if (typeof id !== 'string' || !isValidProfileId(id)) {
    throw new Error(`illegal profile id: ${String(id)} (only allows a-z 0-9 and hyphen)`)
  }
  const prefix = `profile '${id}' `
  for (const key of Object.keys(input)) {
    if (!ALLOWED_PROFILE_KEYS.has(key)) throw new Error(`${prefix}contains unknown field '${key}'`)
  }
  const profile: Profile = { id }
  const optStr = (key: string, check: (v: string) => boolean, msg: string): string | undefined => {
    const val = input[key]
    if (val === undefined) return undefined
    if (typeof val !== 'string' || !check(val)) throw new Error(`${prefix}${msg}`)
    return val
  }
  const name = optStr('name', (v) => v.trim() !== '', 'name cannot be empty')
  if (name !== undefined) profile.name = name
  const model = optStr('model', () => true, 'model must be a string')
  if (model !== undefined) profile.model = model
  const thinkingLevel = optStr('thinkingLevel', (v) => THINKING_LEVELS.has(v), `thinkingLevel is invalid (valid values: ${[...THINKING_LEVELS].join(' | ')})`)
  if (thinkingLevel !== undefined) profile.thinkingLevel = thinkingLevel
  const nodeId = optStr('nodeId', (v) => v !== '', 'nodeId must be a non-empty string when present (compute node ID)')
  if (nodeId !== undefined) profile.nodeId = nodeId
  const cwd = optStr('cwd', (v) => v !== '', 'cwd must be a non-empty string when present (target platform absolute path)')
  if (cwd !== undefined) profile.cwd = cwd

  if (input['resources'] !== undefined) profile.resources = validateProfileResources(input['resources'])
  if (input['tags'] !== undefined) {
    if (!Array.isArray(input['tags']) || input['tags'].some((t) => typeof t !== 'string')) {
      throw new Error(`${prefix}tags must be a string array`)
    }
    profile.tags = [...input['tags']] as string[]
  }
  if (input['skills'] !== undefined) {
    if (!Array.isArray(input['skills']) || input['skills'].some((s) => typeof s !== 'string')) {
      throw new Error(`${prefix}skills must be a string array (skill ID allowlist; defaults to all enabled, empty array disables all)`)
    }
    const deduped: string[] = []
    for (const skillId of input['skills'] as string[]) {
      assertSkillId(skillId)
      if (!deduped.includes(skillId)) deduped.push(skillId)
    }
    profile.skills = deduped
  }
  if (input['starters'] !== undefined) profile.starters = validateProfileStarters(input['starters'], { prefix })
  const managedByPlugin = optStr('managedByPlugin', (v) => v.trim() !== '', 'managedByPlugin must be a non-empty string when present (owning plugin ID)')
  if (managedByPlugin !== undefined) profile.managedByPlugin = managedByPlugin
  if (input['restrictToCwd'] !== undefined) {
    if (typeof input['restrictToCwd'] !== 'boolean') {
      throw new Error(`${prefix}restrictToCwd must be a boolean when present (cwd guardrail for file tools, defaults to false)`)
    }
    profile.restrictToCwd = input['restrictToCwd']
  }
  return profile
}
