/**
 * Pure prompt-template slot parser, formatter, range locator, and session helpers
 * (zero React / DOM / Node dependencies — safe across server, CLI, and browser).
 *
 * Supported compact slot syntaxes:
 * - `{{name}}`: required text slot;
 * - `{{name=default}}`: text slot pre-filled with `default` (editable / clearable; not blocking);
 * - `{{name:opt1|opt2|...}}`: single-select enum slot (at least 2 distinct non-empty options;
 *   defaults to the first option);
 * - `{{name?}}`: optional text slot (empty string when blank; never blocks submit);
 * - `{{name@directory}}`, `{{name@file}}`, `{{name@model}}`, `{{name@node}}`, `{{name@profile}}`:
 *   typed semantic schema controls (composable with `?` and `=default`, e.g. `{{dir@directory?}}`,
 *   `{{reviewer@model=tier/reviewer}}`; unknown `@format` suffixes stay verbatim as plain text).
 *
 * Anti-false-positive guards:
 * - ignores `${{...}}` (e.g. GitHub Actions expressions);
 * - ignores triple/nested braces (`{{{...}}}`, `{{a{b}}}`);
 * - ignores tokens with leading/trailing whitespace (`{{ .Values }}`, Go/Helm/Mustache);
 * - ignores tokens containing newlines, unknown `@format`, or invalid delimiter shapes (`{{name:single}}`).
 */

export type TemplateSlotKind = 'required' | 'default' | 'enum' | 'optional'

export const TEMPLATE_SLOT_FORMATS = ['directory', 'file', 'model', 'node', 'profile'] as const
export type TemplateSlotFormat = (typeof TEMPLATE_SLOT_FORMATS)[number]

const TEMPLATE_SLOT_FORMAT_SET: ReadonlySet<string> = new Set(TEMPLATE_SLOT_FORMATS)

export interface TemplateSlotSpec {
  /** Unique slot variable name (shared key across duplicate occurrences). */
  readonly name: string
  readonly kind: TemplateSlotKind
  /** Optional typed control format (`@directory` / `@file` / `@model` / `@node` / `@profile`). */
  readonly format?: TemplateSlotFormat
  /** True only for `{{name}}` / `{{name@format}}` slots without `=`, `:`, or `?`. */
  readonly required: boolean
  /** Initial value: `default` for `=`, first option for `:`, empty string otherwise. */
  readonly defaultValue: string
  /** Non-empty deduplicated options for `enum` slots (length >= 2); absent otherwise. */
  readonly options?: ReadonlyArray<string>
  /** True when at least one occurrence stands alone on its own line. */
  readonly multiline: boolean
}

export interface TemplateTextSegment {
  readonly kind: 'text'
  readonly text: string
}

export interface TemplateSlotSegment {
  readonly kind: 'slot'
  readonly name: string
  /** Zero-based index among slot occurrences in template order (for Tab cycling and focus refs). */
  readonly occurrenceIndex: number
  /** True when this specific occurrence stands alone on its own line. */
  readonly multiline: boolean
  /** Original raw `{{...}}` token text. */
  readonly raw: string
}

export type TemplateSegment = TemplateTextSegment | TemplateSlotSegment

export interface ParsedPromptTemplate {
  readonly raw: string
  readonly segments: ReadonlyArray<TemplateSegment>
  readonly slots: ReadonlyArray<TemplateSlotSpec>
  readonly slotByName: Readonly<Record<string, TemplateSlotSpec>>
  readonly occurrenceCount: number
  readonly hasSlots: boolean
}

/** Serializable template-filling state stored in standby and active conversation drafts. */
export interface TemplateSessionState {
  readonly template: string
  readonly values: Readonly<Record<string, string>>
}

