import { deferredTask, watchTask } from '../task-lifetime.js'
import { randomUUID } from 'node:crypto'
import {
  COMPOSER_COMPLETION_ITEM_SCHEMA,
  HELMX_CONTEXT_RESOLVER_CAPABILITY_ID,
  HelmxError,
  assertJsonSafe,
  escapeXml,
  isPlainObject,
  matchesSearchQuery,
  s,
  type AskAnswers,
  type ContextReference,
  type HelmxHostApi,
  type HelmxPluginContext,
  type ResourceRef,
  type Infer,
  type JsonSchema,
  type ComposerCompletionItem,
  type ConversationSummary,
  type PluginContextResolver,
  type PluginToolContext,
} from '@helmx/protocol'
import { workflowDefinitionRef, workflowReference } from './reference-model.js'
import { SAFE_NAME, type WorkflowService } from './runs/index.js'

// A forwarded reference also requires confirmation. Its sender cannot grant approval.
export function launchReferences(context: Pick<PluginToolContext, 'turnInputs' | 'turnReferences'>) {
  return context.turnInputs?.flatMap(input => input.references ?? []) ?? context.turnReferences
}

export const WORKFLOW_REFERENCE_INPUT = s.optional(s.string({
  minLength: 1,
  description: 'Use for @ workflow approval, including earlier references.',
}))

const COMPLETION_INPUT = s.object({ query: s.optional(s.string()) })
const COMPLETION_OUTPUT = {
  type: 'object',
  properties: { items: { type: 'array', items: COMPOSER_COMPLETION_ITEM_SCHEMA } },
  required: ['items'],
  additionalProperties: false,
}
const APPROVAL_TIMEOUT_MS = 10 * 60_000

export function canAccessWorkflow(
  host: Pick<HelmxHostApi, 'assertResourceAccess'>, ref: ResourceRef, conversationId?: number, tick: 'read' | 'run' = 'read',
): boolean {
  try {
    host.assertResourceAccess([ref], tick, conversationId)
    return true
  } catch (error) {
    if (error instanceof HelmxError && error.code === 'resource_forbidden') return false
    throw error
  }
}

export function registerWorkflowReferences(ctx: HelmxPluginContext, workflows: WorkflowService): void {
  ctx.action<Infer<typeof COMPLETION_INPUT>, { items: ComposerCompletionItem[] }>({
    id: 'complete_workflows',
    description: 'Find saved workflows for the Composer @ reference picker',
    visibility: 'public', readOnly: true,
    cli: { command: ['workflows', 'complete-workflows'] },
    exposeToPrompt: false,
    idempotent: true,
    inputSchema: COMPLETION_INPUT,
    outputSchema: COMPLETION_OUTPUT,
    handler({ query }, { conversationId, signal }) {
      signal?.throwIfAborted()
      return {
        items: workflows.list()
          .filter(workflow => canAccessWorkflow(ctx.host, workflowDefinitionRef(workflow.name), conversationId) &&
            workflow.metadataError === undefined && matchesSearchQuery([workflow.name, workflow.description, workflow.whenToUse], query ?? ''))
          .slice(0, 50)
          .map(({ name, description }) => {
            const reference = workflowReference(name, description === undefined ? undefined : ctx.host.redact(description))
            const { id, label, hint, icon } = reference
            return { id, label, ...(hint !== undefined ? { hint } : {}), ...(icon !== undefined ? { icon } : {}), insertText: '', reference }
          }),
      }
    },
  })

  function checkDefinition({ provider, kind, id, range, expectedRevision, quote }: ContextReference, conversationId?: number) {
    const definition = workflowDefinitionRef(id)
    if (provider !== definition.provider || kind !== definition.kind || range || expectedRevision || quote || !SAFE_NAME.test(id)) {
      throw new HelmxError('validation_error', 'Invalid workflow definition reference', 400)
    }
    ctx.host.assertResourceAccess([definition], 'read', conversationId)
    return definition
  }
  ctx.provide<PluginContextResolver>(HELMX_CONTEXT_RESOLVER_CAPABILITY_ID, {
    assertBeforeCommit({ reference, conversationId }) { checkDefinition(reference, conversationId) },
    async resolve({ reference, conversation, purpose, maxBytes, signal }) {
      signal?.throwIfAborted()
      const definition = checkDefinition(reference, conversation.id)
      const workflow = workflows.get(reference.id)
      if (workflow.metadataError !== undefined) {
        throw new HelmxError('workflow_script_invalid', `工作流「${workflow.name}」元数据无效：${workflow.metadataError}`, 400)
      }
      const name = JSON.stringify(workflow.name)
      const access = `Read source or full metadata on demand with builtin:workflow.get({ name: ${name} }) via run_action.`
      const instructions = purpose === 'input' && canAccessWorkflow(ctx.host, definition, conversation.id, 'run')
        ? `A workflow reference provides context only. Explain, compare, reference, or discuss requested edits without launching it. For a bare reference, offer help. When the user requests a run, call builtin:workflow.run (or run_graph / SubagentWorkflow) with reference: ${name} and any arguments you can infer. The approval card lets the user fill in missing values and edit the proposed arguments. After refusal, cancellation or expiry, stop and wait for a new human request.`
        : 'Read-only workflow metadata. This reference does not authorize a run.'
      const fields = [
        `Name: ${workflow.name}`,
        ...(workflow.inputSchema !== undefined ? [`Input Schema: ${JSON.stringify(workflow.inputSchema)}`] : ['Input Schema: none declared']),
        ...(workflow.description !== undefined ? [`Description: ${workflow.description}`] : []),
        ...(workflow.whenToUse !== undefined ? [`When to use: ${workflow.whenToUse}`] : []),
      ].map((field) => escapeXml(ctx.host.redact(field)))
      const content: string[] = []
      let remaining = maxBytes
      let totalBytes = 0
      for (const line of fields) {
        const size = Buffer.byteLength(line) + 1
        totalBytes += size
        if (size > remaining) continue
        content.push(line)
        remaining -= size
      }
      return {
        content: content.join('\n'),
        totalBytes: totalBytes - 1,
        contextHint: `${access} ${instructions}`,
        readMoreHint: `Some metadata exceeded the reference budget. ${access} ${instructions}`,
      }
    },
  })
}

