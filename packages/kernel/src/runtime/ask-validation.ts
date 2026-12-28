import {
  HelmxError, applySchemaDefaults, assertJsonSafe, assertSchemaCompilable, compileValidator, formatValidationIssues,
  isPlainObject, parseLocalizedText, parseNonEmptyLocalizedText, sameJsonValue, schemaFormInputIssues, schemaFormMetadataIssue, schemaValuePath, resolveLocalSchemaReference, readOwnEnumerableDataProperty,
  type AskAnswers, type AskResponse, type AskSpec, type AssertJsonSafeOptions, type JsonSchema,
} from '@helmx/protocol'
import { REDACTED_MARKER } from '../services/secret-stash.js'

type Redact = (value: string) => string
const identity: Redact = (value) => value
const MAX_NODES = 8192
const specKeys = new Set(['id', 'conversationId', 'ownerPluginId', 'kind', 'title', 'description', 'hint', 'context', 'inputSchema', 'initialValues', 'decisions', 'cancelOnRestart', 'expectedStateSeq', 'status', 'createdAt', 'humanDecisionRequired'])
const decisionKeys = new Set(['value', 'label', 'description', 'recommended', 'validateAnswers'])
const answerKeys = new Set(['answers', 'decision', 'expectedStateSeq'])

export function isValidAskStatus(value: unknown): value is AskSpec['status'] {
  return value === 'pending' || value === 'answered' || value === 'cancelled' || value === 'superseded'
}

function fail(message: string): never {
  throw new HelmxError('validation_error', message, 400)
}

export class AskSecretError extends HelmxError {
  constructor() { super('validation_error', 'AskDoc parameters must not contain secrets or masked values', 400) }
}

function rejectSecrets(text: string, redact: Redact): string {
  if (redact(text) !== text || text.includes(REDACTED_MARKER) || text === '******') throw new AskSecretError()
  return text
}

function jsonObject(value: unknown, path: string, redact: Redact, maxStringUnits = 256 * 1024, redactValue?: AssertJsonSafeOptions['redactValue']): AskAnswers {
  return assertJsonSafe(value, {
    path, requirePlainObject: true, maxDepth: 24, maxNodes: MAX_NODES, maxStringUnits, redact, redactValue,
  }) as AskAnswers
}

const SCHEMA_COPY = ['title', 'description'] as const
const FORM_COPY = [...SCHEMA_COPY, 'placeholder'] as const

export function validateAskInputSchema(value: unknown, redact: Redact = identity): JsonSchema {
  try {
    const schema: JsonSchema = jsonObject(value, 'inputSchema', identity, 64 * 1024)
    if (schema['type'] !== 'object') fail('AskDoc inputSchema requires type: object at the root')
    const defaults: Array<{ node: JsonSchema; path: string }> = []
    const schemas = new Set<JsonSchema>()
    const references: Array<{ ref: string; path: string }> = []
    const copy = new WeakMap<object, readonly string[]>()
    assertSchemaCompilable(schema, (node, path) => {
      const metadata = schemaFormMetadataIssue(node)
      if (metadata) fail(`AskDoc inputSchema ${path}: ${metadata}`)
      schemas.add(node)
      if (typeof node['$ref'] === 'string') references.push({ ref: node['$ref'], path })
      if (Object.hasOwn(node, '$dynamicRef') || Object.hasOwn(node, '$recursiveRef')) fail(`AskDoc inputSchema ${path} requires static local references`)
      const form = node['x-helmx']
      if (node['writeOnly'] === true || node['format'] === 'password' || isPlainObject(form) && form['secret'] === true) {
        fail(`AskDoc inputSchema ${path} cannot declare secret fields`)
      }
      if (Object.hasOwn(node, 'default')) defaults.push({ node, path })
      copy.set(node, SCHEMA_COPY)
      for (const key of SCHEMA_COPY) {
        const text = node[key]
        if (text !== undefined && typeof text !== 'string') fail(`AskDoc inputSchema ${path}.${key} must be text`)
        if (typeof text === 'string') node[key] = redact(text)
      }
      if (isPlainObject(form)) {
        copy.set(form, FORM_COPY)
        for (const key of FORM_COPY) {
          const text = form[key]
          if (typeof text === 'string') form[key] = redact(text)
          else if (isPlainObject(text)) {
            copy.set(text, ['en', 'zh-CN'])
            for (const [locale, translation] of Object.entries(text)) text[locale] = redact(translation as string)
          }
        }
      }
    })
    const checkText = (text: string) => rejectSecrets(text, redact)
    jsonObject(schema, 'inputSchema', checkText, 64 * 1024, (text, parent, key) =>
      parent !== undefined && key !== undefined && copy.get(parent)?.includes(key) ? text : checkText(text))
    const local: Record<string, JsonSchema | boolean> = Object.create(null)
    for (const { ref, path } of references) {
      const target = resolveLocalSchemaReference(schema, ref)
      if (target === undefined || typeof target !== 'boolean' && !schemas.has(target)) fail(`AskDoc inputSchema ${path} requires a resolvable local $ref`)
      local[ref] = target
    }
    if (references.length > 0 && [...schemas].some((node) => node !== schema && Object.hasOwn(node, '$id'))) {
      fail('AskDoc inputSchema with local references cannot declare nested $id scopes')
    }
    compileValidator(schema)
    for (const { node, path } of defaults) {
      const candidate = applySchemaDefaults(node, undefined, MAX_NODES, schema)
      const validator = compileValidator(node, node !== schema && references.length > 0 ? local : undefined)
      if (!validator.check(candidate) || schemaFormInputIssues(node, candidate, schema).length > 0) {
        fail(`AskDoc inputSchema ${path} has an invalid default`)
      }
    }
    return schema
  } catch (error) {
    if (error instanceof AskSecretError) throw error
    const reason = error instanceof Error ? redact(error.message) : 'unknown schema error'
    if (error instanceof HelmxError && error.code === 'validation_error') fail(reason)
    fail(`AskDoc inputSchema is invalid: ${reason}`)
  }
}