/** Exact UTF-16 character range and parsed metadata for a valid `{{...}}` token occurrence. */
export interface TemplateSlotOccurrence {
  readonly from: number
  readonly to: number
  readonly raw: string
  readonly name: string
  readonly kind: TemplateSlotKind
  readonly format?: TemplateSlotFormat
  readonly defaultValue: string
  readonly options?: ReadonlyArray<string>
}

/** Input descriptor for `formatTemplateSlotToken`. */
export interface TemplateSlotTokenInput {
  readonly name: string
  readonly kind: TemplateSlotKind
  readonly format?: TemplateSlotFormat
  readonly defaultValue?: string
  readonly options?: ReadonlyArray<string>
}

const COMPACT_SLOT_REGEX = /\{\{([^{}\r\n]+)\}\}/g
const FORBIDDEN_SLOT_NAMES = new Set(['__proto__', 'constructor', 'prototype'])

interface ParsedToken {
  name: string
  kind: TemplateSlotKind
  format?: TemplateSlotFormat
  required: boolean
  defaultValue: string
  options?: string[]
}

function isValidSlotName(name: string): boolean {
  if (name.length === 0) return false
  if (name !== name.trim()) return false
  if (FORBIDDEN_SLOT_NAMES.has(name)) return false
  if (/[?:=@{}\r\n]/.test(name)) return false
  return true
}

function parseSlotNameAndFormat(head: string): { name: string; format?: TemplateSlotFormat } | null {
  const atIdx = head.indexOf('@')
  if (atIdx === -1) {
    return isValidSlotName(head) ? { name: head } : null
  }
  const name = head.slice(0, atIdx)
  const rawFormat = head.slice(atIdx + 1)
  if (!isValidSlotName(name)) return null
  if (!TEMPLATE_SLOT_FORMAT_SET.has(rawFormat)) return null
  return { name, format: rawFormat as TemplateSlotFormat }
}

function parseSlotInner(inner: string): ParsedToken | null {
  if (inner.length === 0 || /^\s|\s$/.test(inner)) return null

  const eqIdx = inner.indexOf('=')
  const colonIdx = inner.indexOf(':')

  if (colonIdx !== -1 && (eqIdx === -1 || colonIdx < eqIdx)) {
    const name = inner.slice(0, colonIdx)
    if (!isValidSlotName(name)) return null
    const rawOptions = inner.slice(colonIdx + 1)
    const seen = new Set<string>()
    const options: string[] = []
    for (const part of rawOptions.split('|')) {
      const opt = part.trim()
      if (opt === '' || seen.has(opt)) continue
      seen.add(opt)
      options.push(opt)
    }
    if (options.length < 2) return null
    return {
      name,
      kind: 'enum',
      required: false,
      defaultValue: options[0]!,
      options,
    }
  }

  if (eqIdx !== -1 && (colonIdx === -1 || eqIdx < colonIdx)) {
    const head = inner.slice(0, eqIdx)
    const defaultValue = inner.slice(eqIdx + 1)
    if (defaultValue.startsWith('=')) return null
    const parsedHead = parseSlotNameAndFormat(head)
    if (parsedHead === null) return null
    return {
      name: parsedHead.name,
      ...(parsedHead.format !== undefined ? { format: parsedHead.format } : {}),
      kind: 'default',
      required: false,
      defaultValue,
    }
  }

  if (inner.endsWith('?')) {
    const parsedHead = parseSlotNameAndFormat(inner.slice(0, -1))
    if (parsedHead === null) return null
    return {
      name: parsedHead.name,
      ...(parsedHead.format !== undefined ? { format: parsedHead.format } : {}),
      kind: 'optional',
      required: false,
      defaultValue: '',
    }
  }

  const parsedHead = parseSlotNameAndFormat(inner)
  if (parsedHead === null) return null
  return {
    name: parsedHead.name,
    ...(parsedHead.format !== undefined ? { format: parsedHead.format } : {}),
    kind: 'required',
    required: true,
    defaultValue: '',
  }
}

