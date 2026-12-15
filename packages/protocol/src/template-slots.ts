/** Pure prompt-template slot parser, formatter, range locator, and session helpers (browser-safe). */
export type TemplateSlotKind = 'required' | 'default' | 'enum' | 'optional'
export const TEMPLATE_SLOT_FORMATS = ['directory', 'file', 'model', 'node', 'profile'] as const
export type TemplateSlotFormat = (typeof TEMPLATE_SLOT_FORMATS)[number]

const TEMPLATE_SLOT_FORMAT_SET: ReadonlySet<string> = new Set(TEMPLATE_SLOT_FORMATS)
const COMPACT_SLOT_REGEX = /\{\{([^{}\r\n]+)\}\}/g
const FORBIDDEN_SLOT_NAMES = new Set(['__proto__', 'constructor', 'prototype'])

export interface TemplateSlotSpec {
  readonly name: string
  readonly kind: TemplateSlotKind
  readonly format?: TemplateSlotFormat
  readonly required: boolean
  readonly defaultValue: string
  readonly options?: ReadonlyArray<string>
  readonly multiline: boolean
}

export interface TemplateTextSegment {
  readonly kind: 'text'
  readonly text: string
}

export interface TemplateSlotSegment {
  readonly kind: 'slot'
  readonly name: string
  readonly occurrenceIndex: number
  readonly multiline: boolean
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

export interface TemplateSessionState {
  readonly template: string
  readonly values: Readonly<Record<string, string>>
}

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

export interface TemplateSlotTokenInput {
  readonly name: string
  readonly kind: TemplateSlotKind
  readonly format?: TemplateSlotFormat
  readonly defaultValue?: string
  readonly options?: ReadonlyArray<string>
}

interface ParsedToken {
  name: string
  kind: TemplateSlotKind
  format?: TemplateSlotFormat
  required: boolean
  defaultValue: string
  options?: string[]
}

const isValidSlotName = (name: string): boolean =>
  name.length > 0 && name === name.trim() && !FORBIDDEN_SLOT_NAMES.has(name) && !/[?:=@{}\r\n]/.test(name)

function parseSlotNameAndFormat(head: string): { name: string; format?: TemplateSlotFormat } | null {
  const atIdx = head.indexOf('@')
  if (atIdx === -1) return isValidSlotName(head) ? { name: head } : null
  const name = head.slice(0, atIdx)
  const rawFormat = head.slice(atIdx + 1)
  return isValidSlotName(name) && TEMPLATE_SLOT_FORMAT_SET.has(rawFormat)
    ? { name, format: rawFormat as TemplateSlotFormat }
    : null
}

function parseSlotInner(inner: string): ParsedToken | null {
  if (inner.length === 0 || /^\s|\s$/.test(inner)) return null
  const eqIdx = inner.indexOf('=')
  const colonIdx = inner.indexOf(':')

  if (colonIdx !== -1 && (eqIdx === -1 || colonIdx < eqIdx)) {
    const name = inner.slice(0, colonIdx)
    if (!isValidSlotName(name)) return null
    const seen = new Set<string>()
    const options: string[] = []
    for (const part of inner.slice(colonIdx + 1).split('|')) {
      const opt = part.trim()
      if (opt !== '' && !seen.has(opt)) { seen.add(opt); options.push(opt) }
    }
    return options.length >= 2 ? { name, kind: 'enum', required: false, defaultValue: options[0]!, options } : null
  }
  if (eqIdx !== -1 && (colonIdx === -1 || eqIdx < colonIdx)) {
    const defaultValue = inner.slice(eqIdx + 1)
    if (defaultValue.startsWith('=')) return null
    const head = parseSlotNameAndFormat(inner.slice(0, eqIdx))
    return head ? { ...head, kind: 'default', required: false, defaultValue } : null
  }
  if (inner.endsWith('?')) {
    const head = parseSlotNameAndFormat(inner.slice(0, -1))
    return head ? { ...head, kind: 'optional', required: false, defaultValue: '' } : null
  }
  const head = parseSlotNameAndFormat(inner)
  return head ? { ...head, kind: 'required', required: true, defaultValue: '' } : null
}

function isStandaloneOnLine(raw: string, start: number, end: number): boolean {
  let l = start - 1
  while (l >= 0 && (raw[l] === ' ' || raw[l] === '\t')) l -= 1
  let r = end
  while (r < raw.length && (raw[r] === ' ' || raw[r] === '\t')) r += 1
  return (l < 0 || raw[l] === '\n') && (r >= raw.length || raw[r] === '\n' || raw[r] === '\r')
}

function pushTextSegment(segments: TemplateSegment[], text: string): void {
  if (text === '') return
  const prev = segments[segments.length - 1]
  if (prev?.kind === 'text') segments[segments.length - 1] = { kind: 'text', text: prev.text + text }
  else segments.push({ kind: 'text', text })
}

/** Locate exact `[from, to)` character ranges of all valid `{{...}}` slot occurrences in `raw`. */
export function findTemplateSlotOccurrences(raw: string): ReadonlyArray<TemplateSlotOccurrence> {
  if (!raw.includes('{{')) return []
  const occurrences: TemplateSlotOccurrence[] = []
  COMPACT_SLOT_REGEX.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = COMPACT_SLOT_REGEX.exec(raw)) !== null) {
    const start = match.index
    const tokenRaw = match[0]
    const end = start + tokenRaw.length
    const blocked =
      (start > 0 && (raw[start - 1] === '$' || raw[start - 1] === '{')) ||
      (end < raw.length && raw[end] === '}')
    const parsed = blocked ? null : parseSlotInner(match[1]!)
    if (!parsed) continue
    occurrences.push({
      from: start,
      to: end,
      raw: tokenRaw,
      name: parsed.name,
      kind: parsed.kind,
      ...(parsed.format !== undefined ? { format: parsed.format } : {}),
      defaultValue: parsed.defaultValue,
      ...(parsed.options !== undefined ? { options: [...parsed.options] } : {}),
    })
  }
  return occurrences
}

