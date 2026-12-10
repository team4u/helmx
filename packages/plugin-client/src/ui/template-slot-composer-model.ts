/**
 * Pure model, bilingual copy defaults, and `@helmx/protocol/browser` template-slot
 * re-exports backing the shared `<TemplateSlotComposer />` widget.
 * Zero React/DOM dependencies — safe for `@helmx/plugin-client/pure` and SSR.
 */
import type { HelmxLocale, TemplateSlotFormat } from '@helmx/protocol/browser'
import type { SchemaFieldControlCopyOverride, SchemaFieldSpec } from './schema-field-model.js'

export {
  TEMPLATE_SLOT_FORMATS,
  createInitialTemplateValues,
  createTemplateSession,
  findFirstMissingRequiredSlot,
  findTemplateSlotOccurrences,
  formatTemplateSlotToken,
  hasTemplateSlots,
  isTemplateUntouched,
  parsePromptTemplate,
  renderPromptTemplate,
  renderTemplateText,
  updateTemplateSessionValue,
  type ParsedPromptTemplate,
  type TemplateSegment,
  type TemplateSessionState,
  type TemplateSlotFormat,
  type TemplateSlotKind,
  type TemplateSlotOccurrence,
  type TemplateSlotSegment,
  type TemplateSlotSpec,
  type TemplateSlotTokenInput,
  type TemplateTextSegment,
} from '@helmx/protocol/browser'

export interface TemplateSlotComposerCopy {
  readonly regionAria: string
  readonly badge: string
  readonly editAsText: string
  readonly editAsTextTitle: string
  readonly clear: string
  readonly optionalTag: string
  /** Supports `{name}` placeholder for the missing required slot name. */
  readonly requiredMissing: string
  readonly schemaField?: SchemaFieldControlCopyOverride
}

export type TemplateSlotComposerCopyOverride = Partial<TemplateSlotComposerCopy>

export const DEFAULT_TEMPLATE_SLOT_COMPOSER_COPY: TemplateSlotComposerCopy = Object.freeze({
  regionAria: 'Template slot editor',
  badge: 'Template',
  editAsText: 'Edit as text',
  editAsTextTitle: 'Expand to plain text for free editing',
  clear: 'Clear template',
  optionalTag: 'optional',
  requiredMissing: 'Fill in "{name}" before sending',
})

export const ZH_CN_TEMPLATE_SLOT_COMPOSER_COPY: TemplateSlotComposerCopy = Object.freeze({
  regionAria: '模板变量填空编辑区',
  badge: '模板填空',
  editAsText: '自由编辑',
  editAsTextTitle: '展开为纯文本自由编辑',
  clear: '清除模板',
  optionalTag: '可选',
  requiredMissing: '请先填写「{name}」',
})

export function resolveTemplateSlotComposerCopy(locale?: HelmxLocale): TemplateSlotComposerCopy {
  return locale === 'zh-CN' ? ZH_CN_TEMPLATE_SLOT_COMPOSER_COPY : DEFAULT_TEMPLATE_SLOT_COMPOSER_COPY
}

export function mergeTemplateSlotComposerCopy(
  base: TemplateSlotComposerCopy,
  override?: TemplateSlotComposerCopyOverride,
): TemplateSlotComposerCopy {
  if (override === undefined) return base
  return {
    regionAria: override.regionAria ?? base.regionAria,
    badge: override.badge ?? base.badge,
    editAsText: override.editAsText ?? base.editAsText,
    editAsTextTitle: override.editAsTextTitle ?? base.editAsTextTitle,
    clear: override.clear ?? base.clear,
    optionalTag: override.optionalTag ?? base.optionalTag,
    requiredMissing: override.requiredMissing ?? base.requiredMissing,
    ...(override.schemaField !== undefined
      ? { schemaField: override.schemaField }
      : base.schemaField !== undefined
        ? { schemaField: base.schemaField }
        : {}),
  }
}

export function formatTemplateSlotMissingCopy(template: string, name: string): string {
  return template.replace(/\{name\}/g, name)
}

export function buildTemplateSlotSchemaSpec(format: TemplateSlotFormat, placeholderText: string): SchemaFieldSpec {
  if (format === 'directory' || format === 'file') return { kind: format }
  if (format === 'model') return { kind: 'model', allowReset: true, placeholderLabel: placeholderText }
  return { kind: format, allowUnset: true, unsetLabel: placeholderText }
}

export function isTemplateSlotSubmitEnterEvent(e: {
  readonly key: string
  readonly shiftKey?: boolean
  readonly altKey?: boolean
}): boolean {
  return e.key === 'Enter' && !e.shiftKey && !e.altKey
}
