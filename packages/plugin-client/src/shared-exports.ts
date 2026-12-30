/** Public helpers shared by both SDK entries. Keep this module free of React and Radix. */
export { resolveDefaultChainThinkingLevel, resolveEffectiveThinkingLevel, type DefaultThinkingLevelChain } from './thinking-level.js'
export {
  DEFAULT_SCHEMA_FORM_COPY, SCHEMA_FORM_ENUM_UNSET_VALUE, ZH_CN_SCHEMA_FORM_COPY,
  allowsUnsetChoice, buildSchemaFormInitialState, buildSchemaFormInitialValues, extractSchemaFormFields,
  hydrateSchemaFormValuesFromJson, mergeSchemaFormCopy, resolveSchemaFieldPlaceholder, resolveSchemaFormCopy,
  schemaFormThinkingLevelFields, serializeSchemaFormValuesToJson, toSchemaFieldSpec, validateAndBuildSchemaFormPayload,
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
export { parseMarkdownAst, type MarkdownAstNode, readMarkdownDocumentHeadings, slugifyMarkdownHeading } from './markdown-document.js'
export type { MarkdownDocumentHeading } from './markdown-document.js'

export { containsSensitiveCredentialPattern } from './credential-patterns.js'
export { CONTEXT_REF_MAX_TOTAL_BYTES, MAX_CONTEXT_REFERENCES_PER_INPUT, isPluginSummaryActive, validateEditToolResult, workspaceFileRef, selectionReference, selectionSizeIssue, isSchemaTimezoneValue, readSchemaValuePath, schemaFormErrorsFrom, schemaValuePath } from '@helmx/protocol/browser'
export {
  asRecord, formatErrorMessage, getBoundedCacheEntry, newConversationRequestId, isNonNegInt, isPosInt, isRecord, pad2, parseStrictArray,
  putBoundedCacheEntry, readEnumValue, readNonEmptyString, readString, readTrimmedString,
  readTrimmedStrings, truncateText, utf8ByteLength,
} from './client-utils.js'
