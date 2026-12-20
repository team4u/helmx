/**
 * Radix-free pure sub-entry of `@helmx/plugin-client` (thinking-level, JSON Schema form, and template-slot helpers).
 */
export { resolveDefaultChainThinkingLevel, resolveEffectiveThinkingLevel } from './ui/model-picker-model.js'
export type { DefaultThinkingLevelChain } from './ui/model-picker-model.js'
export {
  DEFAULT_SCHEMA_FORM_COPY, SCHEMA_FORM_ENUM_UNSET_VALUE, ZH_CN_SCHEMA_FORM_COPY,
  allowsUnsetChoice, buildSchemaFormInitialState, buildSchemaFormInitialValues, extractSchemaFormFields,
  hydrateSchemaFormValuesFromJson, mergeSchemaFormCopy, resolveSchemaFieldPlaceholder, resolveSchemaFormCopy,
  serializeSchemaFormValuesToJson, toSchemaFieldSpec, validateAndBuildSchemaFormPayload,
} from './ui/schema-form-model.js'
export type {
  ExtractedSchemaForm, HydrateSchemaFormErrorReason, HydrateSchemaFormResult, SchemaFormCopy,
  ExtractSchemaFormOptions, SchemaFormDraftValue, SchemaFormValues, SchemaFormEnumOption, SchemaFormFieldKind, SchemaFormFieldSpec, ValidateSchemaFormOptions, ValidateSchemaFormResult,
} from './ui/schema-form-model.js'
export {
  DEFAULT_TEMPLATE_SLOT_COMPOSER_COPY, TEMPLATE_SLOT_FORMATS, ZH_CN_TEMPLATE_SLOT_COMPOSER_COPY,
  buildTemplateSlotSchemaSpec, createInitialTemplateValues, createTemplateSession, findFirstMissingRequiredSlot,
  findTemplateSlotOccurrences, formatTemplateSlotMissingCopy, formatTemplateSlotToken, hasTemplateSlots,
  isTemplateSlotSubmitEnterEvent, isTemplateUntouched, mergeTemplateSlotComposerCopy, parsePromptTemplate,
  renderPromptTemplate, renderTemplateText, resolveTemplateSlotComposerCopy, updateTemplateSessionValue,
} from './ui/template-slot-composer-model.js'
export type {
  ParsedPromptTemplate, TemplateSegment, TemplateSessionState, TemplateSlotComposerCopy,
  TemplateSlotComposerCopyOverride, TemplateSlotFormat, TemplateSlotKind, TemplateSlotOccurrence,
  TemplateSlotSegment, TemplateSlotSpec, TemplateSlotTokenInput, TemplateTextSegment,
} from './ui/template-slot-composer-model.js'
export { allocateHeadingSlug, extractMdastHeadingText, parseMarkdownAst, readMarkdownDocumentHeadings, slugifyMarkdownHeading } from './markdown-document.js'
export type { MarkdownAstNode, MarkdownDocumentHeading } from './markdown-document.js'

export { isSchemaTimezoneValue, readSchemaValuePath, schemaFormErrorsFrom, schemaValuePath } from '@helmx/protocol/browser'
export {
  asRecord, formatErrorMessage, getBoundedCacheEntry, isNonNegInt, isPosInt, isRecord, pad2,
  putBoundedCacheEntry, readEnumValue, readNonEmptyString, readString, readTrimmedString,
  readTrimmedStrings, truncateText, utf8ByteLength,
} from './client-utils.js'
