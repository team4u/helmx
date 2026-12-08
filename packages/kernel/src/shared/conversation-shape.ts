/**
 * Compiled conversation DTO shape checkers shared by hook boundaries (`plugins/hooks.ts`) and
 * post-transform input defense-in-depth (`runtime/conversation-input.ts`).
 */
import {
  CONVERSATION_DTO_SCHEMAS,
  MAX_CONTEXT_REFERENCES_PER_INPUT,
  compileValidator,
  formatValidationIssues,
  s,
  type CompiledSchemaValidator,
  type JsonSchema,
} from '@helmx/protocol'

const SUMMARY_SCHEMA = CONVERSATION_DTO_SCHEMAS.summary as unknown as JsonSchema & { properties: Record<string, JsonSchema> }
const HOOK_SUMMARY = compileValidator({ ...SUMMARY_SCHEMA, properties: { ...SUMMARY_SCHEMA.properties, title: s.string({ minLength: 1 }) } })
const INPUT_CHECKER = compileValidator(CONVERSATION_DTO_SCHEMAS.input)
const REF_CHECKER = compileValidator(CONVERSATION_DTO_SCHEMAS.contextReference)
const REFS_CHECKER = compileValidator({
  type: 'array',
  items: CONVERSATION_DTO_SCHEMAS.contextReference as unknown as JsonSchema,
  maxItems: MAX_CONTEXT_REFERENCES_PER_INPUT,
})

const violationOf = (checker: CompiledSchemaValidator, value: unknown): string | null => {
  if (checker.check(value)) return null
  const issues = checker.errors(value)
  return issues.length === 0 ? 'invalid shape' : formatValidationIssues(issues)
}

export const conversationSummaryViolation = (value: unknown): string | null => violationOf(HOOK_SUMMARY, value)
export const conversationInputViolation = (value: unknown): string | null => violationOf(INPUT_CHECKER, value)
export const contextReferenceViolation = (value: unknown): string | null => violationOf(REF_CHECKER, value)
export const contextReferencesViolation = (value: unknown): string | null => violationOf(REFS_CHECKER, value)
