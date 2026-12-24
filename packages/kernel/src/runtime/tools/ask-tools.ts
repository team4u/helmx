/**
 * Kernel built-in `ask_user` tool: structured human-in-the-loop clarification questions
 * backed by `AskService` (top-level human-owned conversations only).
 */
import { randomUUID } from 'node:crypto'
import type { Context } from '@earendil-works/chord/context'
import type { JsonValue } from '@earendil-works/chord/json'
import { defineTool, type ToolExecutionApi, type ToolExecutionResult, type ToolRegistration } from '@earendil-works/pi-durable'
import { arr, bool, map, obj, oneOf, opt, str, unknown, type Static } from '@earendil-works/pi-schema'
import {
  matchesConversationScope,
  isPlainObject,
  type AskAnswers,
  type AskJsonValue,
  type JsonSchema,
  type AskCreateSpec,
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

/** Fixed card title: the model supplies questions only, and the Web timeline treats this title as the generic header. */
const ASK_USER_TITLE = { en: 'Clarifying Questions', 'zh-CN': '问题确认' } as const

export const ASK_USER_PROMPT_SNIPPET = [
  '<ask_user>',
  'Use `ask_user` only for genuine requirement ambiguity, architectural trade-offs, missing required inputs, or high-impact irreversible decisions — never for details inferable from code or conventions.',
  '</ask_user>',
].join('\n')

const LIMITS = {
  maxQuestions: 4,
  minOptions: 2,
  maxOptions: 8,
  question: 300,
  optLabel: 120,
  optDesc: 200,
  quotedQuestion: 80,
  metaAnswer: 1000,
} as const
const SKIPPED = '(skipped)'
const CUSTOM_SUFFIX = ' (custom)'

type AskQuestionType = 'single_select' | 'multi_select' | 'text' | 'confirm'
interface NormalizedOption { label: string; description?: string; recommended?: boolean }
interface NormalizedQuestion {
  /** Internal answer key (`q1`…`q4`); never supplied by the model. */
  id: string
  question: string
  type: AskQuestionType
  options?: NormalizedOption[]
  allowCustom?: boolean
  required: boolean
}

export interface AskUserToolDeps {
  asks?: Pick<AskService, 'createAsk' | 'cancelAsk'>
  getConversation: (conversationId: number) => ConversationSummary
  redact: (text: string) => string
}

const askUserParameters = obj({
  questions: opt(arr(
    obj({
      question: str({ minLength: 1, maxLength: LIMITS.question, description: 'Question prompt shown to the user' }),
      type: opt(
        oneOf(['single_select', 'multi_select', 'text', 'confirm'], {
          description: 'Defaults to single_select when options are given, else text; use confirm for a Yes/No question',
        }),
      ),
      options: opt(
        arr(
          obj({
            label: str({ minLength: 1, maxLength: LIMITS.optLabel, description: 'Option text; unique within the question and echoed back as the answer' }),
            description: opt(str({ maxLength: LIMITS.optDesc, description: 'Secondary explanation' })),
            recommended: opt(bool({ description: 'Recommended choice (at most one)' })),
          }),
          { minItems: LIMITS.minOptions, maxItems: LIMITS.maxOptions, description: 'Choices for single_select/multi_select' },
        ),
      ),
      allowCustom: opt(bool({ description: 'Also accept a free-form answer besides the options (choice questions only, default true)' })),
      required: opt(bool({ description: 'Whether an answer is required (default true)' })),
    }),
    { minItems: 1, maxItems: LIMITS.maxQuestions, description: 'Simple questions. Mutually exclusive with inputSchema, title and initialValues.' },
  )),
  inputSchema: opt(map(unknown(), { description: 'JSON Schema with type object at its root. Use with title, optionally initialValues, instead of questions.' })),
  title: opt(str({ minLength: 1, maxLength: 120, description: 'Title for the schema-driven question.' })),
  initialValues: opt(map(unknown(), { description: 'Optional partial JSON object containing values to prefill.' })),
})

type RawAskQuestion = NonNullable<Static<typeof askUserParameters>['questions']>[number]

class AskInputError extends Error {}

/** Redacted question reference for actionable errors; the question text is already redacted when this is called. */
function questionRef(index: number, question: string): string {
  const quoted = question.length > LIMITS.quotedQuestion ? `${question.slice(0, LIMITS.quotedQuestion - 1)}…` : question
  return `Question ${index + 1} ("${quoted}")`
}

function formatChoiceAnswer(options: readonly NormalizedOption[] | undefined, rawVal: string, redact: (text: string) => string): string {
  const match = options?.find((o) => o.label === rawVal)
  return match !== undefined ? match.label : `${redact(rawVal)}${CUSTOM_SUFFIX}`
}

function formatQuestionAnswer(q: NormalizedQuestion, rawAnswer: AskJsonValue | undefined, redact: (text: string) => string): string {
  if (q.type === 'multi_select') {
    const selected = Array.isArray(rawAnswer) ? rawAnswer.filter((value): value is string => typeof value === 'string') : []
    return selected.length === 0 ? SKIPPED : selected.map((v) => formatChoiceAnswer(q.options, v, redact)).join(', ')
  }
  if (q.type === 'confirm') return rawAnswer === true ? 'Yes' : rawAnswer === false ? 'No' : SKIPPED
  const val = typeof rawAnswer === 'string' ? rawAnswer : ''
  if (val.trim() === '') return SKIPPED
  if (q.type === 'single_select') return formatChoiceAnswer(q.options, val, redact)
  return redact(val.trim())
}

function redactOptText(redact: (t: string) => string, raw: string | undefined, max: number, label: string): string | undefined {
  if (raw === undefined) return undefined
  const trimmed = redact(raw.trim()).trim()
  if (trimmed.length > max) throw new AskInputError(`${label} exceeds ${max} characters.`)
  return trimmed !== '' ? trimmed : undefined
}

function normalizeQuestion(rawQ: RawAskQuestion, index: number, seenQuestions: Set<string>, redact: (t: string) => string): NormalizedQuestion {
  const question = redact(typeof rawQ?.question === 'string' ? rawQ.question.trim() : '').trim()
  if (question.length === 0 || question.length > LIMITS.question) {
    throw new AskInputError(`Question ${index + 1} prompt must be 1-${LIMITS.question} characters.`)
  }
  const ref = questionRef(index, question)
  if (seenQuestions.has(question)) throw new AskInputError(`${ref} duplicates an earlier question.`)
  seenQuestions.add(question)
  const required = rawQ?.required ?? true
  const type: AskQuestionType = rawQ?.type ?? (rawQ?.options !== undefined ? 'single_select' : 'text')

  if (type === 'single_select' || type === 'multi_select') {
    if (!Array.isArray(rawQ?.options) || rawQ.options.length < LIMITS.minOptions || rawQ.options.length > LIMITS.maxOptions) {
      throw new AskInputError(`${ref} (${type}) must provide ${LIMITS.minOptions}-${LIMITS.maxOptions} options.`)
    }
    const allowCustom = rawQ?.allowCustom ?? true
    const labels = new Set<string>()
    if (rawQ.options.filter((option) => option.recommended === true).length > 1) {
      throw new AskInputError(`${ref} allows at most one recommended option.`)
    }
    const options: NormalizedOption[] = rawQ.options.map((rawOpt, optIndex) => {
      const label = redact(typeof rawOpt?.label === 'string' ? rawOpt.label.trim() : '').trim()
      if (label.length === 0 || label.length > LIMITS.optLabel) {
        throw new AskInputError(`${ref} option ${optIndex + 1} label must be 1-${LIMITS.optLabel} characters.`)
      }
      if (labels.has(label)) throw new AskInputError(`${ref} has duplicate option label "${label}".`)
      labels.add(label)
      const description = redactOptText(redact, rawOpt?.description, LIMITS.optDesc, `${ref} option "${label}" description`)
      return {
        label,
        ...(description !== undefined ? { description } : {}),
        ...(rawOpt.recommended === true ? { recommended: true } : {}),
      }
    })
    return { id: `q${index + 1}`, question, type, options, allowCustom, required }
  }

  if (type === 'text') {
    if (rawQ?.options !== undefined) throw new AskInputError(`${ref} (text) cannot specify options; use single_select or multi_select, or drop options.`)
    if (rawQ?.allowCustom !== undefined) throw new AskInputError(`${ref} (text) cannot specify allowCustom; text answers are free-form.`)
    return { id: `q${index + 1}`, question, type: 'text', required }
  }

  if (rawQ?.options !== undefined || rawQ?.allowCustom !== undefined) {
    throw new AskInputError(`${ref} (confirm) cannot specify options or allowCustom.`)
  }
  return { id: `q${index + 1}`, question, type: 'confirm', required }
}

function questionsSchema(questions: readonly NormalizedQuestion[]): JsonSchema {
  const properties = Object.fromEntries(questions.map((question) => {
    const { id, question: title, options } = question
    if (question.type === 'confirm') return [id, { type: 'boolean', title }]
    if (options === undefined) return [id, { type: 'string', title, pattern: '\\S' }]
    const alternatives = options.map((option) => ({
      const: option.label, title: option.label,
      ...(option.description !== undefined ? { description: option.description } : {}),
      ...(option.recommended ? { 'x-helmx': { recommended: true } } : {}),
    }))
    const choice = { type: 'string', ...(question.allowCustom ? { anyOf: [...alternatives, { type: 'string', pattern: '\\S' }] } : { oneOf: alternatives }) }
    return [id, question.type === 'multi_select'
      ? { type: 'array', title, items: choice, uniqueItems: true, minItems: question.required ? 1 : 0, maxItems: 32 }
      : { ...choice, title }]
  }))
  return { type: 'object', properties, required: questions.filter((question) => question.required).map((question) => question.id), additionalProperties: false }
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
    const result = await (abortPromise ? Promise.race([asks.createAsk(askSpec, context.abortSignal), abortPromise]) : asks.createAsk(askSpec))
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
      structuredOutput: { outcome: 'superseded', answers: {} },
      details: { ...meta, outcome: 'superseded' } as JsonValue,
    }
  }
  if (result.status === 'cancelled') {
    return {
      output: [{ type: 'text', text: 'Question prompt was skipped or cancelled by the user. Do not treat this as approval or confirmation.' }],
      structuredOutput: { outcome: 'cancelled', answers: {} },
      details: { ...meta, outcome: 'cancelled' } as JsonValue,
    }
  }
  const structuredOutput: JsonValue = { outcome: 'answered', answers: result.answers }
  if (questions.length === 0) return { output: [{ type: 'text', text: `User answers:\n${JSON.stringify(result.answers)}` }], structuredOutput, details: { ...meta, outcome: 'answered' } }
  const lines = ['User answers:']
  const items = questions.map((q) => {
    const display = formatQuestionAnswer(q, result.answers[q.id], redact)
    lines.push(`- ${q.question}: ${display}`)
    return {
      id: q.id,
      question: q.question,
      answer: display.length <= LIMITS.metaAnswer ? display : `${display.slice(0, LIMITS.metaAnswer - 1)}…`,
    }
  })
  return { output: [{ type: 'text', text: lines.join('\n') }], structuredOutput, details: { ...meta, outcome: 'answered', items } as JsonValue }
}