export interface WorkflowLaunchConfirmation {
  target: ConversationSummary
  callerConversationId?: number
  name: string
  inputSchema?: JsonSchema
  args: unknown
  signal?: AbortSignal
}

const workflowArgsInputSchema: JsonSchema = {
  type: 'object',
  properties: { args: { title: 'Arguments', 'x-helmx': { title: { en: 'Arguments', 'zh-CN': '参数' }, widget: 'json' } } },
  additionalProperties: false,
}

export async function confirmWorkflowLaunch(ctx: HelmxPluginContext, launch: WorkflowLaunchConfirmation): Promise<unknown> {
  const { target, name, inputSchema, args, signal } = launch
  const { nodeId, cwd, profileId } = target
  // Keep the approval on the requesting turn so it cannot approve its own launch in another chat.
  const requester = launch.callerConversationId === undefined ? target : ctx.host.getConversation(launch.callerConversationId)
  signal?.throwIfAborted()
  const initialValues = assertJsonSafe(
    inputSchema === undefined ? (args === undefined ? {} : { args }) : (args === undefined ? {} : args),
    { path: 'initialValues', requirePlainObject: true, redact(value) {
      if (ctx.host.redact(value) !== value) {
        throw new HelmxError('workflow_approval_args_redacted', '工作流参数含有登记的机密，无法在审批卡中完整展示', 400)
      }
      return value
    } },
  ) as AskAnswers
  const timeout = AbortSignal.timeout(APPROVAL_TIMEOUT_MS)
  const askSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  const deadline = Date.now() + APPROVAL_TIMEOUT_MS
  const id = randomUUID()
  const stale = () => new HelmxError('workflow_approval_not_granted', `工作流「${name}」的运行请求未获批准`, 409, { askId: id })
  const location = `${requester.id === target.id ? '' : `#${target.id} `}${nodeId ?? 'local'}:${cwd} (${profileId})`
  if (ctx.host.redact(location) !== location) {
    throw new HelmxError('workflow_approval_target_redacted', '执行环境含有登记的机密，无法在审批卡中完整展示', 400)
  }
  let published = false
  const cancellationFailed = deferredTask<never>()
  const cancelPublishedAsk = () => {
    if (!published || !askSignal.aborted) return
    published = false
    void Promise.resolve().then(() => ctx.host.cancelAsk(id)).catch(cancellationFailed.reject)
  }
  // createAsk returns on settlement. The publication event closes the race with an abort during creation.
  const unsubscribe = ctx.host.onEvent('ask.upsert', (event) => {
    if (!isPlainObject(event) || !isPlainObject(event['ask']) || event['ask']['id'] !== id) return
    published = true
    cancelPublishedAsk()
  })
  using watch = watchTask({ signal: askSignal, onAbort: cancelPublishedAsk })
  watch.defer(unsubscribe)
  askSignal.throwIfAborted()
  const result = await Promise.race([ctx.host.createAsk({
    id,
    ownerPluginId: ctx.pluginId,
    conversationId: requester.id,
    expectedStateSeq: requester.stateChangeSeq,
    kind: 'approval',
    cancelOnRestart: true,
    title: { en: `Run workflow ${name}`, 'zh-CN': `运行工作流 ${name}` },
    description: { en: `Target ${location}`, 'zh-CN': `目标 ${location}` },
    hint: { en: 'This approval expires in 10 minutes.', 'zh-CN': '此审批 10 分钟后过期。' },
    inputSchema: inputSchema ?? workflowArgsInputSchema,
    initialValues,
    decisions: [
      { value: 'run', label: { en: 'Confirm and run', 'zh-CN': '确认并运行' }, validateAnswers: true },
      { value: 'reject', label: { en: 'Do not run', 'zh-CN': '不运行' }, validateAnswers: false },
    ],
  }), cancellationFailed.promise])
  signal?.throwIfAborted()
  if (timeout.aborted || Date.now() >= deadline || result.status !== 'answered' || result.decision !== 'run') throw stale()
  return inputSchema === undefined ? result.answers['args'] : result.answers
}
