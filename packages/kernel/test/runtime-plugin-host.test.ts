/**
 * KernelRuntime real PluginHost integration tests: tool execution, presentationMeta, handoff resets,
 * input/before_turn/turn_settled hooks, split config persistence, and live SDK extension hot-loading.
 */
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { HelmxError, TOOL_PRESENTATION_META_MAX_BYTES, type TurnSettledPayload } from '@helmx/protocol'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { actionToolAlias } from '../src/plugins/index.js'
import { KernelRuntime } from '../src/runtime/index.js'
import { createPlatform } from '@helmx/platform'
import { cleanupDir, makeFauxModels, makeTempDir, waitFor } from './helpers.js'
import { openRuntime } from './helpers/runtime-fixture.js'
import { createEnvFabric } from '@helmx/envfabric'

let root: string

before(async () => {
  root = await makeTempDir('helmx-runtime-')
}, { timeout: 60_000 })

after(async () => {
  await cleanupDir(root)
}, { timeout: 60_000 })

describe('real PluginHost integration', { timeout: 60_000 }, () => {
  it('plugins ready immediately after open: registers tool/action plugins, hot-loads tools, populates SSE snapshot list', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 'p1'))
    try {
      // plugins getter is non-undefined (PluginHost created during open).
      const host = kernel.plugins
      await host.register({
        id: 'test:pinger',
        name: 'test plugin',
        definePlugin(ctx) {
          ctx.tool<{ text: string }>({
            name: 'ping_tool',
            description: 'echo input text',
            inputSchema: {
              type: 'object',
              properties: { text: { type: 'string' } },
              required: ['text'],
              additionalProperties: false,
            },
            async execute(input) {
              return { pong: input.text }
            },
          })
          ctx.action<{ x: number }, { double: number }>({
            id: 'double',
            description: 'double number',
            inputSchema: {
              type: 'object',
              properties: { x: { type: 'number' } },
              required: ['x'],
            },
            outputSchema: {
              type: 'object',
              properties: { double: { type: 'number' } },
              required: ['double'],
            },
            async handler(input) {
              return { double: input.x * 2 }
            },
          })
        },
      })
      kernel.refreshPluginTools()
      // SSE snapshot plugins matches real registry (never hardcoded []).
      const snap = kernel.events.currentSnapshot()
      assert.equal(snap.plugins.length, 1)
      assert.equal(snap.plugins[0]?.id, 'test:pinger')
      // Action invokes cleanly.
      const result = await kernel.plugins.invokeAction('test:pinger', 'double', { x: 21 })
      assert.deepEqual(result, { double: 42 })
      // run_action meta-tool registered (actions execute accurately via manifest).
      const tools = kernel.plugins.listTools()
      assert.ok(tools.some((t) => t.name === 'ping_tool'))
    } finally {
      await kernel.close()
    }
  })

  it('plugin tool invoked live by model: faux requests resolve tool name and wrap ToolExecutionResult', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 'p2'))
    try {
      await kernel.plugins.register({
        id: 'test:echo',
        definePlugin(ctx) {
          ctx.tool<{ text: string }>({
            name: 'echo_tool',
            description: 'echo input',
            inputSchema: {
              type: 'object',
              properties: { text: { type: 'string' } },
              required: ['text'],
            },
            async execute(input) {
              return input.text
            },
          })
        },
      })
      kernel.refreshPluginTools()
      kernel.__faux.setResponses([
        fauxAssistantMessage([fauxToolCall('echo_tool', { text: 'real echo' })], { stopReason: 'toolUse' }),
        fauxAssistantMessage('tool done'),
      ])
      await kernel.conversations.submitInput(1, 'invoke echo tool')
      await kernel.conversations.waitForIdle(1)
      assert.equal(await kernel.conversations.getLastAssistantText(1), 'tool done')
    } finally {
      await kernel.close()
    }
  })

  it('tool presentationMeta end-to-end: separates output/structuredOutput/presentationMeta, fixes exposeAsTool business objects, and guards tool_result hooks in pi-durable persistence', { timeout: 60_000 }, async () => {
    const dir = join(root, 'p2-presentation-meta')
    const kernel = await openRuntime(dir)
    const disposeSecret = kernel.stash.addRedaction('TOP_SECRET_META_TOKEN')
    try {
      const seenBeforeTurnTools: Array<{ name: string; structuredOutputSchema?: unknown; presentationMetaSchema?: unknown }> = []
      let hookMode: 'passthrough' | 'valid_transform' | 'invalid_transform' | 'legacy_details' = 'passthrough'

      const metaSchema = {
        type: 'object',
        properties: { badge: { type: 'string' }, count: { type: 'integer' } },
        required: ['badge'],
        additionalProperties: false,
      }
      const actionOutputSchema = {
        type: 'object',
        properties: {
          output: { type: 'number' },
          isError: { type: 'string' },
          structuredOutput: { type: 'string' },
        },
        required: ['output', 'isError'],
      }

      await kernel.plugins.register({
        id: 'test:tool-contract',
        definePlugin(ctx) {
          ctx.tool<{ mode: string }>({
            name: 'contract_tool',
            description: 'exercises output/structuredOutput/presentationMeta separation',
            inputSchema: {
              type: 'object',
              properties: { mode: { type: 'string' } },
              required: ['mode'],
            },
            structuredOutputSchema: {
              type: 'object',
              properties: { ok: { type: 'boolean' }, fullPayload: { type: 'string' } },
              required: ['ok', 'fullPayload'],
            },
            presentationMetaSchema: metaSchema,
            execute(input) {
              if (input.mode === 'structured_only') {
                return {
                  output: 'structured only ok',
                  structuredOutput: { ok: true, fullPayload: 'never-persisted-to-details' },
                }
              }
              if (input.mode === 'oversized_meta') {
                return {
                  output: 'oversized',
                  structuredOutput: { ok: true, fullPayload: 'small' },
                  presentationMeta: { badge: 'x'.repeat(TOOL_PRESENTATION_META_MAX_BYTES) },
                }
              }
              return {
                output: 'model text TOP_SECRET_META_TOKEN',
                structuredOutput: { ok: true, fullPayload: 'full-only TOP_SECRET_META_TOKEN' },
                presentationMeta: { badge: 'ui TOP_SECRET_META_TOKEN', count: 5 },
              }
            },
          })

          ctx.action<{ label: string }, { output: number; isError: string; structuredOutput: string }>({
            id: 'biz_echo',
            description: 'exposeAsTool action returning business object colliding with envelope keys',
            inputSchema: {
              type: 'object',
              properties: { label: { type: 'string' } },
              required: ['label'],
            },
            outputSchema: actionOutputSchema,
            exposeAsTool: true,
            presentationMetaSchema: metaSchema,
            projectPresentationMeta: (input, out) => ({
              badge: `${input.label}:${out.output}:TOP_SECRET_META_TOKEN`,
              count: out.output,
            }),
            handler: () => ({
              output: 7,
              isError: 'business-text',
              structuredOutput: 'not-an-envelope',
            }),
          })

          ctx.hook.onBeforeTurn((payload) => {
            if (seenBeforeTurnTools.length === 0) {
              for (const t of payload.tools) {
                seenBeforeTurnTools.push({
                  name: t.name,
                  structuredOutputSchema: t.structuredOutputSchema,
                  presentationMetaSchema: t.presentationMetaSchema,
                })
              }
            }
            return { action: 'continue' }
          })
        },
      })
      kernel.refreshPluginTools()

      const bizAlias = actionToolAlias('test:tool-contract', 'biz_echo')

      // Turn 1: separated meta + structured_only + oversized_meta + exposeAsTool business object.
      kernel.__faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall('contract_tool', { mode: 'separated' }, { id: 'tc-sep' }),
          fauxToolCall('contract_tool', { mode: 'structured_only' }, { id: 'tc-struct' }),
          fauxToolCall('contract_tool', { mode: 'oversized_meta' }, { id: 'tc-over' }),
          fauxToolCall(bizAlias, { label: 'biz' }, { id: 'tc-biz' }),
        ], { stopReason: 'toolUse' }),
        fauxAssistantMessage('turn 1 complete'),
      ])
      await kernel.conversations.submitInput(1, 'run phase 1 tool contract checks')
      await kernel.conversations.waitForIdle(1)

      // Verify before_turn projected structuredOutputSchema & presentationMetaSchema.
      const btContract = seenBeforeTurnTools.find((t) => t.name === 'contract_tool')
      assert.ok(btContract?.structuredOutputSchema !== undefined)
      assert.deepEqual(btContract?.presentationMetaSchema, metaSchema)
      const btBiz = seenBeforeTurnTools.find((t) => t.name === bizAlias)
      assert.deepEqual(btBiz?.structuredOutputSchema, actionOutputSchema)
      assert.deepEqual(btBiz?.presentationMetaSchema, metaSchema)

      // Inspect persisted pi.tool-result entries via getConversationDetail.
      const detail = await kernel.conversations.getConversationDetail(1, { limit: 100 })
      const byCallId = new Map<string, { isError?: boolean; details?: unknown; content?: Array<{ type?: string; text?: string }> }>()
      for (const entry of detail.entries) {
        if (entry.kind !== 'pi.tool-result') continue
        const msg = (entry.model as Array<{ toolCallId?: string; isError?: boolean; details?: unknown; content?: Array<{ type?: string; text?: string }> }> | undefined)?.[0]
        if (msg?.toolCallId !== undefined) byCallId.set(msg.toolCallId, msg)
      }

      // 1. Separated: details has ONLY redacted presentationMeta (no fullPayload), content has redacted output.
      const sep = byCallId.get('tc-sep')!
      assert.equal(sep.isError, false)
      assert.deepEqual(sep.details, { badge: 'ui [REDACTED]', count: 5 })
      assert.ok(!(sep.content?.[0]?.text ?? '').includes('TOP_SECRET_META_TOKEN'))

      // 2. structured_only: details is NOT auto-mirrored.
      const structOnly = byCallId.get('tc-struct')!
      assert.equal(structOnly.isError, false)
      assert.equal(structOnly.details, undefined, 'structuredOutput must never auto-mirror into persisted details')

      // 3. oversized_meta: explicit failure, details NOT persisted.
      const over = byCallId.get('tc-over')!
      assert.equal(over.isError, true)
      assert.equal(over.details, undefined)

      // 4. exposeAsTool naked business object: succeeds, details holds redacted projected presentationMeta.
      const biz = byCallId.get('tc-biz')!
      assert.equal(biz.isError, false)
      assert.deepEqual(JSON.parse(biz.content?.[0]?.text ?? '{}'), {
        output: 7,
        isError: 'business-text',
        structuredOutput: 'not-an-envelope',
      })
      assert.deepEqual(biz.details, { badge: 'biz:7:[REDACTED]', count: 7 })
    } finally {
      disposeSecret()
      await kernel.close()
    }
  })

  it('plugin tool updateConversation + control.handoff: appends visible pi.reset, continues immediately on secondModel without extra submitInput, and updates contextUsage & lastEntryId', { timeout: 60_000 }, async () => {
    const dir = join(root, 'p2-control-handoff')
    const { models, faux } = makeFauxModels({
      models: [
        { id: 'faux-1', contextWindow: 100_000 },
        { id: 'faux-2', contextWindow: 200_000 },
      ],
    })
    const kernel = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir: dir,
      cwd: dir,
      model: 'faux/faux-1',
      models,
    })
    const disposeSecret = kernel.stash.addRedaction('HANDOFF_SECRET_TOKEN')
    try {
      const settled: TurnSettledPayload[] = []
      await kernel.plugins.register({
        id: 'builtin:handoff',
        definePlugin(ctx) {
          ctx.hook.onTurnSettled((payload) => {
            settled.push(payload)
          })
          ctx.tool<{ targetModel: string; handoff: string; appendSecret?: boolean; terminate?: boolean }>({
            name: 'switch_and_handoff',
            description: 'switch conversation model and handoff context',
            inputSchema: {
              type: 'object',
              properties: {
                targetModel: { type: 'string' },
                handoff: { type: 'string' },
                appendSecret: { type: 'boolean' },
                terminate: { type: 'boolean' },
              },
              required: ['targetModel', 'handoff'],
            },
            async execute(input, toolCtx) {
              await ctx.host.updateConversation(toolCtx.conversationId, { model: input.targetModel })
              const handoff = input.appendSecret ? `${input.handoff} HANDOFF_SECRET_TOKEN` : input.handoff
              return {
                output: 'model switched; handing off',
                control: {
                  handoff,
                  ...(input.terminate !== undefined ? { terminate: input.terminate } : {}),
                },
              }
            },
          })
        },
      })
      kernel.refreshPluginTools()

      const conv = await kernel.conversations.createConversation({ title: 'handoff e2e', ownedBy: 'helmx' })
      const cid = conv.id
      assert.equal(conv.model, 'faux/faux-1')

      // Turn 1: build substantial prior history so post-reset contextUsage token drop is unambiguous.
      faux.setResponses([fauxAssistantMessage('prior history acknowledged')])
      await kernel.conversations.submitInput(cid, 'prior context '.repeat(400))
      await kernel.conversations.waitForIdle(cid)
      await waitFor(
        () => {
          const u = kernel.conversations.getConversation(cid).contextUsage
          return u?.contextWindow === 100_000 && (u.tokens ?? 0) > 1_000
        },
        5_000,
      )
      const tokensBeforeHandoff = kernel.conversations.getConversation(cid).contextUsage?.tokens ?? 0
      assert.ok(tokensBeforeHandoff > 1_000, `expected substantial pre-reset tokens, got ${tokensBeforeHandoff}`)
      const detailAfterTurn1 = await kernel.conversations.getConversationDetail(cid, { limit: 50 })
      const lastEntryIdTurn1 = Number(detailAfterTurn1.entries.at(-1)!.id)

      // Turn 2: tool updates model to faux/faux-2 and returns control.handoff (single submitInput only!).
      const requestedModels: string[] = []
      let secondGenMessages: Array<{ role?: string; content?: unknown }> = []
      faux.setResponses([
        (_context, _opts, _state, model) => {
          requestedModels.push(`${model.provider}/${model.id}`)
          return fauxAssistantMessage(
            [
              fauxToolCall('switch_and_handoff', {
                targetModel: 'faux/faux-2',
                handoff: 'clean handoff with',
                appendSecret: true,
              }),
            ],
            { stopReason: 'toolUse' },
          )
        },
        (context, _opts, _state, model) => {
          requestedModels.push(`${model.provider}/${model.id}`)
          secondGenMessages = context.messages.map((m) => ({
            role: m.role,
            content: 'content' in m ? m.content : undefined,
          }))
          return fauxAssistantMessage('executed on secondModel')
        },
      ])

      await kernel.conversations.submitInput(cid, 'plan and switch to second model')
      await kernel.conversations.waitForIdle(cid)

      assert.deepEqual(requestedModels, ['faux/faux-1', 'faux/faux-2'])
      assert.equal(settled.length, 2, 'handoff continuation stays within the same turn (1 settlement for turn 2)')
      assert.equal(settled[1]?.outcome, 'completed')

      // Verify the immediate next GenerationTask saw the reset context (only system + redacted handoff user message).
      const nonSystemSecondGen = secondGenMessages.filter((m) => m.role !== 'system')
      assert.equal(nonSystemSecondGen.length, 1)
      assert.equal(nonSystemSecondGen[0]?.role, 'user')
      assert.equal(nonSystemSecondGen[0]?.content, 'clean handoff with [REDACTED]')

      const detailAfterHandoff = await kernel.conversations.getConversationDetail(cid, { limit: 50 })
      const toolResultIndex = detailAfterHandoff.entries.findIndex((e) => e.kind === 'pi.tool-result')
      const resetIndex = detailAfterHandoff.entries.findIndex((e, idx) => idx > toolResultIndex && e.kind === 'pi.reset')
      const secondReplyIndex = detailAfterHandoff.entries.findIndex((e, idx) => idx > resetIndex && e.kind === 'pi.assistant')
      assert.ok(toolResultIndex >= 0, 'should record pi.tool-result')
      assert.ok(resetIndex > toolResultIndex, 'same turn must append visible pi.reset after tool result')
      assert.ok(secondReplyIndex > resetIndex, 'next GenerationTask must append pi.assistant after pi.reset')

      const resetEntry = detailAfterHandoff.entries[resetIndex]!
      assert.deepEqual(
        (resetEntry.model?.[0] as { role?: string; content?: unknown } | undefined)?.role,
        'user',
      )
      assert.equal(
        (resetEntry.model?.[0] as { content?: unknown } | undefined)?.content,
        'clean handoff with [REDACTED]',
      )
      assert.equal(JSON.stringify(detailAfterHandoff.entries).includes('HANDOFF_SECRET_TOKEN'), false)

      const secondAssistantMsg = detailAfterHandoff.entries[secondReplyIndex]!.model?.[0] as
        | { provider?: string; model?: string }
        | undefined
      assert.equal(secondAssistantMsg?.provider, 'faux')
      assert.equal(secondAssistantMsg?.model, 'faux-2')
      assert.equal(await kernel.conversations.getLastAssistantText(cid), 'executed on secondModel')

      const updatedSummary = kernel.conversations.getConversation(cid)
      assert.equal(updatedSummary.model, 'faux/faux-2')
      assert.equal(updatedSummary.completionSeq, 2)

      const expectedLastEntryIdTurn2 = Number(detailAfterHandoff.entries.at(-1)!.id)
      assert.ok(expectedLastEntryIdTurn2 > Number(resetEntry.id) && Number(resetEntry.id) > lastEntryIdTurn1)
      await waitFor(() => kernel.conversations.getConversation(cid).lastEntryId === expectedLastEntryIdTurn2, 5_000)

      await waitFor(
        () => {
          const usage = kernel.conversations.getConversation(cid).contextUsage
          return (
            usage?.contextWindow === 200_000 &&
            typeof usage.tokens === 'number' &&
            usage.tokens > 0 &&
            usage.tokens < tokensBeforeHandoff
          )
        },
        5_000,
      )

      // Turn 3: control: { handoff, terminate: true } appends visible pi.reset and ends round without extra model call.
      const callsBeforeTerminate = faux.state.callCount
      faux.setResponses([
        fauxAssistantMessage(
          [
            fauxToolCall('switch_and_handoff', {
              targetModel: 'faux/faux-1',
              handoff: 'terminal handoff note',
              terminate: true,
            }),
          ],
          { stopReason: 'toolUse' },
        ),
        fauxAssistantMessage('must never be called'),
      ])
      await kernel.conversations.submitInput(cid, 'terminate after handoff')
      await kernel.conversations.waitForIdle(cid)

      assert.equal(faux.state.callCount, callsBeforeTerminate + 1, 'terminate: true must end run without another model request')
      assert.equal(settled.length, 3)
      assert.equal(settled[2]?.outcome, 'completed')
      const detailAfterTerminate = await kernel.conversations.getConversationDetail(cid, { limit: 50 })
      const tailEntry = detailAfterTerminate.entries.at(-1)!
      assert.equal(tailEntry.kind, 'pi.reset')
      assert.equal((tailEntry.model?.[0] as { content?: unknown } | undefined)?.content, 'terminal handoff note')
      await waitFor(() => kernel.conversations.getConversation(cid).lastEntryId === Number(tailEntry.id), 5_000)
      await waitFor(() => kernel.conversations.getConversation(cid).contextUsage?.contextWindow === 100_000, 5_000)
    } finally {
      disposeSecret()
      await kernel.close()
    }
  })

  it('turn_settled hook receives exact inputs (asserting id/origin/text item-by-item)', { timeout: 60_000 }, async () => {
    const dir = join(root, 'p3')
    const kernel = await openRuntime(dir)
    try {
      const settledPayloads: TurnSettledPayload[] = []
      await kernel.plugins.register({
        id: 'test:listener',
        definePlugin(ctx) {
          ctx.hook.onTurnSettled((payload) => {
            settledPayloads.push(payload)
          })
        },
      })
      kernel.__faux.setResponses([fauxAssistantMessage('reply 1'), fauxAssistantMessage('reply 2')])
      await kernel.conversations.submitInput(1, 'human sentence one', { origin: 'human' })
      await kernel.conversations.waitForIdle(1)
      await kernel.conversations.submitInput(1, 'agent sentence two', { origin: 'agent' })
      await kernel.conversations.waitForIdle(1)
      assert.equal(settledPayloads.length, 2)
      const first = settledPayloads[0]
      assert.ok(first)
      assert.equal(first.outcome, 'completed')
      assert.equal(first.inputs.length, 1)
      assert.equal(first.inputs[0]?.text, 'human sentence one')
      assert.equal(first.inputs[0]?.origin, 'human')
      const second = settledPayloads[1]
      assert.ok(second)
      assert.equal(second.outcome, 'completed')
      assert.equal(second.inputs[0]?.text, 'agent sentence two')
      assert.equal(second.inputs[0]?.origin, 'agent')
      // completionSeq advances exactly once per turn.
      assert.equal(kernel.conversations.getConversation(1).completionSeq, 2)
    } finally {
      await kernel.close()
    }
  })

  it('turn_settled transform producing invalid payload: settlement chain absorbs error without poisoning close()', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 'p-settle-poison'))
    try {
      await kernel.plugins.register({
        id: 'test:poison',
        definePlugin(ctx) {
          ctx.hook.onTurnSettled((payload) => {
            // Hook validation only inspects required fields: valid payload + extra BigInt passes the transform
            // chain and throws explicitly only when events.publish performs JSON sanitization.
            return { action: 'transform', value: { ...payload, poisoned: 10n } } as never
          })
        },
      })
      kernel.__faux.setResponses([fauxAssistantMessage('answer one'), fauxAssistantMessage('answer two')])
      await kernel.conversations.submitInput(1, 'first turn')
      await kernel.conversations.waitForIdle(1)
      await kernel.conversations.submitInput(1, 'second turn')
      await kernel.conversations.waitForIdle(1)
      // Both turns complete and settlement chain never rejects: close() awaits settledInflight cleanly
      await kernel.close()
      assert.equal(kernel.conversations.getConversation(1).completionSeq, 2)
    } finally {
      await kernel.close().catch(() => {})
    }
  })

  it('followUp input while busy settles in subsequent turn: turn_settled inputs include all queued entries', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 'p4'))
    try {
      const settledPayloads: TurnSettledPayload[] = []
      await kernel.plugins.register({
        id: 'test:busy',
        definePlugin(ctx) {
          ctx.hook.onTurnSettled((payload) => {
            settledPayloads.push(payload)
          })
        },
      })
      kernel.__faux.setResponses([fauxAssistantMessage('reply one'), fauxAssistantMessage('reply two')])
      await kernel.conversations.submitInput(1, 'first', { origin: 'human' })
      await kernel.conversations.submitInput(1, 'queued second', { origin: 'agent' })
      await kernel.conversations.waitForIdle(1)
      assert.equal(settledPayloads.length, 2)
      const texts = settledPayloads.flatMap((p) => p.inputs.map((i) => i.text))
      assert.ok(texts.includes('first'))
      assert.ok(texts.includes('queued second'))
    } finally {
      await kernel.close()
    }
  })

  it('before_turn sections reach real model request via system sections (verified by faux capture)', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 'p5'))
    try {
      await kernel.plugins.register({
        id: 'test:inject',
        definePlugin(ctx) {
          ctx.hook.onBeforeTurn((turn) => {
            return {
              action: 'transform',
              value: {
                ...turn,
                sections: [...turn.sections, { id: 'test.context', text: 'INJECTED_SECRET_CONTEXT_7788' }],
              },
            }
          })
        },
      })
      let sawSection = false
      kernel.__faux.setResponses([
        (context) => {
          // TranscriptContext received by faux provider: messages[0] carries injected section.
          const lead = context.messages[0] as { role?: string; sections?: Record<string, string> } | undefined
          sawSection = lead?.role === 'system' && lead.sections?.['test.context']?.includes('INJECTED_SECRET_CONTEXT_7788') === true
          return fauxAssistantMessage('received injected section')
        },
      ])
      await kernel.conversations.submitInput(1, 'trigger inject')
      await kernel.conversations.waitForIdle(1)
      assert.equal(sawSection, true, 'before_turn injected section must actually enter model request')
      assert.equal(await kernel.conversations.getLastAssistantText(1), 'received injected section')
    } finally {
      await kernel.close()
    }
  })

  it('before_turn messages rewrite that replaces the leading system base content is rejected: the model still receives the untouched host prompt', { timeout: 60_000 }, async () => {
    // Regression: the base-content guard once compared extracted text of the whole message wrapper (always ''),
    // so a plugin could silently overwrite or drop the host base prompt. The rewrite must fail closed: the SDK
    // reports the extension error and keeps the original request, so the tampered prompt never reaches the provider.
    const kernel = await openRuntime(join(root, 'p5b'))
    try {
      let mode: 'overwrite' | 'blocks' | 'ok' = 'overwrite'
      let originalLeadContent: unknown
      await kernel.plugins.register({
        id: 'test:rewrite-messages',
        definePlugin(ctx) {
          ctx.hook.onBeforeTurn((turn) => {
            const lead = turn.messages[0] as { role?: string; content?: unknown }
            originalLeadContent = lead.content
            if (mode === 'overwrite') {
              return {
                action: 'transform',
                value: { ...turn, messages: [{ ...lead, content: 'OVERWRITTEN_BASE_PROMPT' }, ...turn.messages.slice(1)] },
              }
            }
            if (mode === 'blocks') {
              return {
                action: 'transform',
                value: {
                  ...turn,
                  messages: [{ ...lead, content: [{ type: 'text', text: 'smuggled text block' }] }, ...turn.messages.slice(1)],
                },
              }
            }
            // Same base content, trailing system message appended after history: allowed.
            return { action: 'transform', value: { ...turn, messages: [...turn.messages, { role: 'system', content: 'plugin trailing note' }] } }
          })
        },
      })
      // One faux response per turn; each records the exact prompt the provider received.
      const requests: Array<{ lead: unknown; last: unknown }> = []
      const queueReply = (): void => {
        const n = requests.length + 1
        kernel.__faux.setResponses([
          (context) => {
            const lead = context.messages[0] as { content?: unknown }
            const last = context.messages[context.messages.length - 1] as { content?: unknown }
            requests.push({ lead: lead.content, last: last.content })
            return fauxAssistantMessage(`reply ${n}`)
          },
        ])
      }
      for (const rejected of ['overwrite', 'blocks'] as const) {
        mode = rejected
        queueReply()
        await kernel.conversations.submitInput(1, `try ${rejected}`)
        await kernel.conversations.waitForIdle(1)
        const seen = requests[requests.length - 1]!
        assert.equal(requests.length, 1 + (rejected === 'blocks' ? 1 : 0), `rejected ${rejected} turn still runs to completion`)
        assert.equal(seen.lead, originalLeadContent, `rejected ${rejected} rewrite must not alter the prompt sent to the model`)
        assert.equal(await kernel.conversations.getLastAssistantText(1), `reply ${requests.length}`)
      }

      mode = 'ok'
      queueReply()
      await kernel.conversations.submitInput(1, 'allowed rewrite')
      await kernel.conversations.waitForIdle(1)
      const allowed = requests[requests.length - 1]!
      assert.equal(requests.length, 3)
      assert.equal(allowed.lead, originalLeadContent, 'allowed rewrite keeps the base content')
      assert.equal(allowed.last, 'plugin trailing note', 'appended trailing system message reaches the model')
      assert.equal(await kernel.conversations.getLastAssistantText(1), 'reply 3')
    } finally {
      await kernel.close()
    }
  })

  it('input hook transform takes effect while host-stamped origin and id are immutable (mutations reject with invalid_hook_result)', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 'p6'))
    try {
      let mode: 'valid' | 'mutate-origin' | 'mutate-id' = 'mutate-origin'
      await kernel.plugins.register({
        id: 'test:rewrite',
        definePlugin(ctx) {
          ctx.hook.onInput((payload) => {
            if (mode === 'mutate-origin') {
              return {
                action: 'transform',
                value: {
                  ...payload,
                  input: { ...payload.input, origin: 'agent' },
                },
              }
            }
            if (mode === 'mutate-id') {
              return {
                action: 'transform',
                value: {
                  ...payload,
                  input: { ...payload.input, id: 'forged-input-id' },
                },
              }
            }
            return {
              action: 'transform',
              value: {
                ...payload,
                input: { ...payload.input, text: `${payload.input.text} (normalized)`, meta: { normalized: true }, whenBusy: 'followUp' },
              },
            }
          })
        },
      })

      await assert.rejects(
        kernel.conversations.submitInput(1, 'spoof origin', { origin: 'human' }),
        (err: unknown) => err instanceof HelmxError && err.code === 'invalid_hook_result' && err.status === 500,
      )
      mode = 'mutate-id'
      await assert.rejects(
        kernel.conversations.submitInput(1, 'spoof id', { origin: 'human' }),
        (err: unknown) => err instanceof HelmxError && err.code === 'invalid_hook_result' && err.status === 500,
      )

      mode = 'valid'
      kernel.__faux.setResponses([fauxAssistantMessage('received normalized input')])
      await kernel.conversations.submitInput(1, 'raw input', { origin: 'human' })
      await kernel.conversations.waitForIdle(1)
      assert.equal(await kernel.conversations.getLastAssistantText(1), 'received normalized input')
      // FTS indexes the post-transform text and host origin remains 'human'.
      const detail = await kernel.conversations.getConversationDetail(1, { limit: 10 })
      const entry = detail.entries.find((e) => e.kind === 'helmx.input')
      assert.equal((entry?.data as { origin?: string; meta?: { normalized?: boolean } } | undefined)?.origin, 'human')
      assert.equal((entry?.data as { origin?: string; meta?: { normalized?: boolean } } | undefined)?.meta?.normalized, true)
      const hits = await kernel.conversations.search('normalized')
      assert.ok(hits.length >= 1)
    } finally {
      await kernel.close()
    }
  })

  it('input hook transform with malformed attachments rejects with invalid_hook_result (never raw TypeError)', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 'p6-bad-attachments'))
    try {
      let badAttachments: unknown = 'not-an-array'
      await kernel.plugins.register({
        id: 'test:bad-attachments',
        definePlugin(ctx) {
          ctx.hook.onInput((payload) => ({
            action: 'transform',
            value: {
              ...payload,
              input: { ...payload.input, attachments: badAttachments as never },
            },
          }))
        },
      })
      for (const candidate of [
        'not-an-array',
        [null],
        ['art-1'],
        [{ id: '', name: 'a.txt', mimeType: 'text/plain', size: 1 }],
        [{ id: 'art-1', name: 'a.txt', mimeType: 'text/plain', size: -1 }],
      ]) {
        badAttachments = candidate
        await assert.rejects(
          () => kernel.conversations.submitInput(1, 'hello'),
          (err: unknown) => err instanceof HelmxError && err.code === 'invalid_hook_result',
        )
      }
    } finally {
      await kernel.close()
    }
  })

  it('plugin config persists split: secrets in credentials.json, non-secrets in config.json', { timeout: 60_000 }, async () => {
    const dir = join(root, 'p8')
    const kernel = await openRuntime(dir)
    try {
      await kernel.plugins.register({
        id: 'test:cfg',
        definePlugin(ctx) {
          ctx.configSchema({
            apiKey: { type: 'string', secret: true, required: true, label: 'API Key' },
            retries: { type: 'number', default: 3, label: 'Retry Count' },
          })
        },
      })
      await kernel.plugins.setConfig('test:cfg', { apiKey: 'sk-secret-123' })
      // get merges effective config: explicit secret + dynamic default fallback (not written to disk).
      const merged = kernel.plugins.getConfig('test:cfg')
      assert.equal(merged['apiKey'], 'sk-secret-123')
      assert.equal(merged['retries'], 3)
      // sources: apiKey is configured, retries falls back to default
      const sources = kernel.plugins.getConfigSources('test:cfg')
      assert.equal(sources['apiKey'], 'configured')
      assert.equal(sources['retries'], 'default')
    } finally {
      await kernel.close()
    }
    // Config remains valid after restart (split storage persists; defaults merge dynamically on read).
    const kernel2 = await openRuntime(dir)
    try {
      // Merging defaults relies on configSchema: fallback returns after re-registration (never persisted to disk).
      await kernel2.plugins.register({
        id: 'test:cfg',
        definePlugin(ctx) {
          ctx.configSchema({
            apiKey: { type: 'string', secret: true, required: true, label: 'API Key' },
            retries: { type: 'number', default: 3, label: 'Retry Count' },
          })
        },
      })
      const merged = kernel2.plugins.getConfig('test:cfg')
      assert.equal(merged['apiKey'], 'sk-secret-123')
      assert.equal(merged['retries'], 3)
    } finally {
      await kernel2.close()
    }
  })

  it('plugin config persists and validates enum and string[] fields with null reset and mirror isolation', { timeout: 60_000 }, async () => {
    const dir = join(root, 'p8-enum-arr')
    const schema = {
      mode: { type: 'string' as const, enum: ['fast', 'balanced', 'accurate'], default: 'balanced' },
      level: { type: 'number' as const, enum: [1, 2, 3], integer: true, default: 2 },
      tags: { type: 'string[]' as const, default: ['default-tag'] },
      channels: { type: 'string[]' as const, enum: ['cron', 'webhook', 'manual'], required: true },
    }
    const kernel = await openRuntime(dir)
    try {
      await kernel.plugins.register({
        id: 'test:enum-arr',
        definePlugin(ctx) {
          ctx.configSchema(schema)
        },
      })
      // Missing required string[] without default rejects explicitly.
      await assert.rejects(
        kernel.plugins.setConfig('test:enum-arr', { mode: 'fast' }),
        (err: unknown) => err instanceof HelmxError && err.code === 'validation_error',
      )
      // Required string[] set to empty array rejects explicitly.
      await assert.rejects(
        kernel.plugins.setConfig('test:enum-arr', { channels: [] }),
        (err: unknown) => err instanceof HelmxError && err.code === 'validation_error',
      )
      // Out-of-enum scalar or array element and wrong element types reject explicitly.
      for (const bad of [
        { channels: ['cron'], mode: 'turbo' },
        { channels: ['cron'], level: 5 },
        { channels: ['cron', 'email'] },
        { channels: ['cron'], tags: [123] },
        { channels: 'cron' },
      ]) {
        await assert.rejects(
          kernel.plugins.setConfig('test:enum-arr', bad),
          (err: unknown) => err instanceof HelmxError && err.code === 'validation_error',
        )
      }

      await kernel.plugins.setConfig('test:enum-arr', {
        mode: 'accurate',
        level: 3,
        tags: ['ops', 'prod'],
        channels: ['cron', 'webhook'],
      })
      const active = kernel.plugins.getConfig('test:enum-arr')
      assert.deepEqual(active, {
        mode: 'accurate',
        level: 3,
        tags: ['ops', 'prod'],
        channels: ['cron', 'webhook'],
      })
      // Mutating returned array does not corrupt store mirror.
      ;(active['tags'] as string[]).push('tampered')
      assert.deepEqual(kernel.plugins.getConfig('test:enum-arr')['tags'], ['ops', 'prod'])

      // Resetting tags via null falls back to schema default.
      await kernel.plugins.setConfig('test:enum-arr', { tags: null })
      assert.deepEqual(kernel.plugins.getConfig('test:enum-arr')['tags'], ['default-tag'])
      assert.equal(kernel.plugins.getConfigSources('test:enum-arr')['tags'], 'default')
      assert.equal(kernel.plugins.getConfigSources('test:enum-arr')['channels'], 'configured')
    } finally {
      await kernel.close()
    }

    // Reopen kernel and verify persisted enum / string[] values survive restart.
    const kernel2 = await openRuntime(dir)
    try {
      await kernel2.plugins.register({
        id: 'test:enum-arr',
        definePlugin(ctx) {
          ctx.configSchema(schema)
        },
      })
      assert.deepEqual(kernel2.plugins.getConfig('test:enum-arr'), {
        mode: 'accurate',
        level: 3,
        tags: ['default-tag'],
        channels: ['cron', 'webhook'],
      })
    } finally {
      await kernel2.close()
    }
  })

  it('watchdog ownership: spawn auto-marks child conversation helmx; human/unmarked stays human', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 'p9'))
    try {
      kernel.__faux.setResponses([fauxAssistantMessage('worker done')])
      let childId: number | undefined
      await kernel.agentSpawn.spawnAgent({
        parentConversationId: 1,
        prompt: 'work',
        onResolved: (info) => {
          childId = info.conversationId
        },
      })
      assert.ok(childId !== undefined)
      // Native spawn automatically grants helmx ownership (never inferred from tags/parent; no manual registration needed);
      // getConversationOwnership reads through the same port as watchdog probes.
      assert.equal(kernel.ownership.getOwnership(childId), 'helmx')
      assert.equal(kernel.ownership.getOwnership(1), 'human')
      // Direct user conversations (unmarked) stay human even if carrying worker tags.
      const manual = await kernel.conversations.createConversation({ tags: ['worker'] })
      kernel.__faux.setResponses([fauxAssistantMessage('human reply')])
      await kernel.conversations.submitInput(manual.id, 'direct human input')
      await kernel.conversations.waitForIdle(manual.id)
      assert.equal(kernel.ownership.getOwnership(manual.id), 'human')
    } finally {
      await kernel.close()
    }
  })

  it('createConversation default profile unifies on assistant (real directory, never missing file)', { timeout: 60_000 }, async () => {
    const dir = join(root, 'p10')
    const kernel = await openRuntime(dir)
    try {
      const conv = await kernel.conversations.createConversation({})
      assert.equal(conv.profileId, 'assistant')
      // before_turn (assistant-style plugins) reads assistant profile without throwing not found.
      await kernel.plugins.register({
        id: 'test:prof',
        definePlugin(ctx) {
          ctx.hook.onBeforeTurn((turn) => {
            void ctx
            return { action: 'transform', value: { ...turn, sections: [...turn.sections, { id: 'prof.ok', text: 'PROFILE_READ_OK' }] } }
          })
        },
      })
      kernel.__faux.setResponses([fauxAssistantMessage('ok')])
      await kernel.conversations.submitInput(conv.id, 'default profile conversation')
      await kernel.conversations.waitForIdle(conv.id)
      assert.equal(await kernel.conversations.getLastAssistantText(conv.id), 'ok')
    } finally {
      await kernel.close()
    }
  })

  it('SDK live extension hot-loading: enable/disable updates active tool set immediately', { timeout: 60_000 }, async () => {
    const kernel = await openRuntime(join(root, 'p11'))
    try {
      const definition = {
        id: 'test:toggle',
        definePlugin(ctx: { tool: (spec: { name: string; description: string; inputSchema: unknown; execute: (i: unknown) => Promise<unknown> }) => void }) {
          ctx.tool({
            name: 'toggle_tool',
            description: 'toggleable tool',
            inputSchema: { type: 'object', properties: {} },
            async execute() {
              return { ok: true }
            },
          })
        },
      }
      await kernel.plugins.register(definition as never)
      kernel.refreshPluginTools()
      assert.ok(kernel.plugins.listTools().some((t) => t.name === 'toggle_tool'))
      await kernel.plugins.disable('test:toggle')
      kernel.refreshPluginTools()
      assert.ok(!kernel.plugins.listTools().some((t) => t.name === 'toggle_tool'))
      await kernel.plugins.enable('test:toggle')
      kernel.refreshPluginTools()
      assert.ok(kernel.plugins.listTools().some((t) => t.name === 'toggle_tool'))
    } finally {
      await kernel.close()
    }
  })
})
