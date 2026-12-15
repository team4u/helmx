/**
 * Kernel built-in `ask_user` tool: structured human-in-the-loop clarification questions
 * backed by `AskService` (top-level human-owned conversations only).
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@earendil-works/chord/context'
import type { JsonValue } from '@earendil-works/chord/json'
import { defineTool, type ToolExecutionApi, type ToolExecutionResult, type ToolRegistration } from '@earendil-works/pi-durable'
import { arr, bool, obj, oneOf, opt, str, type Static } from '@earendil-works/pi-schema'
import {
  matchesConversationScope,
  type AskCreateSpec,
  type AskFieldOption,
  type AskFieldSpec,
  type AskResult,
  type ConversationScope,
  type ConversationSummary,
} from '@helmx/protocol'
import type { AskService } from '../asks.js'
import { throwIfToolAborted } from '../tool-deps.js'
import { toolTextError } from './tool-target.js'

export const ASK_USER_TOOL_NAME = 'ask_user' as const
export const ASK_USER_OWNER_ID = 'core:ask_user' as const
export const ASK_USER_SCOPE: ConversationScope = { topLevelOnly: true, ownedBy: 'human' }

export const ASK_USER_PROMPT_SNIPPET = [
  '<ask_user>',
  'Use `ask_user` only for genuine requirement ambiguity, architectural trade-offs, missing required inputs, or high-impact irreversible decisions — never for details inferable from code or conventions.',
  '</ask_user>',
].join('\n')

const LIMITS = {
  title: 120,
  maxQuestions: 4,
  minOptions: 2,
  maxOptions: 8,
  question: 300,
  optValue: 64,
  optLabel: 120,
  optDesc: 200,
  placeholder: 160,
  confirmLabel: 40,
  metaAnswer: 1000,
} as const
const QUESTION_ID_RE = /^[A-Za-z0-9_-]{1,40}$/

type AskQuestionType = 'single_select' | 'multi_select' | 'text' | 'confirm'
type NormalizedOption = { value: string; label: string; description?: string; recommended?: boolean }
interface NormalizedQuestion {
  id: string
  question: string
  type: AskQuestionType
  options?: NormalizedOption[]
  allowCustom?: boolean
  multiline?: boolean
  placeholder?: string
  required: boolean
  confirmLabel?: string
  rejectLabel?: string
}

export interface AskUserToolDeps {
  asks?: Pick<AskService, 'createAsk' | 'cancelAsk'>
  getConversation: (conversationId: number) => ConversationSummary
  redact: (text: string) => string
}

const askUserParameters = obj({
  title: opt(str({ minLength: 1, maxLength: LIMITS.title, description: 'Optional card title' })),
  questions: arr(
    obj({
      id: str({ minLength: 1, maxLength: 40, pattern: QUESTION_ID_RE.source, description: 'Unique question ID' }),
      question: str({ minLength: 1, maxLength: LIMITS.question, description: 'Concise question prompt' }),
      type: opt(
        oneOf(['single_select', 'multi_select', 'text', 'confirm'], {
          description: 'Defaults to single_select when options are given, else text',
        }),
      ),
      options: opt(
        arr(
          obj({
            value: str({ minLength: 1, maxLength: LIMITS.optValue, description: 'Option value' }),
            label: str({ minLength: 1, maxLength: LIMITS.optLabel, description: 'Display label' }),
            description: opt(str({ maxLength: LIMITS.optDesc, description: 'Secondary explanation' })),
            recommended: opt(bool({ description: 'Recommended choice (at most one)' })),
          }),
          { minItems: LIMITS.minOptions, maxItems: LIMITS.maxOptions, description: 'Choices for single_select/multi_select' },
        ),
      ),
      allowCustom: opt(bool({ description: 'Allow inline custom answer (default true)' })),
      multiline: opt(bool({ description: 'Multiline textarea (text only)' })),
      placeholder: opt(str({ maxLength: LIMITS.placeholder, description: 'Input placeholder' })),
      required: opt(bool({ description: 'Whether answer is required (default true)' })),
      confirmLabel: opt(str({ minLength: 1, maxLength: LIMITS.confirmLabel, description: 'Positive button label (confirm)' })),
      rejectLabel: opt(str({ minLength: 1, maxLength: LIMITS.confirmLabel, description: 'Negative button label (confirm)' })),
    }),
    { minItems: 1, maxItems: LIMITS.maxQuestions, description: 'Structured questions' },
  ),
})

type RawAskQuestion = Static<typeof askUserParameters>['questions'][number]

class AskInputError extends Error {}

function formatOptionMatch(options: readonly NormalizedOption[] | undefined, rawVal: string, cleanVal: string): string {
  const match = options?.find((o) => o.value === rawVal)
  return match !== undefined ? `${cleanVal} (${match.label})` : `${cleanVal} (custom)`
}

function formatQuestionAnswer(q: NormalizedQuestion, rawAnswer: string | string[] | undefined, redact: (text: string) => string): string {
  if (q.type === 'multi_select') {
    const selected = Array.isArray(rawAnswer) ? rawAnswer : []
    return selected.length === 0 ? '(skipped)' : selected.map((v) => formatOptionMatch(q.options, v, redact(v))).join(', ')
  }
  const val = typeof rawAnswer === 'string' ? rawAnswer : ''
  if (val.trim() === '') return '(skipped)'
  const cleanVal = redact(val.trim())
  if (q.type === 'single_select') return formatOptionMatch(q.options, val, cleanVal)
  if (q.type === 'confirm') return val === 'true' ? (q.confirmLabel ?? 'Yes (true)') : val === 'false' ? (q.rejectLabel ?? 'No (false)') : cleanVal
  return cleanVal
}

function redactOptText(redact: (t: string) => string, raw: string | undefined, max: number, label: string, allowEmpty = true): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = redact(raw.trim()).trim()
  if ((!allowEmpty && trimmed.length === 0) || trimmed.length > max) {
    throw new AskInputError(allowEmpty ? `${label} exceeds ${max} characters.` : `${label} must be 1-${max} characters.`)
  }
  return trimmed !== '' ? trimmed : undefined
}

function normalizeQuestion(rawQ: RawAskQuestion, questionIds: Set<string>, redact: (t: string) => string): NormalizedQuestion {
  const id = typeof rawQ?.id === 'string' ? rawQ.id.trim() : ''
  if (redact(id) !== id) throw new AskInputError('Invalid ask_user question id: contains sensitive secret.')
  if (!QUESTION_ID_RE.test(id)) throw new AskInputError(`Invalid ask_user question id "${id}": must match /^[A-Za-z0-9_-]{1,40}$/.`)
  if (questionIds.has(id)) throw new AskInputError(`Duplicate ask_user question id: "${id}".`)
  questionIds.add(id)

  const question = redact(typeof rawQ?.question === 'string' ? rawQ.question.trim() : '').trim()
  if (question.length === 0 || question.length > LIMITS.question) {
    throw new AskInputError(`Question "${id}" prompt must be 1-${LIMITS.question} characters.`)
  }
  const required = rawQ?.required ?? true
  const type: AskQuestionType = rawQ?.type ?? (rawQ?.options !== undefined ? 'single_select' : 'text')

  if (type === 'single_select' || type === 'multi_select') {
    if (rawQ?.multiline !== undefined) throw new AskInputError(`Question "${id}" (${type}) cannot set multiline.`)
    if (rawQ?.confirmLabel !== undefined || rawQ?.rejectLabel !== undefined) {
      throw new AskInputError(`Question "${id}" (${type}) cannot set confirmLabel or rejectLabel.`)
    }
    if (!Array.isArray(rawQ?.options) || rawQ.options.length < LIMITS.minOptions || rawQ.options.length > LIMITS.maxOptions) {
      throw new AskInputError(`Question "${id}" (${type}) must provide ${LIMITS.minOptions}-${LIMITS.maxOptions} options.`)
    }
    const allowCustom = rawQ?.allowCustom ?? true
    if (rawQ?.placeholder !== undefined && !allowCustom) {
      throw new AskInputError(`Question "${id}" placeholder is only allowed when allowCustom is true.`)
    }
    const placeholder = redactOptText(redact, rawQ?.placeholder, LIMITS.placeholder, `Question "${id}" placeholder`)
    const optValues = new Set<string>()
    const options: NormalizedOption[] = rawQ.options.map((rawOpt) => {
      const value = redact(typeof rawOpt?.value === 'string' ? rawOpt.value.trim() : '').trim()
      if (value === '' || value.length > LIMITS.optValue) {
        throw new AskInputError(`Question "${id}" option value must be 1-${LIMITS.optValue} characters.`)
      }
      if (optValues.has(value)) throw new AskInputError(`Question "${id}" has duplicate option value "${value}".`)
      optValues.add(value)
      const label = redact(typeof rawOpt?.label === 'string' ? rawOpt.label.trim() : '').trim()
      if (label.length === 0 || label.length > LIMITS.optLabel) {
        throw new AskInputError(`Question "${id}" option "${value}" label must be 1-${LIMITS.optLabel} characters.`)
      }
      const description = redactOptText(redact, rawOpt?.description, LIMITS.optDesc, `Question "${id}" option "${value}" description`)
      return {
        value,
        label,
        ...(description !== undefined ? { description } : {}),
        ...(rawOpt.recommended === true ? { recommended: true } : {}),
      }
    })
    return { id, question, type, options, allowCustom, ...(placeholder !== undefined ? { placeholder } : {}), required }
  }

  if (type === 'text') {
    if (rawQ?.options !== undefined) throw new AskInputError(`Question "${id}" (text) cannot specify options.`)
    if (rawQ?.allowCustom !== undefined) throw new AskInputError(`Question "${id}" (text) cannot specify allowCustom.`)
    if (rawQ?.confirmLabel !== undefined || rawQ?.rejectLabel !== undefined) {
      throw new AskInputError(`Question "${id}" (text) cannot specify confirmLabel or rejectLabel.`)
    }
    const placeholder = redactOptText(redact, rawQ?.placeholder, LIMITS.placeholder, `Question "${id}" placeholder`)
    return {
      id,
      question,
      type: 'text',
      ...(rawQ?.multiline === true ? { multiline: true } : {}),
      ...(placeholder !== undefined ? { placeholder } : {}),
      required,
    }
  }

  if (rawQ?.options !== undefined || rawQ?.allowCustom !== undefined || rawQ?.multiline !== undefined || rawQ?.placeholder !== undefined) {
    throw new AskInputError(`Question "${id}" (confirm) cannot specify options, allowCustom, multiline, or placeholder.`)
  }
  const confirmLabel = redactOptText(redact, rawQ?.confirmLabel, LIMITS.confirmLabel, `Question "${id}" confirmLabel`, false)
  const rejectLabel = redactOptText(redact, rawQ?.rejectLabel, LIMITS.confirmLabel, `Question "${id}" rejectLabel`, false)
  return {
    id,
    question,
    type: 'confirm',
    ...(confirmLabel !== undefined ? { confirmLabel } : {}),
    ...(rejectLabel !== undefined ? { rejectLabel } : {}),
    required,
  }
}

function toAskFields(questions: readonly NormalizedQuestion[]): AskFieldSpec[] {
  return questions.map((q): AskFieldSpec => {
    if (q.type === 'single_select' || q.type === 'multi_select') {
      return {
        name: q.id,
        label: q.question,
        type: 'choice',
        multiple: q.type === 'multi_select',
        allowCustom: q.allowCustom === true,
        required: q.required,
        ...(q.placeholder !== undefined ? { placeholder: q.placeholder } : {}),
        options: q.options!.map((o): AskFieldOption => ({ ...o })),
      }
    }
    if (q.type === 'confirm') {
      return {
        name: q.id,
        label: q.question,
        type: 'confirm',
        required: q.required,
        ...(q.confirmLabel !== undefined ? { confirmLabel: q.confirmLabel } : {}),
        ...(q.rejectLabel !== undefined ? { rejectLabel: q.rejectLabel } : {}),
      }
    }
    return {
      name: q.id,
      label: q.question,
      type: 'text',
      required: q.required,
      ...(q.multiline === true ? { multiline: true } : {}),
      ...(q.placeholder !== undefined ? { placeholder: q.placeholder } : {}),
    }
  })
}

async function submitAsk(
  asks: Pick<AskService, 'createAsk' | 'cancelAsk'>,
  context: Context,
  askSpec: AskCreateSpec & { id: string },
): Promise<{ ok: true; result: AskResult } | { ok: false; error: unknown }> {
  let abortRaceReject: ((err: unknown) => void) | undefined
  const abortPromise = context.abortSignal
    ? new Promise<never>((_resolve, reject) => {
        abortRaceReject = reject
      })
    : undefined
  const onAbort = (): void => {
    void Promise.resolve()
      .then(() => asks.cancelAsk(askSpec.id, 'cancelled'))
      .catch(() => abortRaceReject?.(context.abortSignal?.reason ?? new Error('aborted')))
  }
  context.abortSignal?.addEventListener('abort', onAbort, { once: true })
  if (context.abortSignal?.aborted) onAbort()
  try {
    const result = await (abortPromise ? Promise.race([asks.createAsk(askSpec), abortPromise]) : asks.createAsk(askSpec))
    return { ok: true, result }
  } catch (error) {
    throwIfToolAborted(context.abortSignal)
    return { ok: false, error }
  } finally {
    context.abortSignal?.removeEventListener('abort', onAbort)
  }
}

function formatAskOutcome(
  result: AskResult,
  questions: readonly NormalizedQuestion[],
  meta: { title: string; questionCount: number },
  redact: (text: string) => string,
): ToolExecutionResult {
  if (result.status === 'superseded') {
    return {
      output: [{
        type: 'text',
        text: 'Question prompt was superseded because a new user message arrived or the conversation state changed (no structured answers were received). Do not treat this as confirmation; read the subsequent user message first and only ask again if required information is still missing.',
      }],
      details: { ...meta, outcome: 'superseded' } as JsonValue,
    }
  }
  if (result.status === 'cancelled') {
    return {
      output: [{ type: 'text', text: 'Question prompt was skipped or cancelled by the user. Do not treat this as approval or confirmation.' }],
      details: { ...meta, outcome: 'cancelled' } as JsonValue,
    }
  }
  const lines = ['User answers:']
  const items = questions.map((q) => {
    const display = formatQuestionAnswer(q, result.answers[q.id], redact)
    lines.push(`- ${q.id} (${q.question}): ${display}`)
    return {
      id: q.id,
      question: q.question,
      answer: display.length <= LIMITS.metaAnswer ? display : `${display.slice(0, LIMITS.metaAnswer - 1)}…`,
    }
  })
  return { output: [{ type: 'text', text: lines.join('\n') }], details: { ...meta, outcome: 'answered', items } as JsonValue }
}

export function createAskUserTool(deps: AskUserToolDeps): ToolRegistration<typeof askUserParameters> {
  return defineTool({
    name: ASK_USER_TOOL_NAME,
    description:
      'Ask the human user 1-4 structured questions via the interactive AskDock card and wait for their reply (top-level human conversations only).',
    parameters: askUserParameters,
    async execute(args, api: ToolExecutionApi, context: Context) {
      if (deps.asks === undefined) return toolTextError('ask_user_failed: AskService is not configured.')
      let conv: ConversationSummary
      try {
        conv = deps.getConversation(api.conversationId)
      } catch (err) {
        return toolTextError(`ask_user_failed: ${deps.redact(err instanceof Error ? err.message : String(err))}`)
      }
      if (!matchesConversationScope(ASK_USER_SCOPE, conv)) {
        return toolTextError('ask_user is only available in top-level human conversations.')
      }

      let explicitTitle: string | undefined
      let normalizedQuestions: NormalizedQuestion[]
      try {
        const rawTitle = typeof args?.title === 'string' ? args.title.trim() : ''
        if (args?.title !== undefined && (rawTitle.length === 0 || rawTitle.length > LIMITS.title)) {
          throw new AskInputError(`ask_user title must be 1-${LIMITS.title} characters when provided.`)
        }
        explicitTitle = rawTitle !== '' ? deps.redact(rawTitle).trim() : undefined
        if (rawTitle !== '' && (explicitTitle === undefined || explicitTitle.length === 0 || explicitTitle.length > LIMITS.title)) {
          throw new AskInputError(`ask_user title after redaction must be 1-${LIMITS.title} characters.`)
        }
        if (!Array.isArray(args?.questions) || args.questions.length < 1 || args.questions.length > LIMITS.maxQuestions) {
          throw new AskInputError(`ask_user requires 1-${LIMITS.maxQuestions} questions.`)
        }
        const ids = new Set<string>()
        normalizedQuestions = args.questions.map((q) => normalizeQuestion(q, ids, deps.redact))
      } catch (err) {
        if (err instanceof AskInputError) return toolTextError(err.message)
        throw err
      }
      throwIfToolAborted(context.abortSignal)

      const meta = { title: explicitTitle ?? 'Clarifying Questions', questionCount: normalizedQuestions.length }
      const askSpec: AskCreateSpec & { id: string } = {
        id: randomUUID(),
        conversationId: api.conversationId,
        ownerPluginId: ASK_USER_OWNER_ID,
        kind: 'question',
        title: explicitTitle ?? { en: 'Clarifying Questions', 'zh-CN': '问题确认' },
        expectedStateSeq: conv.stateChangeSeq,
        fields: toAskFields(normalizedQuestions),
      }
      const submitted = await submitAsk(deps.asks, context, askSpec)
      if (!submitted.ok) {
        return toolTextError(
          `Failed to ask user: ${deps.redact(submitted.error instanceof Error ? submitted.error.message : String(submitted.error))}`,
          { ...meta, outcome: 'error' } as JsonValue,
        )
      }
      throwIfToolAborted(context.abortSignal)
      return formatAskOutcome(submitted.result, normalizedQuestions, meta, deps.redact)
    },
  })
}
