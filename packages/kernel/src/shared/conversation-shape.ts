/**
 * Compiled conversation DTO shape checkers shared by every in-process boundary that validates
 * `ConversationSummary` / `ConversationInput` / attachment refs produced by plugins: hook payload entry and
 * post-transform validation (`plugins/hooks.ts`) and the post-transform input defense-in-depth
 * (`runtime/conversation-input.ts`). The schemas live in `@helmx/protocol` (`CONVERSATION_DTO_SCHEMAS`,
 * compile-time locked to the DTO interfaces); this module only compiles them and adds the hook-specific
 * overlay. Each checker returns the violations as text (null when valid) so the caller wraps them in its
 * own error code and details.
 */
import { Type, type TSchema } from 'typebox'
import { Compile, type Validator } from 'typebox/compile'
import type { TLocalizedValidationError } from 'typebox/error'
import { CONVERSATION_DTO_SCHEMAS, MAX_CONTEXT_REFERENCES_PER_INPUT } from '@helmx/protocol'

/**
 * Hook-boundary `conversation`: the shared DTO schema with a non-empty `title`. Hooks only ever see
 * conversations titled by their first input, so a blank title there means a plugin transform blanked it;
 * `conversation.upsert` keeps accepting `''` for fresh conversations.
 */
const HOOK_CONVERSATION_SUMMARY_CHECKER = Compile(
  Type.Object({ ...CONVERSATION_DTO_SCHEMAS.summary.properties, title: Type.String({ minLength: 1 }) }),
)
const CONVERSATION_INPUT_CHECKER = Compile(CONVERSATION_DTO_SCHEMAS.input)
const CONTEXT_REFERENCE_CHECKER = Compile(CONVERSATION_DTO_SCHEMAS.contextReference)
const CONTEXT_REFERENCES_ARRAY_CHECKER = Compile(
  Type.Array(CONVERSATION_DTO_SCHEMAS.contextReference, { maxItems: MAX_CONTEXT_REFERENCES_PER_INPUT }),
)

function violationOf<T extends TSchema>(checker: Validator<Record<string, never>, T>, value: unknown): string | null {
  if (checker.Check(value)) return null
  const errors: readonly TLocalizedValidationError[] = checker.Errors(value)
  if (errors.length === 0) return 'invalid shape'
  return errors
    .slice(0, 5)
    .map((e) => `${e.instancePath || '(root)'} ${e.message}`.trim())
    .join('; ')
}

/** Violations of the hook-boundary ConversationSummary shape (shared DTO schema + non-empty title). */
export function conversationSummaryViolation(value: unknown): string | null {
  return violationOf(HOOK_CONVERSATION_SUMMARY_CHECKER, value)
}

/** Violations of the ConversationInput DTO shape (id / text / origin / policies / meta / attachment refs / references). */
export function conversationInputViolation(value: unknown): string | null {
  return violationOf(CONVERSATION_INPUT_CHECKER, value)
}

/** Violations of a single ContextReference DTO shape. */
export function contextReferenceViolation(value: unknown): string | null {
  return violationOf(CONTEXT_REFERENCE_CHECKER, value)
}

/** Violations of a bounded ContextReference[] array (max MAX_CONTEXT_REFERENCES_PER_INPUT items). */
export function contextReferencesViolation(value: unknown): string | null {
  return violationOf(CONTEXT_REFERENCES_ARRAY_CHECKER, value)
}