function isStandaloneOnLine(raw: string, start: number, end: number): boolean {
  let left = start - 1
  while (left >= 0 && (raw[left] === ' ' || raw[left] === '\t')) left -= 1
  const atLineStart = left < 0 || raw[left] === '\n'

  let right = end
  while (right < raw.length && (raw[right] === ' ' || raw[right] === '\t')) right += 1
  const atLineEnd = right >= raw.length || raw[right] === '\n' || raw[right] === '\r'

  return atLineStart && atLineEnd
}

function pushTextSegment(segments: TemplateSegment[], text: string): void {
  if (text === '') return
  const prev = segments[segments.length - 1]
  if (prev !== undefined && prev.kind === 'text') {
    segments[segments.length - 1] = { kind: 'text', text: prev.text + text }
    return
  }
  segments.push({ kind: 'text', text })
}

/**
 * Locate exact `[from, to)` character ranges of all valid `{{...}}` template slot
 * occurrences in `raw` (sharing the exact anti-false-positive rules of `parsePromptTemplate`).
 */
export function findTemplateSlotOccurrences(raw: string): ReadonlyArray<TemplateSlotOccurrence> {
  if (!raw.includes('{{')) return []

  const occurrences: TemplateSlotOccurrence[] = []
  COMPACT_SLOT_REGEX.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = COMPACT_SLOT_REGEX.exec(raw)) !== null) {
    const start = match.index
    const tokenRaw = match[0]
    const inner = match[1]!
    const end = start + tokenRaw.length

    const precededByDollar = start > 0 && raw[start - 1] === '$'
    const touchesExtraBrace = (start > 0 && raw[start - 1] === '{') || (end < raw.length && raw[end] === '}')
    const parsedToken = !precededByDollar && !touchesExtraBrace ? parseSlotInner(inner) : null
    if (parsedToken === null) continue

    occurrences.push({
      from: start,
      to: end,
      raw: tokenRaw,
      name: parsedToken.name,
      kind: parsedToken.kind,
      ...(parsedToken.format !== undefined ? { format: parsedToken.format } : {}),
      defaultValue: parsedToken.defaultValue,
      ...(parsedToken.options !== undefined ? { options: [...parsedToken.options] } : {}),
    })
  }
  return occurrences
}

/**
 * Validate `spec` and build a canonical `{{...}}` slot token string, returning `null`
 * if the name, format, options, or default value cannot form a valid slot token.
 */
export function formatTemplateSlotToken(spec: TemplateSlotTokenInput): string | null {
  if (!isValidSlotName(spec.name)) return null
  if (spec.format !== undefined && !TEMPLATE_SLOT_FORMAT_SET.has(spec.format)) {
    return null
  }

  let candidate: string
  switch (spec.kind) {
    case 'required': {
      const head = spec.format !== undefined ? `${spec.name}@${spec.format}` : spec.name
      candidate = `{{${head}}}`
      break
    }
    case 'optional': {
      const head = spec.format !== undefined ? `${spec.name}@${spec.format}` : spec.name
      candidate = `{{${head}?}}`
      break
    }
    case 'default': {
      const head = spec.format !== undefined ? `${spec.name}@${spec.format}` : spec.name
      const defaultValue = spec.defaultValue ?? ''
      if (defaultValue.startsWith('=') || /[{}\r\n]/.test(defaultValue) || /\s$/.test(defaultValue)) {
        return null
      }
      candidate = `{{${head}=${defaultValue}}}`
      break
    }
    case 'enum': {
      if (spec.format !== undefined) return null
      if (!Array.isArray(spec.options)) return null
      const seen = new Set<string>()
      const cleaned: string[] = []
      for (const rawOpt of spec.options) {
        if (typeof rawOpt !== 'string') return null
        const trimmed = rawOpt.trim()
        if (trimmed === '' || seen.has(trimmed)) continue
        if (/[{}|\r\n]/.test(trimmed)) return null
        seen.add(trimmed)
        cleaned.push(trimmed)
      }
      if (cleaned.length < 2) return null
      candidate = `{{${spec.name}:${cleaned.join('|')}}}`
      break
    }
    default:
      return null
  }

  const verified = findTemplateSlotOccurrences(candidate)
  if (
    verified.length !== 1 ||
    verified[0]!.from !== 0 ||
    verified[0]!.to !== candidate.length ||
    verified[0]!.name !== spec.name ||
    verified[0]!.kind !== spec.kind ||
    verified[0]!.format !== spec.format
  ) {
    return null
  }
  return candidate
}