export function normalizeAskSpec(raw: Record<string, unknown>, create: boolean, redact: Redact = identity): Record<string, unknown> {
  const entries = Reflect.ownKeys(raw).map((key) => readOwnEnumerableDataProperty(raw, key, 'AskDoc', {
    redactText: redact, makeError: (reason) => new HelmxError('validation_error', `AskDoc ${reason}`),
  }))
  const spec = Object.fromEntries(entries.filter(({ value }) => value !== undefined).map(({ rawKey, value }) => [rawKey, value]))
  if (Object.keys(raw).some((key) => !specKeys.has(key)) || create && (raw.status !== undefined || raw.createdAt !== undefined || raw.humanDecisionRequired !== undefined)) fail('AskDoc contains unsupported fields')
  if (raw.id !== undefined) {
    if (typeof raw.id !== 'string' || raw.id.trim() === '') fail('AskDoc id must be a non-empty string')
    rejectSecrets(raw.id, redact)
  }
  if (!Number.isSafeInteger(raw.conversationId) || Number(raw.conversationId) <= 0) fail('AskDoc requires conversationId (positive integer)')
  if (raw.expectedStateSeq !== undefined && (!Number.isSafeInteger(raw.expectedStateSeq) || Number(raw.expectedStateSeq) < 0)) fail('expectedStateSeq must be a non-negative safe integer')
  if (raw.cancelOnRestart !== undefined && typeof raw.cancelOnRestart !== 'boolean') fail('AskDoc cancelOnRestart must be boolean')
  if (raw.kind !== 'question' && raw.kind !== 'approval') fail('AskDoc kind must be question or approval')
  if (spec.ownerPluginId !== undefined) {
    if (typeof raw.ownerPluginId !== 'string' || raw.ownerPluginId.trim() === '') fail('AskDoc ownerPluginId must be a non-empty string')
    rejectSecrets(raw.ownerPluginId, redact)
  }
  if (raw.humanDecisionRequired !== undefined && (raw.humanDecisionRequired !== true || raw.kind !== 'approval' || raw.ownerPluginId === undefined)) {
    fail('AskDoc humanDecisionRequired requires a plugin-owned approval')
  }
  if (parseNonEmptyLocalizedText(spec.title) === undefined) fail('AskDoc requires a non-empty LocalizedText title')
  for (const key of ['description', 'hint']) {
    if (spec[key] !== undefined && parseLocalizedText(spec[key]) === undefined) fail(`AskDoc ${key} must be LocalizedText`)
  }
  const schema = validateAskInputSchema(raw.inputSchema, redact)
  const seed = jsonObject(create && raw.initialValues === undefined ? {} : raw.initialValues, 'initialValues', (text) => rejectSecrets(text, redact))
  const initialValues = create ? jsonObject(applySchemaDefaults(schema, seed, MAX_NODES), 'initialValues', (text) => rejectSecrets(text, redact)) : seed
  if (spec.context !== undefined && (!isPlainObject(spec.context) || Object.keys(spec.context).length !== 1 || typeof spec.context.terminalSnapshot !== 'string')) fail('AskDoc context must contain a terminalSnapshot string')
  const display = jsonObject(Object.fromEntries(['title', 'description', 'hint', 'context', 'decisions'].filter((key) => Object.hasOwn(spec, key)).map((key) => [key, spec[key]])), 'AskDoc copy', identity, undefined, redact)
  if (display.decisions !== undefined) {
    if (!Array.isArray(display.decisions) || !Array.isArray(raw.decisions) || display.decisions.length === 0 || display.decisions.length > 32) fail('AskDoc decisions must contain 1–32 options')
    const values = new Set<string>()
    let recommended = false
    for (const [index, option] of display.decisions.entries()) {
      if (!isPlainObject(option) || Object.keys(option).some((key) => !decisionKeys.has(key)) ||
          typeof option.value !== 'string' || option.value.trim() === '' || values.has(option.value) ||
          parseNonEmptyLocalizedText(option.label) === undefined || typeof option.validateAnswers !== 'boolean' ||
          option.description !== undefined && parseLocalizedText(option.description) === undefined ||
          option.recommended !== undefined && typeof option.recommended !== 'boolean' || option.recommended === true && recommended) {
        fail('AskDoc decisions require unique values, LocalizedText labels, validateAnswers and at most one recommendation')
      }
      rejectSecrets(raw.decisions[index].value, redact)
      values.add(option.value)
      recommended ||= option.recommended === true
    }
  }
  return { ...spec, ...display, inputSchema: schema, initialValues }
}

