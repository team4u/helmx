/**
 * Pure model, bilingual copy defaults, and `@helmx/protocol/browser` template-slot
 * re-exports backing `<TemplateSlotComposer />` (zero React/DOM; safe for `/pure`).
 */
import type { HelmxLocale, TemplateSlotFormat } from '@helmx/protocol/browser'
import { createScopedCopy, formatCopyTemplate, type ScopedCopyStrings } from '../internal/scoped-copy.js'
import type { SchemaFieldControlCopyOverride, SchemaFieldSpec } from './schema-field-model.js'

export {
  TEMPLATE_SLOT_FORMATS, createInitialTemplateValues, createTemplateSession, findFirstMissingRequiredSlot,
  findTemplateSlotOccurrences, formatTemplateSlotToken, hasTemplateSlots, isTemplateUntouched,
  parsePromptTemplate, renderPromptTemplate, renderTemplateText, updateTemplateSessionValue,
  type ParsedPromptTemplate, type TemplateSegment, type TemplateSessionState, type TemplateSlotFormat,
  type TemplateSlotKind, type TemplateSlotOccurrence, type TemplateSlotSegment, type TemplateSlotSpec,
  type TemplateSlotTokenInput, type TemplateTextSegment,
} from '@helmx/protocol/browser'

const TEMPLATE_SLOT_COPY_ENTRIES = {
  regionAria: ['Template slot editor', '模板变量填空编辑区'],
  badge: ['Template', '模板填空'],
  editAsText: ['Edit as text', '自由编辑'],
  editAsTextTitle: ['Expand to plain text for free editing', '展开为纯文本自由编辑'],
  clear: ['Clear template', '清除模板'],
  optionalTag: ['optional', '可选'],
  requiredMissing: ['Fill in "{name}" before sending', '请先填写「{name}」'],
} as const

export type TemplateSlotComposerCopy = Readonly<ScopedCopyStrings<typeof TEMPLATE_SLOT_COPY_ENTRIES>> & {
  readonly schemaField?: SchemaFieldControlCopyOverride
}
export type TemplateSlotComposerCopyOverride = Partial<TemplateSlotComposerCopy>

export const TEMPLATE_SLOT_COMPOSER_COPY = createScopedCopy<
  typeof TEMPLATE_SLOT_COPY_ENTRIES,
  TemplateSlotComposerCopy,
  TemplateSlotComposerCopyOverride
>(TEMPLATE_SLOT_COPY_ENTRIES)

export const DEFAULT_TEMPLATE_SLOT_COMPOSER_COPY: TemplateSlotComposerCopy = TEMPLATE_SLOT_COMPOSER_COPY.en
export const ZH_CN_TEMPLATE_SLOT_COMPOSER_COPY: TemplateSlotComposerCopy = TEMPLATE_SLOT_COMPOSER_COPY.zhCN
export const resolveTemplateSlotComposerCopy = (locale?: HelmxLocale): TemplateSlotComposerCopy =>
  TEMPLATE_SLOT_COMPOSER_COPY.resolve(locale)
export const mergeTemplateSlotComposerCopy = (
  base: TemplateSlotComposerCopy,
  override?: TemplateSlotComposerCopyOverride,
): TemplateSlotComposerCopy => TEMPLATE_SLOT_COMPOSER_COPY.merge(base, override)
export const formatTemplateSlotMissingCopy = (template: string, name: string): string => formatCopyTemplate(template, { name })

export function buildTemplateSlotSchemaSpec(format: TemplateSlotFormat, placeholderText: string): SchemaFieldSpec {
  if (format === 'directory' || format === 'file') return { kind: format }
  if (format === 'model') return { kind: 'model', allowReset: true, placeholderLabel: placeholderText }
  return { kind: format, allowUnset: true, unsetLabel: placeholderText }
}

export const isTemplateSlotSubmitEnterEvent = (e: {
  readonly key: string
  readonly shiftKey?: boolean
  readonly altKey?: boolean
}): boolean => e.key === 'Enter' && !e.shiftKey && !e.altKey