/** Parse a starter prompt string into literal text segments, slot occurrences, and unique slot specs. */
export function parsePromptTemplate(raw: string): ParsedPromptTemplate {
  if (!raw.includes('{{')) {
    return {
      raw,
      segments: raw === '' ? [] : [{ kind: 'text', text: raw }],
      slots: [],
      slotByName: {},
      occurrenceCount: 0,
      hasSlots: false,
    }
  }

  const segments: TemplateSegment[] = []
  const mutableSlots = new Map<
    string,
    {
      name: string
      kind: TemplateSlotKind
      format?: TemplateSlotFormat
      required: boolean
      defaultValue: string
      options?: string[]
      multiline: boolean
    }
  >()
  const slotOrder: string[] = []
  let lastIndex = 0
  let occurrenceIndex = 0

  COMPACT_SLOT_REGEX.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = COMPACT_SLOT_REGEX.exec(raw)) !== null) {
    const start = match.index
    const tokenRaw = match[0]
    const inner = match[1]!
    const end = start + tokenRaw.length

    // Exclude GitHub Actions `${{...}}` and Mustache triple braces `{{{...}}}`.
    const precededByDollar = start > 0 && raw[start - 1] === '$'
    const touchesExtraBrace = (start > 0 && raw[start - 1] === '{') || (end < raw.length && raw[end] === '}')
    const parsedToken = !precededByDollar && !touchesExtraBrace ? parseSlotInner(inner) : null

    if (parsedToken === null) {
      pushTextSegment(segments, raw.slice(lastIndex, end))
      lastIndex = end
      continue
    }

    pushTextSegment(segments, raw.slice(lastIndex, start))
    const multiline = isStandaloneOnLine(raw, start, end)

    const existing = mutableSlots.get(parsedToken.name)
    if (existing === undefined) {
      mutableSlots.set(parsedToken.name, {
        name: parsedToken.name,
        kind: parsedToken.kind,
        ...(parsedToken.format !== undefined ? { format: parsedToken.format } : {}),
        required: parsedToken.required,
        defaultValue: parsedToken.defaultValue,
        ...(parsedToken.options !== undefined ? { options: parsedToken.options } : {}),
        multiline,
      })
      slotOrder.push(parsedToken.name)
    } else {
      // Preserve first explicit modifier; upgrade a plain earlier reference if a later one defines enum/default/format.
      if (existing.kind === 'required' && (parsedToken.kind === 'enum' || parsedToken.kind === 'default')) {
        existing.kind = parsedToken.kind
        existing.required = false
        existing.defaultValue = parsedToken.defaultValue
        if (parsedToken.options !== undefined) existing.options = parsedToken.options
      }
      if (existing.format === undefined && parsedToken.format !== undefined) {
        existing.format = parsedToken.format
      }
      if (multiline) existing.multiline = true
    }

    segments.push({
      kind: 'slot',
      name: parsedToken.name,
      occurrenceIndex,
      multiline,
      raw: tokenRaw,
    })
    occurrenceIndex += 1
    lastIndex = end
  }

  pushTextSegment(segments, raw.slice(lastIndex))

  const slots: TemplateSlotSpec[] = []
  const slotByName: Record<string, TemplateSlotSpec> = Object.create(null) as Record<string, TemplateSlotSpec>
  for (const name of slotOrder) {
    const entry = mutableSlots.get(name)!
    const spec: TemplateSlotSpec = {
      name: entry.name,
      kind: entry.kind,
      ...(entry.format !== undefined ? { format: entry.format } : {}),
      required: entry.required,
      defaultValue: entry.defaultValue,
      ...(entry.options !== undefined ? { options: [...entry.options] } : {}),
      multiline: entry.multiline,
    }
    slots.push(spec)
    slotByName[name] = spec
  }

  return {
    raw,
    segments,
    slots,
    slotByName,
    occurrenceCount: occurrenceIndex,
    hasSlots: slots.length > 0,
  }
}

