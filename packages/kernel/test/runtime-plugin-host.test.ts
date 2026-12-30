/**
 * KernelRuntime real PluginHost integration tests: tool execution, presentationMeta, handoff resets,
 * input/before_turn/turn_settled hooks, split config persistence, ownership, and live extension hot-loading.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { fauxAssistantMessage, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import { CONVERSATION_INITIALIZER_CAPABILITY_ID, CONVERSATION_MEMBERSHIP_CAPABILITY_ID, TOOL_PRESENTATION_META_MAX_BYTES, type ConversationInitializerCapability, type ConversationMembershipCapability } from '@helmx/protocol'
import { actionToolAlias } from '../src/plugins/index.js'
import { systemSectionsOf } from '../src/runtime/hook-projection.js'
import { withResource, fauxToolMsg, assertRejectsCode, useTempDir, waitFor } from './helpers.js'
import { collectSettled } from './helpers/conv-fixture.js'
import { submitAndWait, openRuntime, openTestRuntime, type TestRuntime } from './helpers/runtime-fixture.js'
import { spawnChild } from './helpers/spawn-fixture.js'
import { makeTestPlugin } from './helpers/plugin-fixture.js'

const META_SCHEMA = {
  type: 'object',
  properties: { badge: { type: 'string' }, count: { type: 'integer' } },
  required: ['badge'],
  additionalProperties: false,
}

describe('real PluginHost integration', () => {
  it('registers tools/actions, populates SSE snapshot, executes live model tool calls, and hot-toggles extensions', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-ph-' })
    await kernel.plugins.register({
      id: 'test:pinger',
      name: 'test plugin',
      definePlugin(ctx) {
        ctx.tool<{ text: string }>({
          name: 'ping_tool', description: 'echo input text',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
          async execute(input) { return { pong: input.text } },
        })
        ctx.action<{ x: number }, { double: number }>({
          id: 'double', description: 'double number',
          inputSchema: { type: 'object', properties: { x: { type: 'number' } }, required: ['x'] },
          outputSchema: { type: 'object', properties: { double: { type: 'number' } }, required: ['double'] },
          async handler(input) { return { double: input.x * 2 } },
        })
      },
    })
    kernel.refreshPluginTools()

    const snap = kernel.events.currentSnapshot()
    assert.equal(snap.plugins.length, 1)
    assert.equal(snap.plugins[0]?.id, 'test:pinger')
    assert.deepEqual(await kernel.plugins.invokeAction('test:pinger', 'double', { x: 21 }), { double: 42 })
    assert.ok(kernel.plugins.listTools().some((tl) => tl.name === 'ping_tool'))

    kernel.__faux.setResponses([
      fauxToolMsg('ping_tool', { text: 'real echo' }),
      fauxAssistantMessage('tool done'),
    ])
    await submitAndWait(kernel.conversations, 1, 'invoke ping tool')
    assert.equal(await kernel.conversations.getLastAssistantText(1), 'tool done')

    // Enable/disable hot-updates active tool set immediately
    await kernel.plugins.disable('test:pinger')
    kernel.refreshPluginTools()
    assert.equal(kernel.plugins.listTools().some((tl) => tl.name === 'ping_tool'), false)
    await kernel.plugins.enable('test:pinger')
    kernel.refreshPluginTools()
    assert.equal(kernel.plugins.listTools().some((tl) => tl.name === 'ping_tool'), true)
  })

  it('tool presentationMeta e2e: separates output/structuredOutput/presentationMeta, fixes exposeAsTool objects, guards persistence', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-ph-meta-' })
    t.onTestFinished(kernel.stash.addRedaction('TOP_SECRET_META_TOKEN'))
    const seenBeforeTurnTools: Array<{ name: string; structuredOutputSchema?: unknown; presentationMetaSchema?: unknown }> = []
    const actionOutputSchema = {
      type: 'object',
      properties: { output: { type: 'number' }, isError: { type: 'string' }, structuredOutput: { type: 'string' } },
      required: ['output', 'isError'],
    }

    await kernel.plugins.register(makeTestPlugin('test:tool-contract', (ctx) => {
      ctx.tool<{ mode: string }>({
        name: 'contract_tool', description: 'tool contract check',
        inputSchema: { type: 'object', properties: { mode: { type: 'string' } }, required: ['mode'] },
        structuredOutputSchema: {
          type: 'object', properties: { ok: { type: 'boolean' }, fullPayload: { type: 'string' } }, required: ['ok', 'fullPayload'],
        },
        presentationMetaSchema: META_SCHEMA,
        execute(input) {
          if (input.mode === 'structured_only') {
            return { output: 'structured only ok', structuredOutput: { ok: true, fullPayload: 'never-persisted-to-details' } }
          }
          if (input.mode === 'oversized_meta') {
            return {
              output: 'oversized', structuredOutput: { ok: true, fullPayload: 'small' },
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
        id: 'biz_echo', description: 'colliding business object',
        inputSchema: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'] },
        outputSchema: actionOutputSchema, exposeAsTool: true, presentationMetaSchema: META_SCHEMA,
        projectPresentationMeta: (input, out) => ({ badge: `${input.label}:${out.output}:TOP_SECRET_META_TOKEN`, count: out.output }),
        handler: () => ({ output: 7, isError: 'business-text', structuredOutput: 'not-an-envelope' }),
      })
      ctx.hook.onBeforeTurn((payload) => {
        if (seenBeforeTurnTools.length === 0) {
          for (const tl of payload.tools) {
            seenBeforeTurnTools.push({ name: tl.name, structuredOutputSchema: tl.structuredOutputSchema, presentationMetaSchema: tl.presentationMetaSchema })
          }
        }
        return { action: 'continue' }
      })
    }))
    kernel.refreshPluginTools()
    const bizAlias = actionToolAlias('test:tool-contract', 'biz_echo')

    kernel.__faux.setResponses([
      fauxAssistantMessage([
        fauxToolCall('contract_tool', { mode: 'separated' }, { id: 'tc-sep' }),
        fauxToolCall('contract_tool', { mode: 'structured_only' }, { id: 'tc-struct' }),
        fauxToolCall('contract_tool', { mode: 'oversized_meta' }, { id: 'tc-over' }),
        fauxToolCall(bizAlias, { label: 'biz' }, { id: 'tc-biz' }),
      ], { stopReason: 'toolUse' }),
      fauxAssistantMessage('turn 1 complete'),
    ])
    await submitAndWait(kernel.conversations, 1, 'run phase 1 tool contract checks')

    const btContract = seenBeforeTurnTools.find((tl) => tl.name === 'contract_tool')
    assert.ok(btContract?.structuredOutputSchema !== undefined)
    assert.deepEqual(btContract?.presentationMetaSchema, META_SCHEMA)
    const btBiz = seenBeforeTurnTools.find((tl) => tl.name === bizAlias)
    assert.deepEqual(btBiz?.structuredOutputSchema, actionOutputSchema)
    assert.deepEqual(btBiz?.presentationMetaSchema, META_SCHEMA)

    const byCallId = new Map<string, { isError?: boolean; details?: unknown; content?: Array<{ text?: string }> }>()
    for (const entry of (await kernel.conversations.getConversationDetail(1, { limit: 100 })).entries) {
      if (entry.kind !== 'pi.tool-result') continue
      const msg = (entry.model as Array<{ toolCallId?: string; isError?: boolean; details?: unknown; content?: Array<{ text?: string }> }> | undefined)?.[0]
      if (msg?.toolCallId) byCallId.set(msg.toolCallId, msg)
    }

    const sep = byCallId.get('tc-sep')!
    assert.equal(sep.isError, false)
    assert.deepEqual(sep.details, { badge: 'ui [REDACTED]', count: 5 })
    assert.ok(!(sep.content?.[0]?.text ?? '').includes('TOP_SECRET_META_TOKEN'))

    const structOnly = byCallId.get('tc-struct')!
    assert.equal(structOnly.isError, false)
    assert.equal(structOnly.details, undefined)

    const over = byCallId.get('tc-over')!
    assert.equal(over.isError, true)
    assert.equal(over.details, undefined)

    const biz = byCallId.get('tc-biz')!
    assert.equal(biz.isError, false)
    assert.deepEqual(JSON.parse(biz.content?.[0]?.text ?? '{}'), { output: 7, isError: 'business-text', structuredOutput: 'not-an-envelope' })
    assert.deepEqual(biz.details, { badge: 'biz:7:[REDACTED]', count: 7 })
  })

  it('plugin tool updateConversation + control.handoff: appends pi.reset, continues on secondModel, handles terminate', async (t) => {
    const kernel = await openTestRuntime(t, {
      prefix: 'helmx-ph-handoff-',
      model: 'faux/faux-1',
      fauxOptions: { models: [{ id: 'faux-1', contextWindow: 100_000 }, { id: 'faux-2', contextWindow: 200_000 }] },
    })
    t.onTestFinished(kernel.stash.addRedaction('HANDOFF_SECRET_TOKEN'))
    const settled = await collectSettled(kernel, 'test:handoff-settled')

    await kernel.plugins.register(makeTestPlugin('builtin:handoff', (ctx) => {
      ctx.tool<{ targetModel: string; handoff: string; appendSecret?: boolean; terminate?: boolean }>({
        name: 'switch_and_handoff', description: 'switch conversation model and handoff context',
        inputSchema: {
          type: 'object',
          properties: {
            targetModel: { type: 'string' }, handoff: { type: 'string' },
            appendSecret: { type: 'boolean' }, terminate: { type: 'boolean' },
          },
          required: ['targetModel', 'handoff'],
        },
        async execute(input, toolCtx) {
          await ctx.host.updateConversation(toolCtx.conversationId, { model: input.targetModel })
          const handoff = input.appendSecret ? `${input.handoff} HANDOFF_SECRET_TOKEN` : input.handoff
          return {
            output: 'model switched; handing off',
            control: { handoff, ...(input.terminate !== undefined ? { terminate: input.terminate } : {}) },
          }
        },
      })
    }))
    kernel.refreshPluginTools()

    const conv = await kernel.conversations.createConversation({ title: 'handoff e2e', ownedBy: 'helmx' })
    const cid = conv.id
    assert.equal(conv.model, 'faux/faux-1')

    // Turn 1: build substantial prior history
    kernel.__faux.setResponses([fauxAssistantMessage('prior history acknowledged')])
    await submitAndWait(kernel.conversations, cid, 'prior context '.repeat(400))
    await waitFor(() => {
      const u = kernel.conversations.getConversation(cid).contextUsage
      return u?.contextWindow === 100_000 && (u.tokens ?? 0) > 1_000
    }, 5_000)
    const tokensBefore = kernel.conversations.getConversation(cid).contextUsage!.tokens!
    const lastEntryIdTurn1 = Number((await kernel.conversations.getConversationDetail(cid, { limit: 50 })).entries.at(-1)!.id)

    // Turn 2: switch to faux/faux-2 + handoff (single submitInput)
    const requestedModels: string[] = []
    let secondGenMessages: Array<{ role?: string; content?: unknown }> = []
    kernel.__faux.setResponses([
      (_ctx, _opts, _state, model) => {
        requestedModels.push(`${model.provider}/${model.id}`)
        return fauxToolMsg('switch_and_handoff', { targetModel: 'faux/faux-2', handoff: 'clean handoff with', appendSecret: true })
      },
      (context, _opts, _state, model) => {
        requestedModels.push(`${model.provider}/${model.id}`)
        secondGenMessages = context.messages.map((m) => ({ role: m.role, content: 'content' in m ? m.content : undefined }))
        return fauxAssistantMessage('executed on secondModel')
      },
    ])
    await submitAndWait(kernel.conversations, cid, 'plan and switch to second model')

    assert.deepEqual(requestedModels, ['faux/faux-1', 'faux/faux-2'])
    assert.equal(settled.length, 2)
    assert.equal(settled[1]?.outcome, 'completed')

    const nonSystem = secondGenMessages.filter((m) => m.role !== 'system')
    assert.deepEqual(nonSystem, [{ role: 'user', content: 'clean handoff with [REDACTED]' }])

    const detail2 = await kernel.conversations.getConversationDetail(cid, { limit: 50 })
    const trIdx = detail2.entries.findIndex((e) => e.kind === 'pi.tool-result')
    const rstIdx = detail2.entries.findIndex((e, idx) => idx > trIdx && e.kind === 'pi.reset')
    const replyIdx = detail2.entries.findIndex((e, idx) => idx > rstIdx && e.kind === 'pi.assistant')
    assert.ok(trIdx >= 0 && rstIdx > trIdx && replyIdx > rstIdx)
    const resetEntry = detail2.entries[rstIdx]!
    assert.deepEqual(
      { role: (resetEntry.model?.[0] as { role?: string })?.role, content: (resetEntry.model?.[0] as { content?: unknown })?.content },
      { role: 'user', content: 'clean handoff with [REDACTED]' },
    )
    assert.equal(JSON.stringify(detail2.entries).includes('HANDOFF_SECRET_TOKEN'), false)
    const secondAssistant = detail2.entries[replyIdx]!.model?.[0] as { provider?: string; model?: string }
    assert.deepEqual([secondAssistant.provider, secondAssistant.model], ['faux', 'faux-2'])
    assert.equal(await kernel.conversations.getLastAssistantText(cid), 'executed on secondModel')
    assert.deepEqual([kernel.conversations.getConversation(cid).model, kernel.conversations.getConversation(cid).completionSeq], ['faux/faux-2', 2])

    const expectedLastId2 = Number(detail2.entries.at(-1)!.id)
    assert.ok(expectedLastId2 > Number(resetEntry.id) && Number(resetEntry.id) > lastEntryIdTurn1)
    await waitFor(() => kernel.conversations.getConversation(cid).lastEntryId === expectedLastId2, 5_000)
    await waitFor(() => {
      const u = kernel.conversations.getConversation(cid).contextUsage
      return u?.contextWindow === 200_000 && typeof u.tokens === 'number' && u.tokens > 0 && u.tokens < tokensBefore
    }, 5_000)

    // Turn 3: terminate: true appends pi.reset and ends run without extra model call
    const callsBefore = kernel.__faux.state.callCount
    kernel.__faux.setResponses([
      fauxToolMsg('switch_and_handoff', { targetModel: 'faux/faux-1', handoff: 'terminal handoff note', terminate: true }),
      fauxAssistantMessage('must never be called'),
    ])
    await submitAndWait(kernel.conversations, cid, 'terminate after handoff')

    assert.equal(kernel.__faux.state.callCount, callsBefore + 1)
    assert.equal(settled.length, 3)
    assert.equal(settled[2]?.outcome, 'completed')
    const outline = await kernel.conversations.getConversationDetail(cid, { view: 'outline', q: 'executed on secondModel' })
    assert.deepEqual(outline.outline?.map(row => [row.question, row.answerEntryId]), [['plan and switch to second model', expectedLastId2]])
    const tail = (await kernel.conversations.getConversationDetail(cid, { limit: 50 })).entries.at(-1)!
    assert.equal(tail.kind, 'pi.reset')
    assert.equal((tail.model?.[0] as { content?: unknown })?.content, 'terminal handoff note')
    await waitFor(() => kernel.conversations.getConversation(cid).lastEntryId === Number(tail.id), 5_000)
    await waitFor(() => kernel.conversations.getConversation(cid).contextUsage?.contextWindow === 100_000, 5_000)
  })

  it('turn_settled receives exact inputs across turns/followUp; poisoned transform does not break close()', async (t) => {
    const k1 = await openTestRuntime(t, { prefix: 'helmx-ph-settled-' })
    const settled = await collectSettled(k1, 'test:listener')
    k1.__faux.setResponses([
      fauxAssistantMessage('reply 1'),
      fauxAssistantMessage('reply 2'),
      fauxAssistantMessage('reply 3'),
      fauxAssistantMessage('reply 4'),
    ])
    await submitAndWait(k1.conversations, 1, 'human sentence one', { origin: 'human' })
    await submitAndWait(k1.conversations, 1, 'agent sentence two', { origin: 'agent' })
    assert.equal(settled.length, 2)
    assert.deepEqual([settled[0]!.outcome, settled[0]!.inputs[0]?.text, settled[0]!.inputs[0]?.origin], ['completed', 'human sentence one', 'human'])
    assert.deepEqual([settled[1]!.outcome, settled[1]!.inputs[0]?.text, settled[1]!.inputs[0]?.origin], ['completed', 'agent sentence two', 'agent'])
    assert.equal(k1.conversations.getConversation(1).completionSeq, 2)

    // followUp while busy settles both inputs
    await k1.conversations.submitInput(1, 'first', { origin: 'human' })
    await submitAndWait(k1.conversations, 1, 'queued second', { origin: 'agent' })
    assert.equal(settled.length, 4)
    const texts = settled.slice(2).flatMap((p) => p.inputs.map((i) => i.text))
    assert.ok(texts.includes('first') && texts.includes('queued second'))

    // Poisoned turn_settled transform absorbs error without poisoning close()
    const k2 = await openTestRuntime(t, { prefix: 'helmx-ph-poison-' })
    await k2.plugins.register(makeTestPlugin('test:poison', (ctx) => {
      ctx.hook.onTurnSettled((payload) => ({ action: 'transform', value: { ...payload, poisoned: 10n } }) as never)
    }))
    k2.__faux.setResponses([fauxAssistantMessage('answer one'), fauxAssistantMessage('answer two')])
    await submitAndWait(k2.conversations, 1, 'first turn')
    await submitAndWait(k2.conversations, 1, 'second turn')
    await k2.close()
    assert.equal(k2.conversations.getConversation(1).completionSeq, 2)
  })

  it('before_turn sections enter model request; base-content rewrite fails closed while trailing note is allowed', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-ph-bt-' })
    let mode: 'inject' | 'overwrite' | 'blocks' | 'ok' = 'inject'
    let originalLeadContent: unknown
    await kernel.plugins.register(makeTestPlugin('test:bt', (ctx) => {
      ctx.hook.onBeforeTurn((turn) => {
        const lead = turn.messages[0] as { role?: string; content?: unknown }
        originalLeadContent = lead.content
        if (mode === 'inject') {
          return { action: 'transform', value: { ...turn, sections: [...turn.sections, { id: 'test.context', text: 'INJECTED_SECRET_CONTEXT_7788' }] } }
        }
        if (mode === 'overwrite') {
          return { action: 'transform', value: { ...turn, messages: [{ ...lead, content: 'OVERWRITTEN_BASE_PROMPT' }, ...turn.messages.slice(1)] } }
        }
        if (mode === 'blocks') {
          return { action: 'transform', value: { ...turn, messages: [{ ...lead, content: [{ type: 'text', text: 'smuggled text block' }] }, ...turn.messages.slice(1)] } }
        }
        return { action: 'transform', value: { ...turn, messages: [...turn.messages, { role: 'system', content: 'plugin trailing note' }] } }
      })
    }))

    const requests: Array<{ lead: unknown; sections?: Record<string, string>; last: unknown }> = []
    const runMode = async (nextMode: typeof mode, prompt: string) => {
      mode = nextMode
      const n = requests.length + 1
      kernel.__faux.setResponses([
        (context) => {
          const lead = context.messages[0] as { role?: string; content?: unknown; sections?: Record<string, string> }
          const last = context.messages.at(-1) as { content?: unknown }
          requests.push({ lead: lead.content, sections: lead.sections, last: last.content })
          return fauxAssistantMessage(`reply ${n}`)
        },
      ])
      await submitAndWait(kernel.conversations, 1, prompt)
      assert.equal(await kernel.conversations.getLastAssistantText(1), `reply ${n}`)
      return requests.at(-1)!
    }

    const r1 = await runMode('inject', 'trigger inject')
    assert.equal(r1.sections?.['test.context']?.includes('INJECTED_SECRET_CONTEXT_7788'), true)
    assert.equal((await runMode('overwrite', 'try overwrite')).lead, originalLeadContent)
    assert.equal((await runMode('blocks', 'try blocks')).lead, originalLeadContent)
    const r4 = await runMode('ok', 'allowed rewrite')
    assert.equal(r4.lead, originalLeadContent)
    assert.equal(r4.last, 'plugin trailing note')
  })

  it('includes file-editing guidelines only for file tools sent to the model', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-ph-file-guidelines-' })
    let allowed: readonly string[] = ['edit', 'write']
    await kernel.plugins.register(makeTestPlugin('test:file-guidelines', (ctx) => {
      ctx.hook.onBeforeTurn((turn) => ({
        action: 'transform',
        value: { ...turn, tools: turn.tools.filter((tool) => !['edit', 'write'].includes(tool.name) || allowed.includes(tool.name)) },
      }))
    }))

    for (allowed of [['edit', 'write'], ['edit'], ['write'], []]) {
      let guidelines: string | undefined
      let fileTools: string[] = []
      kernel.__faux.setResponses([
        ({ messages }) => {
          guidelines = systemSectionsOf(messages).find((section) => section.id === 'prompt.tools.guidelines')?.text
          fileTools = getCurrentTools(messages).map((tool) => tool.name).filter((name) => name === 'edit' || name === 'write').sort()
          return fauxAssistantMessage('done')
        },
      ])
      await submitAndWait(kernel.conversations, 1, 'Check file tools')

      assert.deepEqual(fileTools, allowed)
      assert.equal(guidelines?.includes('Prefer `edit` for modifying existing text files') ?? false, allowed.includes('edit'))
      assert.equal(guidelines?.includes('Prefer `write` for creating new text files') ?? false, allowed.includes('write'))
    }
  })

  it('rejects membership declarations without a public durable sessionDoc even on disabled registration', async t => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-ph-group-doc-' })
    const id = 'test:teams'
    for (const options of [{ public: false }, { public: true, durable: false }]) {
      const definition = makeTestPlugin(id, ctx => {
        ctx.ui.sidebarItem({
          id: 'teams', label: 'Teams', target: `screen:${id}/teams`,
          conversationGroups: { doc: 'directory', membershipDoc: 'member', label: 'Team', groupParam: 'team' },
        })
        ctx.sessionDoc('member', null, options)
      })
      await assertRejectsCode(() => kernel.plugins.register(definition, { enabled: false }), 'invalid_ui_spec', 400)
    }
  })

  it('retains the last committed membership directory when hot enable fails', async t => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-ph-group-rollback-' })
    const id = 'test:teams'
    let retry = false
    await kernel.plugins.register(makeTestPlugin(id, ctx => {
      if (retry) {
        ctx.service({ id: 'broken', start() { throw new Error('failed start') }, stop() {} })
        return
      }
      const members = ctx.sessionDoc('member', null as string | null, { public: true })
      ctx.ui.sidebarItem({
        id: 'teams', label: 'Teams', target: `screen:${id}/teams`,
        conversationGroups: { doc: 'directory', membershipDoc: 'member', label: 'Team', groupParam: 'team' },
      })
      members.set(1, 'team-a')
    }))
    await kernel.plugins.disable(id)
    assert.equal(kernel.plugins.hasGroupMembership(1), true)
    retry = true
    await assertRejectsCode(() => kernel.plugins.enable(id), 'plugin_service_start_failed', 500)
    assert.equal(kernel.plugins.hasGroupMembership(1), true)
  })

  it('binds roots during registration and rechecks the selected group before and after input hooks', async t => {
    const kernel = await openTestRuntime(t)
    const pluginId = 'test:teams'
    let hooks = 0, committed = 0
    let move!: (id: number, group: string) => void
    await kernel.plugins.register(makeTestPlugin(pluginId, ctx => {
      const members = ctx.sessionDoc('member', null as { group: string } | null, { public: true })
      move = (id, group) => members.set(id, { group })
      ctx.ui.sidebarItem({
        id: 'teams', label: 'Teams', target: `screen:${pluginId}/teams`,
        conversationGroups: { doc: 'directory', membershipDoc: 'member', membershipField: 'group', label: 'Team', groupParam: 'team' },
      })
      ctx.doc('directory', { revision: 0, groups: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }, { public: true })
      ctx.provide<ConversationMembershipCapability>(CONVERSATION_MEMBERSHIP_CAPABILITY_ID, {
        resolveMembership(id) {
          let root = ctx.host.getConversation(id)
          while (root.parentConversationId !== undefined) root = ctx.host.getConversation(root.parentConversationId)
          return { rootConversationId: root.id, generation: 1, owner: { provider: pluginId, kind: 'team', id: members.get(root.id)!.group } }
        },
      })
      ctx.provide<ConversationInitializerCapability>(CONVERSATION_INITIALIZER_CAPABILITY_ID, {
        defaultGroupId: 'a',
        resolve({ init, sourceConversationId }) {
          const group = sourceConversationId ? members.get(sourceConversationId)!.group : init.scope?.id ?? 'a'
          return { membership: { name: 'member', value: { group } }, reserve: () => ok => { if (ok) committed++ } }
        },
      })
      ctx.hook.onInput(payload => {
        hooks++
        members.set(payload.conversationId, { group: 'b' })
        return { action: 'transform', value: { ...payload, input: { ...payload.input, meta: {} } } }
      })
    }))
    await kernel.profiles.save({ id: 'managed', managedByPlugin: 'test:unavailable' })
    await assertRejectsCode(() => kernel.conversations.createConversation({ profileId: 'managed' }), 'profile_inactive', 400)
    const root = await kernel.conversations.createConversation({ requestId: 'create-in-group' })
    await assertRejectsCode(() => kernel.conversations.updateConversation(root.id, { profileId: 'managed' }), 'profile_inactive', 400)
    await assertRejectsCode(() => kernel.conversations.updateConversation(root.id, { nodeId: 'remote' }), 'validation_error', 400)
    assert.equal(root.inDefaultGroup, true)
    const child = await kernel.conversations.createConversation({ parentConversationId: root.id })
    assert.equal(child.hasGroupMembership, false)
    const grandchild = kernel.conversations.createConversation({ parentConversationId: child.id })
    move(root.id, 'b')
    await assertRejectsCode(() => grandchild, 'input_blocked', 409)
    assert.deepEqual(kernel.conversations.listConversations({ parentConversationId: child.id }), [])
    move(root.id, 'a')
    const send = (scopeId: string) => kernel.conversations.submitInput(root.id, 'test', { meta: { [pluginId]: { scopeId } } })
    await assertRejectsCode(() => send('b'), 'input_blocked', 409)
    assert.equal(hooks, 0)
    await assertRejectsCode(() => kernel.conversations.submitInput(root.id, 'without a draft'), 'input_blocked', 409)
    await assertRejectsCode(() => send('a'), 'input_blocked', 409)
    assert.equal(hooks, 1)
    assert.equal(kernel.conversations.getConversation(root.id).inDefaultGroup, false)
    kernel.__faux.setResponses([fauxAssistantMessage('accepted')])
    await submitAndWait(kernel.conversations, root.id, 'start', { meta: { [pluginId]: { scopeId: 'b' } } })
    const fork = await kernel.conversations.forkConversation(root.id)
    assert.equal(fork.inDefaultGroup, false)
    assert.equal(fork.hasGroupMembership, true)
    const replay = await kernel.conversations.createConversation({ requestId: 'create-in-group' })
    assert.equal(replay.id, root.id)
    assert.equal(replay.inDefaultGroup, true)
    assert.equal(kernel.conversations.getConversation(root.id).inDefaultGroup, false)
    assert.equal(committed, 2)
  })

  it('rejects duplicate and stale initializers without losing creation on a projection failure', async t => {
    const diagnostics: string[] = []
    const kernel = await openTestRuntime(t, { onDiagnostic: e => diagnostics.push(e.source) })
    const id = 'test:owner'
    let rebind!: () => void
    const initializer: ConversationInitializerCapability = {
      defaultGroupId: 'home',
      resolve: () => ({
        membership: { name: 'member', value: { group: 'home' } },
        reserve: () => () => { throw new Error('index refresh failed') },
      }),
    }
    await kernel.plugins.register(makeTestPlugin(id, ctx => {
      ctx.sessionDoc('member', null, { public: true })
      ctx.ui.sidebarItem({ id: 'teams', label: 'Teams', target: `screen:${id}/teams`,
        conversationGroups: { doc: 'directory', membershipDoc: 'member', membershipField: 'group', label: 'Team', groupParam: 'team' },
      })
      let release = ctx.provide(CONVERSATION_INITIALIZER_CAPABILITY_ID, initializer)
      rebind = () => { release(); release = ctx.provide(CONVERSATION_INITIALIZER_CAPABILITY_ID, initializer) }
    }))
    await assert.rejects(kernel.plugins.register(makeTestPlugin('test:other', ctx => {
      ctx.provide(CONVERSATION_INITIALIZER_CAPABILITY_ID, initializer)
    })), /already has an owner/)
    const plan = kernel.plugins.initializeConversation({})!
    rebind()
    assert.throws(() => plan.reserve(42), { code: 'conversation_directory_unavailable' })
    const created = await kernel.conversations.createConversation({})
    assert.equal(created.inDefaultGroup, true)
    assert.ok(diagnostics.includes('plugins.conversation_initializer'))
    assert.ok(kernel.events.currentSnapshot().conversations.some(c => c.id === created.id))
  })

  it('requires an active group provider before hooks and checks the original scope against its public directory before admission', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-ph-scope-' })
    const pluginId = 'test:teams'
    const send = (scopeId: unknown, owner = pluginId) => kernel.conversations.submitInput(1, 'scoped', { meta: { [owner]: { scopeId } } })
    let hooks = 0
    await kernel.plugins.register(makeTestPlugin('test:transform', (ctx) => {
    ctx.hook.onInput(payload => {
      hooks++
      return { action: 'transform', value: { ...payload, input: { ...payload.input, meta: { normalized: true } } } }
    })
  }))
    await assertRejectsCode(() => send('a'), 'input_blocked', 409)
    await assertRejectsCode(() => send('a', 'test:transform'), 'input_blocked', 409)
    assert.equal(hooks, 0)

    await kernel.plugins.register(makeTestPlugin(pluginId, (ctx) => {
    ctx.ui.sidebarItem({
      id: 'teams', label: 'Teams', target: `screen:${pluginId}/teams`,
      conversationGroups: { doc: 'directory', label: 'Team', groupParam: 'team' },
    })
    ctx.doc('directory', { byConversation: { 1: 'b' } }, { public: true })
  }))
    await assertRejectsCode(() => send(123), 'input_blocked', 400)
    await assertRejectsCode(() => send('a'), 'input_blocked', 409)
    await assertRejectsCode(() => send(null), 'input_blocked', 400)
    assert.equal(hooks, 0)
    assert.ok(!(await kernel.conversations.getConversationDetail(1)).entries.some(entry => entry.kind === 'helmx.input'))
    kernel.__faux.setResponses([fauxAssistantMessage('accepted'), fauxAssistantMessage('ordinary')])
    await send('b')
    await kernel.conversations.waitForIdle(1)
    await kernel.plugins.disable(pluginId)
    await assertRejectsCode(() => send('b'), 'input_blocked', 409)
    await submitAndWait(kernel.conversations, 1, 'ordinary', { meta: { [pluginId]: { trace: 'ok' } } })
    assert.equal(hooks, 2)
    assert.equal(await kernel.conversations.getLastAssistantText(1), 'ordinary')
  })

  it('input hook transforms text/meta while locking host origin/id and rejecting malformed attachments', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-ph-input-' })
    let mode: 'valid' | 'mutate-origin' | 'mutate-id' | 'bad-att' = 'mutate-origin'
    let badAttachments: unknown = 'not-an-array'
    await kernel.plugins.register(makeTestPlugin('test:rewrite', (ctx) => {
      ctx.hook.onInput((payload) => {
        if (mode === 'mutate-origin') return { action: 'transform', value: { ...payload, input: { ...payload.input, origin: 'agent' } } }
        if (mode === 'mutate-id') return { action: 'transform', value: { ...payload, input: { ...payload.input, id: 'forged-input-id' } } }
        if (mode === 'bad-att') return { action: 'transform', value: { ...payload, input: { ...payload.input, attachments: badAttachments as never } } }
        return {
          action: 'transform',
          value: { ...payload, input: { ...payload.input, text: `${payload.input.text} (normalized)`, meta: { normalized: true }, whenBusy: 'followUp' } },
        }
      })
    }))

    for (const m of ['mutate-origin', 'mutate-id'] as const) {
      mode = m
      await assertRejectsCode(() => kernel.conversations.submitInput(1, `spoof ${m}`, { origin: 'human' }), 'invalid_hook_result', 500)
    }
    mode = 'bad-att'
    for (const candidate of ['not-an-array', [null], ['art-1'], [{ id: '', name: 'a.txt', mimeType: 'text/plain', size: 1 }], [{ id: 'art-1', name: 'a.txt', mimeType: 'text/plain', size: -1 }]]) {
      badAttachments = candidate
      await assertRejectsCode(() => kernel.conversations.submitInput(1, 'hello'), 'invalid_hook_result')
    }

    mode = 'valid'
    kernel.__faux.setResponses([fauxAssistantMessage('received normalized input')])
    await submitAndWait(kernel.conversations, 1, 'raw input', { origin: 'human' })
    assert.equal(await kernel.conversations.getLastAssistantText(1), 'received normalized input')
    const entry = (await kernel.conversations.getConversationDetail(1, { limit: 10 })).entries.find((e) => e.kind === 'helmx.input')
    assert.deepEqual(
      { origin: (entry?.data as { origin?: string })?.origin, normalized: (entry?.data as { meta?: { normalized?: boolean } })?.meta?.normalized },
      { origin: 'human', normalized: true },
    )
    assert.ok((await kernel.conversations.search('normalized')).hits.length >= 1)
  })

  it('plugin config persists split secrets, validates enum/string[], isolates mirror, resets via null, and survives restart', async (t) => {
    const dir = useTempDir(t, 'helmx-ph-cfg-')
    const secretSchema = { type: 'object', additionalProperties: false, required: ['apiKey'], properties: {
      apiKey: { type: 'string', 'x-helmx': { secret: true, title: 'API Key' } },
      retries: { type: 'number', default: 3, 'x-helmx': { title: 'Retry Count' } },
    } }
    const enumSchema = { type: 'object', additionalProperties: false, required: ['channels'], properties: {
      mode: { type: 'string', default: 'balanced', enum: ['fast', 'balanced', 'accurate'] },
      level: { type: 'integer', default: 2, enum: [1, 2, 3] },
      tags: { type: 'array', items: { type: 'string' }, default: ['default-tag'] },
      channels: { type: 'array', items: { type: 'string', enum: ['cron', 'webhook', 'manual'] }, minItems: 1 },
    } }
    const registerBoth = async (k: TestRuntime) => {
      await k.plugins.register({ id: 'test:cfg', definePlugin(ctx) { ctx.configSchema(secretSchema) } })
      await k.plugins.register({ id: 'test:enum-arr', definePlugin(ctx) { ctx.configSchema(enumSchema) } })
    }

    await withResource(openRuntime(dir), async (k1) => {
      await registerBoth(k1)
      await k1.plugins.setConfig('test:cfg', { apiKey: 'sk-secret-123' })
      assert.deepEqual(k1.plugins.getConfig('test:cfg'), { apiKey: 'sk-secret-123', retries: 3 })
      assert.deepEqual(k1.plugins.getConfigSources('test:cfg'), { apiKey: 'configured', retries: 'default' })

      for (const bad of [
        { mode: 'fast' }, { channels: [] }, { channels: ['cron'], mode: 'turbo' },
        { channels: ['cron'], level: 5 }, { channels: ['cron', 'email'] }, { channels: ['cron'], tags: [123] }, { channels: 'cron' },
      ]) {
        await assertRejectsCode(() => k1.plugins.setConfig('test:enum-arr', bad as never), 'validation_error')
      }

      await k1.plugins.setConfig('test:enum-arr', { mode: 'accurate', level: 3, tags: ['ops', 'prod'], channels: ['cron', 'webhook'] })
      const active = k1.plugins.getConfig('test:enum-arr')
      assert.deepEqual(active, { mode: 'accurate', level: 3, tags: ['ops', 'prod'], channels: ['cron', 'webhook'] })
      ;(active['tags'] as string[]).push('tampered')
      assert.deepEqual(k1.plugins.getConfig('test:enum-arr')['tags'], ['ops', 'prod'])

      await k1.plugins.setConfig('test:enum-arr', { tags: null })
      assert.deepEqual(k1.plugins.getConfig('test:enum-arr')['tags'], ['default-tag'])
      assert.equal(k1.plugins.getConfigSources('test:enum-arr')['tags'], 'default')
      assert.equal(k1.plugins.getConfigSources('test:enum-arr')['channels'], 'configured')
    })

    const k2 = await openTestRuntime(t, { dir })
    await registerBoth(k2)
    assert.deepEqual(k2.plugins.getConfig('test:cfg'), { apiKey: 'sk-secret-123', retries: 3 })
    assert.deepEqual(k2.plugins.getConfig('test:enum-arr'), { mode: 'accurate', level: 3, tags: ['default-tag'], channels: ['cron', 'webhook'] })
  })

  it('watchdog ownership & default assistant profile: spawn marks helmx; manual convs stay human with assistant profile', async (t) => {
    const kernel = await openTestRuntime(t, { prefix: 'helmx-ph-own-' })
    kernel.__faux.setResponses([fauxAssistantMessage('worker done'), fauxAssistantMessage('human reply')])
    const { childId } = await spawnChild(kernel, { prompt: 'work' })
    assert.equal(kernel.ownership.getOwnership(childId), 'helmx')
    assert.equal(kernel.ownership.getOwnership(1), 'human')

    const manual = await kernel.conversations.createConversation({ tags: ['worker'] })
    assert.equal(manual.profileId, 'assistant')
    await kernel.plugins.register(makeTestPlugin('test:prof', (ctx) => {
      ctx.hook.onBeforeTurn((turn) => ({
        action: 'transform',
        value: { ...turn, sections: [...turn.sections, { id: 'prof.ok', text: 'PROFILE_READ_OK' }] },
      }))
    }))
    await submitAndWait(kernel.conversations, manual.id, 'direct human input')
    assert.equal(await kernel.conversations.getLastAssistantText(manual.id), 'human reply')
    assert.equal(kernel.ownership.getOwnership(manual.id), 'human')
  })
})