/** Validate `spec` and build a canonical `{{...}}` slot token string, or `null` if invalid. */
export function formatTemplateSlotToken(spec: TemplateSlotTokenInput): string | null {
  if (!isValidSlotName(spec.name)) return null
  if (spec.format !== undefined && !TEMPLATE_SLOT_FORMAT_SET.has(spec.format)) return null
  const head = spec.format !== undefined ? `${spec.name}@${spec.format}` : spec.name
  let candidate: string
  switch (spec.kind) {
    case 'required': candidate = `{{${head}}}`; break
    case 'optional': candidate = `{{${head}?}}`; break
    case 'default': {
      const def = spec.defaultValue ?? ''
      if (def.startsWith('=') || /[{}\r\n]/.test(def) || /\s$/.test(def)) return null
      candidate = `{{${head}=${def}}}`
      break
    }
    case 'enum': {
      if (spec.format !== undefined || !Array.isArray(spec.options)) return null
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
    default: return null
  }
  const verified = findTemplateSlotOccurrences(candidate)
  const hit = verified[0]
  return verified.length === 1 && hit && hit.from === 0 && hit.to === candidate.length && hit.name === spec.name && hit.kind === spec.kind && hit.format === spec.format
    ? candidate
    : null
}

/** Parse a starter/template prompt into literal text segments, slot occurrences, and unique slot specs. */
export function parsePromptTemplate(raw: string): ParsedPromptTemplate {
  const occurrences = findTemplateSlotOccurrences(raw)
  if (occurrences.length === 0) {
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
  const mutableSlots = new Map<string, ParsedToken & { multiline: boolean }>()
  const slotOrder: string[] = []
  let lastIndex = 0

  for (let i = 0; i < occurrences.length; i += 1) {
    const occ = occurrences[i]!
    pushTextSegment(segments, raw.slice(lastIndex, occ.from))
    const multiline = isStandaloneOnLine(raw, occ.from, occ.to)
    const existing = mutableSlots.get(occ.name)
    if (!existing) {
      mutableSlots.set(occ.name, {
        name: occ.name,
        kind: occ.kind,
        ...(occ.format !== undefined ? { format: occ.format } : {}),
        required: occ.kind === 'required',
        defaultValue: occ.defaultValue,
        ...(occ.options !== undefined ? { options: [...occ.options] } : {}),
        multiline,
      })
      slotOrder.push(occ.name)
    } else {
      if (existing.kind === 'required' && (occ.kind === 'enum' || occ.kind === 'default')) {
        existing.kind = occ.kind
        existing.required = false
        existing.defaultValue = occ.defaultValue
        if (occ.options !== undefined) existing.options = [...occ.options]
      }
      if (existing.format === undefined && occ.format !== undefined) existing.format = occ.format
      if (multiline) existing.multiline = true
    }
    segments.push({ kind: 'slot', name: occ.name, occurrenceIndex: i, multiline, raw: occ.raw })
    lastIndex = occ.to
  }
  pushTextSegment(segments, raw.slice(lastIndex))

  const slots: TemplateSlotSpec[] = []
  const slotByName: Record<string, TemplateSlotSpec> = Object.create(null) as Record<string, TemplateSlotSpec>
  for (const name of slotOrder) {
    const e = mutableSlots.get(name)!
    const spec: TemplateSlotSpec = {
      name: e.name,
      kind: e.kind,
      ...(e.format !== undefined ? { format: e.format } : {}),
      required: e.required,
      defaultValue: e.defaultValue,
      ...(e.options !== undefined ? { options: [...e.options] } : {}),
      multiline: e.multiline,
    }
    slots.push(spec)
    slotByName[name] = spec
  }
  return { raw, segments, slots, slotByName, occurrenceCount: occurrences.length, hasSlots: slots.length > 0 }
}

export const hasTemplateSlots = (raw: string): boolean => findTemplateSlotOccurrences(raw).length > 0

export function createInitialTemplateValues(parsed: ParsedPromptTemplate): Record<string, string> {
  const values: Record<string, string> = {}
  for (const slot of parsed.slots) values[slot.name] = slot.defaultValue
  return values
}

export function renderTemplateText(parsed: ParsedPromptTemplate, values: Readonly<Record<string, string>>): string {
  let out = ''
  for (const seg of parsed.segments) {
    out += seg.kind === 'text' ? seg.text : Object.hasOwn(values, seg.name) ? values[seg.name]! : (parsed.slotByName[seg.name]?.defaultValue ?? '')
  }
  return out
}

export const renderPromptTemplate = (template: string | ParsedPromptTemplate, values: Readonly<Record<string, string>>): string =>
  renderTemplateText(typeof template === 'string' ? parsePromptTemplate(template) : template, values)

export function findFirstMissingRequiredSlot(parsed: ParsedPromptTemplate, values: Readonly<Record<string, string>>): TemplateSlotSpec | null {
  for (const slot of parsed.slots) {
    if (!slot.required) continue
    if ((Object.hasOwn(values, slot.name) ? values[slot.name]! : slot.defaultValue).trim() === '') return slot
  }
  return null
}

export function isTemplateUntouched(parsed: ParsedPromptTemplate, values: Readonly<Record<string, string>>): boolean {
  return parsed.slots.every((s) => (Object.hasOwn(values, s.name) ? values[s.name]! : s.defaultValue) === s.defaultValue)
}

export function createTemplateSession(template: string): { parsed: ParsedPromptTemplate; session: TemplateSessionState; text: string } | null {
  const parsed = parsePromptTemplate(template)
  if (!parsed.hasSlots) return null
  const values = createInitialTemplateValues(parsed)
  return { parsed, session: { template, values }, text: renderTemplateText(parsed, values) }
}

export function updateTemplateSessionValue(
  session: TemplateSessionState,
  name: string,
  value: string,
): { session: TemplateSessionState; text: string } {
  const parsed = parsePromptTemplate(session.template)
  const nextValues: Record<string, string> = { ...session.values, [name]: value }
  return { session: { template: session.template, values: nextValues }, text: renderTemplateText(parsed, nextValues) }
}
