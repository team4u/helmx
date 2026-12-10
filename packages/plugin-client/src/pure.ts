/**
 * Radix-free pure sub-entry of `@helmx/plugin-client`.
 *
 * Exposes pure model-picker thinking-level resolution helpers and JSON Schema
 * form helpers without evaluating React DOM or `@helmx/ui` Radix portals before
 * happy-dom registration in test helpers. Pure status-light and timing helpers
 * live in `@helmx/ui`.
 */
export { resolveDefaultChainThinkingLevel, resolveEffectiveThinkingLevel } from './ui/model-picker-model.js'
export type { DefaultThinkingLevelChain } from './ui/model-picker-model.js'
export {
  DEFAULT_SCHEMA_FORM_COPY,
  SCHEMA_FORM_ENUM_UNSET_VALUE,
  ZH_CN_SCHEMA_FORM_COPY,
  allowsUnsetChoice,
  buildSchemaFormInitialState,
  buildSchemaFormInitialValues,
  extractSchemaFormFields,
  hydrateSchemaFormValuesFromJson,
  mergeSchemaFormCopy,
  resolveSchemaFieldPlaceholder,
  resolveSchemaFormCopy,
  serializeSchemaFormValuesToJson,
  toSchemaFieldSpec,
  validateAndBuildSchemaFormPayload,
} from './ui/schema-form-model.js'
export type {
  ExtractedSchemaForm,
  HydrateSchemaFormErrorReason,
  HydrateSchemaFormResult,
  SchemaFormCopy,
  SchemaFormEnumOption,
  SchemaFormFieldKind,
  SchemaFormFieldSpec,
  ValidateSchemaFormOptions,
  ValidateSchemaFormResult,
} from './ui/schema-form-model.js'
export {
  DEFAULT_TEMPLATE_SLOT_COMPOSER_COPY,
  TEMPLATE_SLOT_FORMATS,
  ZH_CN_TEMPLATE_SLOT_COMPOSER_COPY,
  buildTemplateSlotSchemaSpec,
  createInitialTemplateValues,
  createTemplateSession,
  findFirstMissingRequiredSlot,
  findTemplateSlotOccurrences,
  formatTemplateSlotMissingCopy,
  formatTemplateSlotToken,
  hasTemplateSlots,
  isTemplateSlotSubmitEnterEvent,
  isTemplateUntouched,
  mergeTemplateSlotComposerCopy,
  parsePromptTemplate,
  renderPromptTemplate,
  renderTemplateText,
  resolveTemplateSlotComposerCopy,
  updateTemplateSessionValue,
} from './ui/template-slot-composer-model.js'
export type {
  ParsedPromptTemplate,
  TemplateSegment,
  TemplateSessionState,
  TemplateSlotComposerCopy,
  TemplateSlotComposerCopyOverride,
  TemplateSlotFormat,
  TemplateSlotKind,
  TemplateSlotOccurrence,
  TemplateSlotSegment,
  TemplateSlotSpec,
  TemplateSlotTokenInput,
  TemplateTextSegment,
} from './ui/template-slot-composer-model.js'