export function normalizeAskResponse(input: unknown, redact: Redact = identity): AskResponse {
  if (!isPlainObject(input) || Object.keys(input).some((key) => !answerKeys.has(key))) fail('AskDoc answer must contain answers, with optional decision and expectedStateSeq')
  const { decision, expectedStateSeq } = input
  if (decision !== undefined && (typeof decision !== 'string' || decision.trim() === '')) fail('AskDoc decision must be a non-empty string')
  if (typeof decision === 'string') rejectSecrets(decision, redact)
  if (expectedStateSeq !== undefined && (typeof expectedStateSeq !== 'number' || !Number.isSafeInteger(expectedStateSeq) || expectedStateSeq < 0)) fail('expectedStateSeq must be a non-negative safe integer')
  return {
    answers: jsonObject(input.answers, 'answers', (text) => rejectSecrets(text, redact)),
    ...(decision !== undefined ? { decision } : {}),
    ...(expectedStateSeq !== undefined ? { expectedStateSeq } : {}),
  }
}

export function validateAskAnswer(spec: AskSpec, response: AskResponse, redact: Redact = identity): Pick<AskResponse, 'answers' | 'decision'> {
  const { answers, decision } = response
  const option = spec.decisions?.find((item) => item.value === decision)
  if (spec.decisions ? option === undefined : decision !== undefined) fail('AskDoc decision must match a declared option')
  if (option?.validateAnswers === false) return { answers, decision }
  const effective = jsonObject(applySchemaDefaults(spec.inputSchema, answers, MAX_NODES), 'answers', (text) => rejectSecrets(text, redact))
  const issues = schemaFormInputIssues(spec.inputSchema, effective)
  try {
    const validator = compileValidator(spec.inputSchema)
    if (!validator.check(effective)) {
      for (const { instancePath = '', message = 'is invalid', keyword, params } of validator.errors(effective).slice(0, 64)) {
        if (keyword === 'required' && Array.isArray(params?.['requiredProperties'])) {
          for (const property of params['requiredProperties'].slice(0, 64)) {
            if (typeof property === 'string') issues.push({ instancePath: schemaValuePath(instancePath, property), message: 'is required' })
          }
        } else {
          issues.push({ instancePath, message })
        }
      }
    }
  } catch {
    fail('AskDoc inputSchema failed to validate answers')
  }
  if (issues.length > 0) throw new HelmxError('validation_error', `AskDoc answers are invalid: ${formatValidationIssues(issues)}`, 400, { errors: issues })
  return decision === undefined ? { answers: effective } : { answers: effective, decision }
}

export function captureAskAnswer(
  spec: AskSpec,
  result: Pick<AskResponse, 'answers' | 'decision'>,
  capture: (text: string, field?: string) => string,
  redact: Redact,
): Pick<AskResponse, 'answers' | 'decision'> {
  const protectedAnswerError = () => new HelmxError(
    'ask_answer_protected',
    'Content protection prevents saving this answer in the form. Replace sensitive content and submit again.',
    400,
  )
  try {
    // A later field can identify a private value that appeared earlier under a different field name.
    const values = jsonObject(result.answers, 'answers', identity, undefined, (text, _, key) => capture(text, key))
    const answers = jsonObject(values, 'answers', (key) => {
      if (capture(key) !== key) throw protectedAnswerError()
      return key
    }, undefined, (text, _, key) => capture(text, key))
    const response = normalizeAskResponse({ ...result, answers }, redact)
    const checked = validateAskAnswer(spec, response, redact)
    // A masked selector can activate defaults the first pass never captured.
    if (!sameJsonValue(checked.answers, answers)) throw protectedAnswerError()
    return checked
  } catch (error) {
    if (!(error instanceof HelmxError) || error.code !== 'validation_error') throw error
    throw protectedAnswerError()
  }
}

export function validateAskSubmission<T>(validate: () => T, protectsContent: boolean): T {
  try {
    return validate()
  } catch (error) {
    if (!protectsContent || error instanceof AskSecretError || !(error instanceof HelmxError) || error.code !== 'validation_error') throw error
    // Validation paths can contain arbitrary keys from the unprotected submission.
    throw new HelmxError('validation_error', 'AskDoc answer is invalid. Check the fields and decision, then submit again.', 400)
  }
}
