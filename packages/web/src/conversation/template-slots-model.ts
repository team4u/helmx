/**
 * Re-export prompt-template slot parser, formatter, and session helpers from `@helmx/protocol/browser`
 * (single source of truth shared across protocol, UI, web, and plugins).
 */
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