export function createAskUserTool(deps: AskUserToolDeps): ToolRegistration<typeof askUserParameters> {
  return defineTool({
    name: ASK_USER_TOOL_NAME,
    description:
      'Ask the human user 1-4 structured questions through the interactive AskDock card and wait for their reply (top-level human conversations only). ' +
      'Each question only needs its `question` text: `type` is inferred (`single_select` when `options` are given, otherwise `text`; set `confirm` for a Yes/No question) ' +
      'Use {"questions":[{"question":"Which approach?","options":[{"label":"A"},{"label":"B"}]}]} for a single choice. ' +
      'The reply lists each question with the chosen option label, free text (marked `(custom)` when it is not one of the offered options), `Yes`/`No` for confirm, ' +
      'or `(skipped)` when an optional question is left blank. For structured data use inputSchema with an object root, title, and optional partial initialValues instead of questions. ' +
      'Answers also return as typed JSON. Use standard JSON Schema and see the ask_user reference in the helmx-cli skill for Helmx display extensions. ' +
      'Use this tool only to ask for information. Never bind actions to the form or treat the reply as approval.',
    parameters: askUserParameters,
    structuredOutputSchema: obj({ outcome: oneOf(['answered', 'cancelled', 'superseded']), answers: map(unknown()) }),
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

      let normalizedQuestions: NormalizedQuestion[] = []
      let inputSchema: JsonSchema
      let title: AskCreateSpec['title'] = ASK_USER_TITLE
      let initialValues: AskAnswers | undefined
      try {
        if (args?.questions !== undefined) {
          if (args.inputSchema !== undefined || args.title !== undefined || args.initialValues !== undefined) throw new AskInputError('Use either questions or inputSchema with title and optional initialValues.')
          if (!Array.isArray(args.questions) || args.questions.length < 1 || args.questions.length > LIMITS.maxQuestions) throw new AskInputError(`ask_user requires 1-${LIMITS.maxQuestions} questions.`)
          const seenQuestions = new Set<string>()
          normalizedQuestions = args.questions.map((q, index) => normalizeQuestion(q, index, seenQuestions, deps.redact))
          inputSchema = questionsSchema(normalizedQuestions)
        } else {
          if (!isPlainObject(args?.inputSchema) || typeof args.title !== 'string' || args.title.trim() === '') throw new AskInputError('ask_user requires either questions or an object inputSchema with a non-empty title.')
          if (args.initialValues !== undefined && !isPlainObject(args.initialValues)) throw new AskInputError('initialValues must be a JSON object.')
          inputSchema = args.inputSchema
          title = deps.redact(args.title.trim())
          initialValues = args.initialValues as AskAnswers | undefined
        }
      } catch (err) {
        if (err instanceof AskInputError) return toolTextError(err.message)
        throw err
      }
      throwIfToolAborted(context.abortSignal)

      const meta = { title: typeof title === 'string' ? title : title.en!, questionCount: normalizedQuestions.length || 1 }
      const askSpec: AskCreateSpec & { id: string } = {
        id: randomUUID(), conversationId: api.conversationId, ownerPluginId: ASK_USER_OWNER_ID,
        kind: 'question', cancelOnRestart: true, title, expectedStateSeq: conv.stateChangeSeq, inputSchema, initialValues,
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
