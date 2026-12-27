/**
 * Compiled conversation DTO shape checkers shared by hook boundaries (`plugins/hooks.ts`) and
 * input preparation after hook transforms.
 */
import {
  CONVERSATION_DTO_SCHEMAS,
  MAX_CONTEXT_REFERENCES_PER_INPUT,
  compileValidator,
  formatValidationIssues,
  s,
  type CompiledSchemaValidator,
} from '@helmx/protocol'

const HOOK_SUMMARY = compileValidator(CONVERSATION_DTO_SCHEMAS.summary)
const INPUT_CHECKER = compileValidator(CONVERSATION_DTO_SCHEMAS.input)
const REF_CHECKER = compileValidator(CONVERSATION_DTO_SCHEMAS.contextReference)
const REFS_CHECKER = compileValidator(s.array(CONVERSATION_DTO_SCHEMAS.contextReference, { maxItems: MAX_CONTEXT_REFERENCES_PER_INPUT }))

const violationOf = (checker: CompiledSchemaValidator, value: unknown): string | null => {
  if (checker.check(value)) return null
  const issues = checker.errors(value)
  return issues.length === 0 ? 'invalid shape' : formatValidationIssues(issues)
}

export const conversationSummaryViolation = (value: unknown): string | null => violationOf(HOOK_SUMMARY, value)
export const conversationInputViolation = (value: unknown): string | null => violationOf(INPUT_CHECKER, value)
export const contextReferenceViolation = (value: unknown): string | null => violationOf(REF_CHECKER, value)
export const contextReferencesViolation = (value: unknown): string | null => violationOf(REFS_CHECKER, value)