/** Whether `raw` contains at least one valid interactive template slot. */
export function hasTemplateSlots(raw: string): boolean {
  if (!raw.includes('{{')) return false
  return parsePromptTemplate(raw).hasSlots
}

/** Build the initial slot value map (default values for `=` slots, first option for `:` slots, `''` otherwise). */
export function createInitialTemplateValues(parsed: ParsedPromptTemplate): Record<string, string> {
  const values: Record<string, string> = {}
  for (const slot of parsed.slots) {
    values[slot.name] = slot.defaultValue
  }
  return values
}

/** Render the plain prompt text derived from a parsed template and its current slot values. */
export function renderTemplateText(
  parsed: ParsedPromptTemplate,
  values: Readonly<Record<string, string>>,
): string {
  let out = ''
  for (const seg of parsed.segments) {
    if (seg.kind === 'text') {
      out += seg.text
    } else if (Object.hasOwn(values, seg.name)) {
      out += values[seg.name]!
    } else {
      out += parsed.slotByName[seg.name]?.defaultValue ?? ''
    }
  }
  return out
}

/** Render a raw template string or pre-parsed `ParsedPromptTemplate` with the given slot values. */
export function renderPromptTemplate(
  template: string | ParsedPromptTemplate,
  values: Readonly<Record<string, string>>,
): string {
  const parsed = typeof template === 'string' ? parsePromptTemplate(template) : template
  return renderTemplateText(parsed, values)
}

/** Return the first required slot whose current value is empty/whitespace, or null when ready to send. */
export function findFirstMissingRequiredSlot(
  parsed: ParsedPromptTemplate,
  values: Readonly<Record<string, string>>,
): TemplateSlotSpec | null {
  for (const slot of parsed.slots) {
    if (!slot.required) continue
    const val = Object.hasOwn(values, slot.name) ? values[slot.name]! : slot.defaultValue
    if (val.trim() === '') return slot
  }
  return null
}

/** Whether every slot still holds its initial default value (used by Esc to decide clear vs unwrap). */
export function isTemplateUntouched(
  parsed: ParsedPromptTemplate,
  values: Readonly<Record<string, string>>,
): boolean {
  for (const slot of parsed.slots) {
    const current = Object.hasOwn(values, slot.name) ? values[slot.name]! : slot.defaultValue
    if (current !== slot.defaultValue) return false
  }
  return true
}

/** Initialize a template session and its initial derived text from a starter prompt, or null when no valid slots exist. */
export function createTemplateSession(template: string): {
  parsed: ParsedPromptTemplate
  session: TemplateSessionState
  text: string
} | null {
  const parsed = parsePromptTemplate(template)
  if (!parsed.hasSlots) return null
  const values = createInitialTemplateValues(parsed)
  return {
    parsed,
    session: { template, values },
    text: renderTemplateText(parsed, values),
  }
}

/** Apply a single slot value update and derive the synchronized plain text. */
export function updateTemplateSessionValue(
  session: TemplateSessionState,
  name: string,
  value: string,
): {
  session: TemplateSessionState
  text: string
} {
  const parsed = parsePromptTemplate(session.template)
  const nextValues: Record<string, string> = { ...session.values, [name]: value }
  return {
    session: { template: session.template, values: nextValues },
    text: renderTemplateText(parsed, nextValues),
  }
}
