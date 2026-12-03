import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { Extension } from '@earendil-works/pi-durable'
import {
  ARTIFACT_READ_META_SCHEMA,
  ARTIFACT_REGISTER_META_SCHEMA,
  CONVERSATION_ACTION_GUARD_CAPABILITY_ID,
  HelmxError,
  TOOL_PRESENTATION_META_MAX_BYTES,
  TOOL_PRESENTATION_META_MAX_DEPTH,
  TOOL_PRESENTATION_META_MAX_NODES,
  type ActionManifest,
  type ConversationActionGuardCapability,
  type JsonSchema,
  type PluginToolControl,
  type PluginToolResultEnvelope,
} from '@helmx/protocol'
import {
  RuntimeToolRegistry,
  wrapToolExecute,
  type PluginHostToolTarget,
} from '../src/runtime/tool-registry.js'
import {
  HookBridge,
  prepareToolResultWith,
} from '../src/runtime/hook-bridge.js'
import {
  actionToolResult,
  guardToolExecutionResult,
  pluginToolResult,
} from '../src/runtime/tools/tool-result-contract.js'
import type { HelmxToolDeps } from '../src/runtime/tool-deps.js'
import type { CapabilityDescriptor, PluginHost } from '../src/plugins/index.js'
import { CapabilityRegistry } from '../src/plugins/capability-registry.js'
import { PluginTaskTracker } from '../src/plugins/tracking.js'
import { createEnvFabric } from '@helmx/envfabric'

describe('RuntimeToolRegistry and wrapToolExecute unit tests', { timeout: 60_000 }, () => {
  it('wrapToolExecute: passes through to underlying tool execute when not aborted', { timeout: 60_000 }, async () => {
    let calledWith: unknown = undefined
    const wrapped = wrapToolExecute(async (args) => {
      calledWith = args
      return { output: [{ type: 'text', text: 'normal-output' }] }
    })

    const res = (await wrapped({ param: 123 } as never, { callId: 'call-none' } as never, {})) as {
      output: Array<{ type: 'text'; text: string }>
    }
    assert.deepEqual(calledWith, { param: 123 })
    assert.deepEqual(res.output, [{ type: 'text', text: 'normal-output' }])
  })

  it('installKernelTools: registers helmx-core extension (9 core tools) all wrapped with wrapToolExecute', { timeout: 60_000 }, async () => {
    const installed: Extension[] = []
    const fakeRegistry = {
      install(ext: Extension) {
        installed.push(ext)
      },
    }

    const fakeToolDeps: HelmxToolDeps = {
      envFabric: createEnvFabric({}).execution,
      dataDir: '/tmp/test',
      defaultCwd: '/tmp/test',
      hubUrl: 'http://127.0.0.1:3202',
      redact: (t) => t.replace(/secret/g, '[REDACTED]'),
      artifacts: {
        spill: async () => ({ text: 'spill' }),
        get: async () => ({} as never),
        readContent: async () => '',
        readBuffer: async () => new Uint8Array(),
      },
      loadSkillForConversation: async (_convId, input) => {
        if (input.skillId === 'forbidden') {
          throw new HelmxError('skill_not_available', 'blocked secret detail', 403)
        }
        return { text: `skill ${input.skillId}:${input.path ?? 'SKILL.md'} with secret` }
      },
    }

    let invokedAction: { pluginId: string; actionId: string; input: unknown } | undefined
    const demoManifest: ActionManifest = {
      pluginId: 'demo',
      id: 'test',
      description: 'test action',
      inputSchema: { type: 'object', properties: { nested: { type: 'object', properties: { deep: { type: 'string' } } } }, required: ['nested'] },
      outputSchema: { type: 'object' },
      scope: { tags: ['alpha'] },
    }
    let listedActions: ActionManifest[] = [demoManifest]
    let conversationTags: string[] = ['alpha']
    const fakeHost: PluginHostToolTarget = {
      invokeAction: async (pluginId: string, actionId: string, input: unknown) => {
        invokedAction = { pluginId, actionId, input }
        return { message: `done with secret` }
      },
      executeTool: async () => {
        throw new Error('not implemented')
      },
      listTools: () => [],
      listActions: () => listedActions,
    }

    const registryModule = new RuntimeToolRegistry({
      registry: fakeRegistry,
      toolDeps: fakeToolDeps,
      getPluginHost: () => fakeHost,
      isArtifactAuthorized: (_c, _a) => true,
      redact: (t) => t.replace(/secret/g, '[REDACTED]'),
      getConversation: (id) => ({
        id,
        title: 'test',
        profileId: 'assistant',
        tags: conversationTags,
        cwd: '/tmp/test',
        model: 'faux/faux-1',
        thinkingLevel: '',
        status: 'idle',
        stateChangeSeq: 1,
        completionSeq: 0,
        unread: false,
        pinned: false,
        pendingAskCount: 0,
        createdAt: 0,
        updatedAt: 0,
      }),
    })

    registryModule.installKernelTools()

    assert.equal(installed.length, 1)
    const coreExt = installed[0]!
    assert.equal(coreExt.name, 'helmx-core')
    assert.ok(Array.isArray(coreExt.tools))
    const toolNames = coreExt.tools!.map((t) => t.name)
    assert.deepEqual(
      toolNames.sort(),
      ['ask_user', 'bash', 'edit', 'load_skill', 'read', 'read_artifact', 'register_artifact', 'run_action', 'write'].sort(),
    )

    const loadSkillTool = coreExt.tools!.find((t) => t.name === 'load_skill') as unknown as {
      execute: (args: { skillId: string; path?: string }, api: { conversationId: number }, ctx: { abortSignal?: AbortSignal }) => Promise<{
        output: Array<{ type: 'text'; text: string }>
        isError?: boolean
      }>
    }
    assert.ok(loadSkillTool)
    const skillOk = await loadSkillTool.execute({ skillId: 'demo', path: 'references/a.md' }, { conversationId: 1 }, {})
    assert.equal(skillOk.isError, undefined)
    assert.equal(skillOk.output[0]!.text, 'skill demo:references/a.md with [REDACTED]')
    const skillErr = await loadSkillTool.execute({ skillId: 'forbidden' }, { conversationId: 1 }, {})
    assert.equal(skillErr.isError, true)
    assert.equal(skillErr.output[0]!.text, 'skill_not_available: blocked [REDACTED] detail')

    // Verify run_action meta-tool behavior
    const runActionTool = coreExt.tools!.find((t) => t.name === 'run_action') as unknown as {
      execute: (args: Record<string, unknown>, api: { conversationId: number }, ctx: { abortSignal?: AbortSignal }) => Promise<{
        output: Array<{ type: 'text'; text: string }>
        isError?: boolean
      }>
    }
    assert.ok(runActionTool)

    // Invalid action ID
    const badIdRes = await runActionTool.execute({ actionId: 'no-dot' }, { conversationId: 1 }, {})
    assert.equal(badIdRes.isError, true)
    assert.ok(badIdRes.output[0]!.text.includes('invalid action ID'))

    // Normal invocation and redaction
    const okRes = await runActionTool.execute({ actionId: 'demo.test', input: { foo: 'bar' } }, { conversationId: 1 }, {})
    assert.equal(okRes.isError, undefined)
    assert.deepEqual(invokedAction, { pluginId: 'demo', actionId: 'test', input: { foo: 'bar' } })
    assert.ok(okRes.output[0]!.text.includes('[REDACTED]'))
    assert.ok(!okRes.output[0]!.text.includes('secret'))

    // describe mode: returns full manifest (including nested schema) without calling handler
    invokedAction = undefined
    const descRes = await runActionTool.execute({ actionId: 'demo.test', describe: true }, { conversationId: 1 }, {})
    assert.equal(descRes.isError, undefined)
    assert.equal(invokedAction, undefined, 'describe mode must not invoke invokeAction')
    const parsed = JSON.parse(descRes.output[0]!.text) as ActionManifest
    assert.equal(parsed.pluginId, 'demo')
    assert.equal(parsed.id, 'test')
    assert.deepEqual(parsed.inputSchema, demoManifest.inputSchema, 'nested schema must remain intact and readable')
    assert.deepEqual(parsed.outputSchema, demoManifest.outputSchema)

    // describe: undeclared or disabled action rejects explicitly
    const unknownRes = await runActionTool.execute({ actionId: 'demo.missing', describe: true }, { conversationId: 1 }, {})
    assert.equal(unknownRes.isError, true)
    assert.ok(unknownRes.output[0]!.text.includes('does not declare action'))

    // describe: out-of-scope conversation is rejected without leaking schema
    conversationTags = ['beta']
    const scopedOut = await runActionTool.execute({ actionId: 'demo.test', describe: true }, { conversationId: 1 }, {})
    assert.equal(scopedOut.isError, true)
    assert.ok(scopedOut.output[0]!.text.includes('scope'))
    assert.ok(!scopedOut.output[0]!.text.includes('deep'), 'out-of-scope error must not leak schema contents')
    conversationTags = ['alpha']

    // describe: deactivated plugin (absent from listActions) is rejected as well
    listedActions = []
    const disabledRes = await runActionTool.execute({ actionId: 'demo.test', describe: true }, { conversationId: 1 }, {})
    assert.equal(disabledRes.isError, true)
    assert.ok(disabledRes.output[0]!.text.includes('does not declare action'))
  })

  it('run_action discover: true discovers public in-scope actions (including exposeToPrompt: false) and validates mutually exclusive flags', { timeout: 60_000 }, async () => {
    const installed: Extension[] = []
    const fakeToolDeps: HelmxToolDeps = {
      envFabric: createEnvFabric({}).execution,
      dataDir: '/tmp/test',
      defaultCwd: '/tmp/test',
      hubUrl: 'http://127.0.0.1:3202',
      redact: (t) => t.replace(/SECRET_TOKEN/g, '[REDACTED]'),
      artifacts: {
        spill: async () => ({ text: 'spill' }),
        get: async () => ({} as never),
        readContent: async () => '',
        readBuffer: async () => new Uint8Array(),
      },
    }

    let invokeCount = 0
    const allActions: ActionManifest[] = [
      {
        pluginId: 'builtin:zeta',
        id: 'inspect',
        description: 'Inspect zeta with SECRET_TOKEN',
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string' }, verbose: { type: 'boolean' } },
          required: ['id'],
        },
        outputSchema: { type: 'object' },
        exposeToPrompt: false,
        idempotent: true,
        cli: { command: ['zeta', 'inspect-item'] },
      },
      {
        pluginId: 'builtin:alpha',
        id: 'tool_action',
        description: 'Direct tool action',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        outputSchema: { type: 'object' },
        exposeAsTool: true,
        toolName: 'alpha_tool',
        exposeToPrompt: false,
        cli: { hidden: true },
      },
      {
        pluginId: 'builtin:alpha',
        id: 'normal',
        description: 'Normal public action',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
        outputSchema: { type: 'object' },
      },
      {
        pluginId: 'builtin:alpha',
        id: 'ui_only',
        description: 'UI only action',
        visibility: 'ui',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
      },
      {
        pluginId: 'builtin:alpha',
        id: 'internal_only',
        description: 'Internal only action',
        visibility: 'internal',
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
      },
      {
        pluginId: 'builtin:triggers',
        id: 'webhook_create',
        description: 'Blocked in all conversations',
        scope: { conversationIds: [] },
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
      },
      {
        pluginId: 'builtin:triggers',
        id: 'webhook_update',
        description: 'Update webhook metadata',
        exposeToPrompt: false,
        cli: { command: ['webhook', 'update'] },
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
        outputSchema: { type: 'object' },
      },
      {
        pluginId: 'builtin:scoped',
        id: 'alpha_only',
        description: 'Requires alpha tag',
        scope: { tags: ['alpha'] },
        inputSchema: { type: 'object' },
        outputSchema: { type: 'object' },
      },
      {
        pluginId: 'core:conversations',
        id: 'search',
        description: 'Search conversations',
        exposeToPrompt: false,
        idempotent: true,
        cli: { command: ['search'] },
        inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
        outputSchema: { type: 'array', items: { type: 'object' } },
      },
      {
        pluginId: 'core:profiles',
        id: 'list',
        description: 'List profiles',
        exposeToPrompt: false,
        idempotent: true,
        cli: { command: ['profiles', 'list'] },
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        outputSchema: { type: 'array', items: { type: 'object' } },
      },
      {
        pluginId: 'core:profiles',
        id: 'no_cli_hidden',
        description: 'Hidden CLI core action',
        exposeToPrompt: false,
        cli: { hidden: true },
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        outputSchema: { type: 'object' },
      },
    ]

    let activeActions = [...allActions]
    let convTags: string[] = ['beta']
    const fakeHost: PluginHostToolTarget = {
      invokeAction: async () => {
        invokeCount += 1
        return { ok: true }
      },
      executeTool: async () => {
        throw new Error('not implemented')
      },
      listTools: () => [],
      listActions: () => activeActions,
    }

    const registryModule = new RuntimeToolRegistry({
      registry: { install(ext: Extension) { installed.push(ext) } },
      toolDeps: fakeToolDeps,
      getPluginHost: () => fakeHost,
      isArtifactAuthorized: () => true,
      redact: (t) => t.replace(/SECRET_TOKEN/g, '[REDACTED]'),
      getConversation: (id) => ({
        id,
        title: 'test',
        profileId: 'assistant',
        tags: convTags,
        cwd: '/tmp/test',
        model: 'faux/faux-1',
        thinkingLevel: '',
        status: 'idle',
        stateChangeSeq: 1,
        completionSeq: 0,
        unread: false,
        pinned: false,
        pendingAskCount: 0,
        createdAt: 0,
        updatedAt: 0,
      }),
    })
    registryModule.installKernelTools()

    const runActionTool = installed[0]!.tools!.find((t) => t.name === 'run_action') as unknown as {
      parameters: { properties: Record<string, unknown> }
      execute: (args: Record<string, unknown>, api: { conversationId: number }, ctx: { abortSignal?: AbortSignal }) => Promise<{
        output: Array<{ type: 'text'; text: string }>
        isError?: boolean
      }>
    }

    assert.equal(Object.hasOwn(runActionTool.parameters.properties, 'discover'), true)
    assert.equal(Object.hasOwn(runActionTool.parameters.properties, 'list'), false, 'legacy list parameter must be removed')

    // 1. discover: true returns deterministically sorted compact public in-scope actions (including exposeToPrompt: false) and redacts text.
    const listedRes = await runActionTool.execute({ discover: true }, { conversationId: 1 }, {})
    assert.equal(listedRes.isError, undefined)
    assert.equal(invokeCount, 0, 'discover mode must never invoke action handlers')
    const items = JSON.parse(listedRes.output[0]!.text) as Array<Record<string, unknown>>
    assert.deepEqual(
      items.map((item) => item['actionId']),
      [
        'builtin:alpha.normal',
        'builtin:alpha.tool_action',
        'builtin:triggers.webhook_update',
        'builtin:zeta.inspect',
        'core:conversations.search',
        'core:profiles.list',
        'core:profiles.no_cli_hidden',
      ],
    )
    assert.deepEqual(items[4], {
      actionId: 'core:conversations.search',
      description: 'Search conversations',
      parameterSummary: 'q: string(required)',
      idempotent: true,
    })
    assert.deepEqual(items[5], {
      actionId: 'core:profiles.list',
      description: 'List profiles',
      parameterSummary: '(no parameters)',
      idempotent: true,
    })
    assert.deepEqual(items[6], {
      actionId: 'core:profiles.no_cli_hidden',
      description: 'Hidden CLI core action',
      parameterSummary: '(no parameters)',
    })
    assert.equal(Object.hasOwn(items[6]!, 'cli'), false, 'compact list items must omit cli field')
    assert.deepEqual(items[0], {
      actionId: 'builtin:alpha.normal',
      description: 'Normal public action',
      parameterSummary: 'q: string(optional)',
    })
    assert.equal(Object.hasOwn(items[0]!, 'pluginId'), false)
    assert.equal(Object.hasOwn(items[0]!, 'id'), false)
    assert.equal(Object.hasOwn(items[0]!, 'exposeAsTool'), false)
    assert.equal(Object.hasOwn(items[0]!, 'toolName'), false)
    assert.deepEqual(items[1], {
      actionId: 'builtin:alpha.tool_action',
      description: 'Direct tool action',
      parameterSummary: '(no parameters)',
      toolName: 'alpha_tool',
    })
    assert.equal(Object.hasOwn(items[1]!, 'idempotent'), false, 'non-idempotent actions must omit idempotent field')
    assert.deepEqual(items[2], {
      actionId: 'builtin:triggers.webhook_update',
      description: 'Update webhook metadata',
      parameterSummary: 'id: string(required)',
    })
    assert.deepEqual(items[3], {
      actionId: 'builtin:zeta.inspect',
      description: 'Inspect zeta with [REDACTED]',
      parameterSummary: 'id: string(required), verbose: boolean(optional)',
      idempotent: true,
    })

    // 2. Scope updates are respected (alpha tag unlocks builtin:scoped.alpha_only; conversationIds: [] stays blocked).
    convTags = ['alpha']
    const withAlpha = JSON.parse((await runActionTool.execute({ discover: true }, { conversationId: 1 }, {})).output[0]!.text) as Array<Record<string, unknown>>
    assert.ok(withAlpha.some((item) => item['actionId'] === 'builtin:scoped.alpha_only'))
    assert.ok(!withAlpha.some((item) => item['actionId'] === 'builtin:triggers.webhook_create'))

    // 3. Exact pluginId filter, namespace prefix filter (`core:` / `builtin:`), and case-insensitive `query` filter.
    const triggersOnly = await runActionTool.execute({ discover: true, pluginId: 'builtin:triggers' }, { conversationId: 1 }, {})
    assert.equal(triggersOnly.isError, undefined)
    assert.deepEqual(
      (JSON.parse(triggersOnly.output[0]!.text) as Array<Record<string, unknown>>).map((i) => i['actionId']),
      ['builtin:triggers.webhook_update'],
    )
    const corePrefix = await runActionTool.execute({ discover: true, pluginId: 'core:' }, { conversationId: 1 }, {})
    assert.equal(corePrefix.isError, undefined)
    assert.deepEqual(
      (JSON.parse(corePrefix.output[0]!.text) as Array<Record<string, unknown>>).map((i) => i['actionId']),
      ['core:conversations.search', 'core:profiles.list', 'core:profiles.no_cli_hidden'],
    )
    const builtinPrefix = await runActionTool.execute({ discover: true, pluginId: 'builtin:' }, { conversationId: 1 }, {})
    assert.equal(builtinPrefix.isError, undefined)
    assert.deepEqual(
      (JSON.parse(builtinPrefix.output[0]!.text) as Array<Record<string, unknown>>).map((i) => i['actionId']),
      [
        'builtin:alpha.normal',
        'builtin:alpha.tool_action',
        'builtin:scoped.alpha_only',
        'builtin:triggers.webhook_update',
        'builtin:zeta.inspect',
      ],
    )
    const missingPlugin = await runActionTool.execute({ discover: true, pluginId: 'builtin:disabled' }, { conversationId: 1 }, {})
    assert.equal(missingPlugin.isError, undefined)
    assert.deepEqual(JSON.parse(missingPlugin.output[0]!.text), [])

    const queryByActionOrDesc = await runActionTool.execute({ discover: true, query: 'WEBHOOK' }, { conversationId: 1 }, {})
    assert.equal(queryByActionOrDesc.isError, undefined)
    assert.deepEqual(
      (JSON.parse(queryByActionOrDesc.output[0]!.text) as Array<Record<string, unknown>>).map((i) => i['actionId']),
      ['builtin:triggers.webhook_update'],
    )
    const queryWithPrefix = await runActionTool.execute(
      { discover: true, pluginId: 'core:', query: 'profile' },
      { conversationId: 1 },
      {},
    )
    assert.equal(queryWithPrefix.isError, undefined)
    assert.deepEqual(
      (JSON.parse(queryWithPrefix.output[0]!.text) as Array<Record<string, unknown>>).map((i) => i['actionId']),
      ['core:profiles.list', 'core:profiles.no_cli_hidden'],
    )
    const queryByToolName = await runActionTool.execute({ discover: true, query: 'alpha_tool' }, { conversationId: 1 }, {})
    assert.equal(queryByToolName.isError, undefined)
    assert.deepEqual(
      (JSON.parse(queryByToolName.output[0]!.text) as Array<Record<string, unknown>>).map((i) => i['actionId']),
      ['builtin:alpha.tool_action'],
    )

    // 4. Disabled plugin (absent from listActions) disappears immediately.
    activeActions = activeActions.filter((m) => m.pluginId !== 'builtin:zeta')
    const afterDisable = JSON.parse((await runActionTool.execute({ discover: true }, { conversationId: 1 }, {})).output[0]!.text) as Array<Record<string, unknown>>
    assert.ok(!afterDisable.some((item) => String(item['actionId']).startsWith('builtin:zeta.')))

    // 5. Mutual exclusion and malformed argument rejections (all isError: true).
    const invalidCalls: Array<{ args: Record<string, unknown>; expectSubstr: string }> = [
      { args: { discover: true, describe: true }, expectSubstr: 'discover: true cannot be combined with describe: true' },
      { args: { discover: true, actionId: 'builtin:alpha.normal' }, expectSubstr: 'discover: true cannot be combined with actionId' },
      { args: { discover: true, input: {} }, expectSubstr: 'discover: true cannot be combined with input' },
      { args: { discover: true, pluginId: '' }, expectSubstr: 'pluginId' },
      { args: { discover: true, pluginId: '   ' }, expectSubstr: 'pluginId' },
      { args: { discover: true, query: '' }, expectSubstr: 'query' },
      { args: { discover: true, query: '   ' }, expectSubstr: 'query' },
      { args: { pluginId: 'builtin:alpha' }, expectSubstr: 'pluginId is only valid when discover: true' },
      { args: { query: 'foo' }, expectSubstr: 'query is only valid when discover: true' },
      { args: { actionId: 'builtin:alpha.normal', pluginId: 'builtin:alpha' }, expectSubstr: 'pluginId is only valid when discover: true' },
      { args: { actionId: 'builtin:alpha.normal', query: 'foo' }, expectSubstr: 'query is only valid when discover: true' },
      { args: {}, expectSubstr: 'pass discover: true to discover actions' },
      { args: { discover: false }, expectSubstr: 'missing actionId' },
      { args: { list: true }, expectSubstr: 'missing actionId' },
      { args: { actionId: '' }, expectSubstr: 'missing actionId' },
      { args: { actionId: 'no-dot' }, expectSubstr: 'invalid action ID' },
      { args: { actionId: '.trailing' }, expectSubstr: 'invalid action ID' },
      { args: { actionId: 'trailing.' }, expectSubstr: 'invalid action ID' },
    ]
    for (const tc of invalidCalls) {
      const res = await runActionTool.execute(tc.args, { conversationId: 1 }, {})
      assert.equal(res.isError, true, `expected isError: true for args ${JSON.stringify(tc.args)}`)
      assert.ok(
        res.output[0]!.text.includes(tc.expectSubstr),
        `expected error "${res.output[0]!.text}" to include "${tc.expectSubstr}" for args ${JSON.stringify(tc.args)}`,
      )
    }
    assert.equal(invokeCount, 0)
  })

  it('installPluginTools and refreshPluginTools: hot-install and refresh plugin CapabilityDescriptor definitions', { timeout: 60_000 }, async () => {
    const installed: Extension[] = []
    const fakeRegistry = {
      install(ext: Extension) {
        installed.push(ext)
      },
    }

    const fakeToolDeps: HelmxToolDeps = {
      envFabric: createEnvFabric({}).execution,
      dataDir: '/tmp/test',
      defaultCwd: '/tmp/test',
      hubUrl: 'http://127.0.0.1:3202',
      redact: (t) => t.replace(/token-123/g, '***'),
      artifacts: {
        spill: async () => ({ text: 'spill' }),
        get: async () => ({} as never),
        readContent: async () => '',
        readBuffer: async () => new Uint8Array(),
      },
    }

    let executedToolCall: { name: string; args: unknown; context: unknown } | undefined
    let currentTools: CapabilityDescriptor[] = [
      {
        name: 'custom_search',
        description: 'search tool',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
        sourcePluginId: 'test-plugin',
        sourceKind: 'tool',
      },
    ]

    const fakeHost: PluginHostToolTarget = {
      invokeAction: async () => {
        throw new Error('not implemented')
      },
      listTools: () => currentTools,
      listActions: () => [],
      executeTool: async (name: string, args: unknown, context: unknown) => {
        executedToolCall = { name, args, context }
        return `result contains token-123`
      },
    }

    const registryModule = new RuntimeToolRegistry({
      registry: fakeRegistry,
      toolDeps: fakeToolDeps,
      getPluginHost: () => fakeHost,
      isArtifactAuthorized: () => true,
      redact: (t) => t.replace(/token-123/g, '***'),
      getConversation: (id) => ({
        id,
        title: 'test',
        profileId: 'assistant',
        tags: [],
        cwd: '/tmp/test',
        model: 'faux/faux-1',
        thinkingLevel: '',
        status: 'idle',
        stateChangeSeq: 1,
        completionSeq: 0,
        unread: false,
        pinned: false,
        pendingAskCount: 0,
        createdAt: 0,
        updatedAt: 0,
      }),
    })

    registryModule.refreshPluginTools()
    assert.equal(installed.length, 1)
    assert.equal(installed[0]!.name, 'helmx-plugins')
    assert.equal(installed[0]!.tools?.length, 1)
    assert.equal(installed[0]!.tools?.[0]?.name, 'custom_search')

    // Execute plugin tool and verify redaction + context forwarding
    const tool = installed[0]!.tools?.[0] as unknown as {
      execute: (args: unknown, api: unknown, ctx: unknown) => Promise<{
        output: Array<{ type: 'text'; text: string }>
      }>
    }
    const res = await tool.execute(
      { q: 'helmx' },
      { conversationId: 10, callId: 'call-custom-1' },
      { abortSignal: undefined },
    )
    assert.ok(executedToolCall !== undefined)
    const forwardedCtx = executedToolCall.context as Record<string, unknown>
    assert.equal(typeof forwardedCtx['setAbortFallback'], 'function')
    assert.deepEqual(
      {
        name: executedToolCall.name,
        args: executedToolCall.args,
        context: {
          conversationId: forwardedCtx['conversationId'],
          callId: forwardedCtx['callId'],
          signal: forwardedCtx['signal'],
        },
      },
      {
        name: 'custom_search',
        args: { q: 'helmx' },
        context: { conversationId: 10, callId: 'call-custom-1', signal: undefined },
      },
    )
    assert.ok(res.output[0]!.text.includes('***'))
    assert.ok(!res.output[0]!.text.includes('token-123'))

    // Refresh plugin tools after clearing list
    currentTools = []
    registryModule.refreshPluginTools()
    assert.equal(installed.length, 2)
    assert.equal(installed[1]!.name, 'helmx-plugins')
    assert.equal(installed[1]!.tools?.length, 0)
  })

  it('wrapToolExecute: throws unified abort error if abortSignal fired during underlying execution (preserving Error reason)', { timeout: 60_000 }, async () => {
    const ac1 = new AbortController()
    const wrappedNormal = wrapToolExecute(async () => {
      ac1.abort()
      return { output: [{ type: 'text', text: 'late-ok' }] }
    })
    await assert.rejects(
      () => wrappedNormal({} as never, { callId: 'call-abort-1' } as never, { abortSignal: ac1.signal }),
      (error: unknown) => error instanceof DOMException && error.name === 'AbortError',
    )

    const ac2 = new AbortController()
    const customReason = new Error('kernel closing')
    const wrappedErrResult = wrapToolExecute(async () => {
      ac2.abort(customReason)
      return { output: [{ type: 'text', text: 'late-error-result' }], isError: true }
    })
    await assert.rejects(
      () => wrappedErrResult({} as never, { callId: 'call-abort-2' } as never, { abortSignal: ac2.signal }),
      (error: unknown) => error === customReason,
    )
  })

  it('installKernelTools: only read-only tools read and read_artifact declare replay: "safe"; others remain non-safe by default', { timeout: 60_000 }, () => {
    const installed: Extension[] = []
    const fakeToolDeps: HelmxToolDeps = {
      envFabric: createEnvFabric({}).execution,
      dataDir: '/tmp/test',
      defaultCwd: '/tmp/test',
      hubUrl: 'http://127.0.0.1:3202',
      redact: (t) => t,
      artifacts: {
        spill: async () => ({ text: 'spill' }),
        get: async () => ({} as never),
        readContent: async () => '',
        readBuffer: async () => new Uint8Array(),
      },
    }
    const registryModule = new RuntimeToolRegistry({
      registry: {
        install(ext: Extension) {
          installed.push(ext)
        },
      },
      toolDeps: fakeToolDeps,
      getPluginHost: () => undefined,
      isArtifactAuthorized: () => true,
      redact: (t) => t,
      getConversation: (id) => ({
        id,
        title: 'test',
        profileId: 'assistant',
        tags: [],
        cwd: '/tmp/test',
        model: 'faux/faux-1',
        thinkingLevel: '',
        status: 'idle',
        stateChangeSeq: 1,
        completionSeq: 0,
        unread: false,
        pinned: false,
        pendingAskCount: 0,
        createdAt: 0,
        updatedAt: 0,
      }),
    })

    registryModule.installKernelTools()
    const tools = installed[0]!.tools!
    const byName = new Map(tools.map((t) => [t.name, t]))
    assert.equal(byName.get('read')?.replay, 'safe')
    assert.equal(byName.get('read_artifact')?.replay, 'safe')
    for (const unsafeName of ['bash', 'write', 'edit', 'register_artifact', 'run_action']) {
      assert.notEqual(byName.get(unsafeName)?.replay, 'safe', `${unsafeName} must not declare replay: safe`)
    }
  })

  it('installPluginTools and CapabilityRegistry: validate and forward PluginToolSpec.replay (safe/unsafe/omitted)', { timeout: 60_000 }, () => {
    const cap = new CapabilityRegistry()
    cap.registerTool('demo', {
      name: 'safe_tool',
      description: 'safe',
      inputSchema: { type: 'object' },
      replay: 'safe',
      execute: () => ({ ok: true }),
    })
    cap.registerTool('demo', {
      name: 'unsafe_tool',
      description: 'unsafe',
      inputSchema: { type: 'object' },
      replay: 'unsafe',
      execute: () => ({ ok: true }),
    })
    cap.registerTool('demo', {
      name: 'default_tool',
      description: 'default',
      inputSchema: { type: 'object' },
      execute: () => ({ ok: true }),
    })
    assert.throws(
      () =>
        cap.registerTool('demo', {
          name: 'bad_replay_tool',
          description: 'bad',
          inputSchema: { type: 'object' },
          replay: 'always' as never,
          execute: () => ({ ok: true }),
        }),
      (error: unknown) => error instanceof HelmxError && error.code === 'invalid_tool_spec' && error.status === 400,
    )

    const derived = cap.listTools(['demo'])
    const installed: Extension[] = []
    const fakeToolDeps: HelmxToolDeps = {
      envFabric: createEnvFabric({}).execution,
      dataDir: '/tmp/test',
      defaultCwd: '/tmp/test',
      hubUrl: 'http://127.0.0.1:3202',
      redact: (t) => t,
      artifacts: {
        spill: async () => ({ text: 'spill' }),
        get: async () => ({} as never),
        readContent: async () => '',
        readBuffer: async () => new Uint8Array(),
      },
    }
    const registryModule = new RuntimeToolRegistry({
      registry: {
        install(ext: Extension) {
          installed.push(ext)
        },
      },
      toolDeps: fakeToolDeps,
      getPluginHost: () => ({
        invokeAction: async () => undefined,
        executeTool: async () => undefined,
        listTools: () => derived,
        listActions: () => [],
      }),
      isArtifactAuthorized: () => true,
      redact: (t) => t,
      getConversation: (id) => ({
        id,
        title: 'test',
        profileId: 'assistant',
        tags: [],
        cwd: '/tmp/test',
        model: 'faux/faux-1',
        thinkingLevel: '',
        status: 'idle',
        stateChangeSeq: 1,
        completionSeq: 0,
        unread: false,
        pinned: false,
        pendingAskCount: 0,
        createdAt: 0,
        updatedAt: 0,
      }),
    })

    registryModule.refreshPluginTools()
    const tools = installed[0]!.tools!
    const byName = new Map(tools.map((t) => [t.name, t]))
    assert.equal(byName.get('safe_tool')?.replay, 'safe')
    assert.equal(byName.get('unsafe_tool')?.replay, 'unsafe')
    assert.equal(byName.get('default_tool')?.replay, undefined)
    assert.equal(Object.hasOwn(byName.get('default_tool')!, 'replay'), false)
  })

  it('pluginToolResult: explicitly separates output, structuredOutput, and presentationMeta (no details auto-mirror, strict schema + budget)', { timeout: 60_000 }, () => {
    const redact = (t: string) => t.replaceAll('SECRET', '[REDACTED]')
    const structuredSchema = {
      type: 'object',
      properties: { ok: { type: 'boolean' }, payload: { type: 'string' } },
      required: ['ok', 'payload'],
      additionalProperties: false,
    }
    const metaSchema = {
      type: 'object',
      properties: { badge: { type: 'string' }, count: { type: 'integer' } },
      required: ['badge'],
      additionalProperties: false,
    }

    // 1. structuredOutput alone NEVER auto-mirrors to details.
    const noMeta = pluginToolResult(
      { output: 'text SECRET', structuredOutput: { ok: true, payload: 'big SECRET' } },
      redact,
      { structuredOutputSchema: structuredSchema, toolName: 'demo', callId: 'c1' },
    )
    assert.deepEqual(noMeta.output, [{ type: 'text', text: 'text [REDACTED]' }])
    assert.deepEqual(noMeta.structuredOutput, { ok: true, payload: 'big [REDACTED]' })
    assert.equal(noMeta.details, undefined, 'structuredOutput must NOT auto-mirror into persisted details')

    // 2. Both structuredOutput and presentationMeta separated, redacted, and validated independently.
    const both = pluginToolResult(
      {
        output: 'text SECRET',
        structuredOutput: { ok: true, payload: 'full SECRET' },
        presentationMeta: { badge: 'ok SECRET', count: 3 },
      },
      redact,
      { structuredOutputSchema: structuredSchema, presentationMetaSchema: metaSchema, toolName: 'demo', callId: 'c2' },
    )
    assert.deepEqual(both.structuredOutput, { ok: true, payload: 'full [REDACTED]' })
    assert.deepEqual(both.details, { badge: 'ok [REDACTED]', count: 3 })

    // 3. Invalid structuredOutput fails synchronously (never writes dirty details).
    assert.throws(
      () =>
        pluginToolResult(
          {
            output: 'ok',
            structuredOutput: { ok: 'not-bool', payload: 'x' },
            presentationMeta: { badge: 'should-not-persist' },
          },
          redact,
          { structuredOutputSchema: structuredSchema, presentationMetaSchema: metaSchema, toolName: 'demo' },
        ),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_tool_result' && err.message.includes('structuredOutputSchema'),
    )

    // 4. Returning presentationMeta without declaring presentationMetaSchema fails explicitly.
    assert.throws(
      () =>
        pluginToolResult(
          { output: 'ok', presentationMeta: { badge: 'orphan' } },
          redact,
          { toolName: 'demo', callId: 'c3' },
        ),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_tool_result' && err.message.includes('presentationMetaSchema'),
    )

    // 5. Legacy `details` field inside a tool envelope fails explicitly (no backward compatibility layer),
    //    even when returned alone, non-enumerable, or as an accessor property.
    assert.throws(
      () => pluginToolResult({ output: 'ok', details: { badge: 'legacy' } }, redact, { presentationMetaSchema: metaSchema, toolName: 'demo' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_tool_result' && err.message.includes('presentationMeta'),
    )
    assert.throws(
      () => pluginToolResult({ details: { badge: 'details-only' } }, redact, { presentationMetaSchema: metaSchema, toolName: 'demo' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_tool_result' && err.message.includes('presentationMeta'),
    )
    const hiddenDetails = {}
    Object.defineProperty(hiddenDetails, 'details', { enumerable: false, value: { secret: 'x' } })
    assert.throws(
      () => pluginToolResult(hiddenDetails, redact, { presentationMetaSchema: metaSchema, toolName: 'demo' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_tool_result' && err.message.includes('presentationMeta'),
    )
    let getterCalled = false
    const getterDetails = {
      get details() {
        getterCalled = true
        return { secret: 'y' }
      },
    }
    assert.throws(
      () => pluginToolResult(getterDetails, redact, { presentationMetaSchema: metaSchema, toolName: 'demo' }),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_tool_result' && err.message.includes('presentationMeta'),
    )
    assert.equal(getterCalled, false, 'details getter must be rejected via descriptor check without evaluation')

    // 6. Oversized (>64 KiB), non-plain, prototype-key, or schema-invalid presentationMeta fails without truncation.
    assert.throws(
      () =>
        pluginToolResult(
          { output: 'ok', presentationMeta: { badge: 'x'.repeat(TOOL_PRESENTATION_META_MAX_BYTES) } },
          redact,
          { presentationMetaSchema: metaSchema, toolName: 'demo' },
        ),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_tool_result' && err.message.includes('max byte size'),
    )
    assert.throws(
      () =>
        pluginToolResult(
          { output: 'ok', presentationMeta: { badge: 'ok', extra: 1 } },
          redact,
          { presentationMetaSchema: metaSchema, toolName: 'demo' },
        ),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_tool_result' && err.message.includes('presentationMetaSchema'),
    )
    assert.throws(
      () =>
        pluginToolResult(
          { output: 'ok', presentationMeta: [1, 2] },
          redact,
          { presentationMetaSchema: metaSchema, toolName: 'demo' },
        ),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_tool_result',
    )
    assert.throws(
      () =>
        pluginToolResult(
          { output: 'ok', presentationMeta: JSON.parse('{"badge":"ok","__proto__":1}') },
          redact,
          { presentationMetaSchema: { type: 'object' }, toolName: 'demo' },
        ),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_tool_result' && err.message.includes('prototype key'),
    )
  })

  it('exposeAsTool action via RuntimeToolRegistry: forwards structuredOutputSchema, never misidentifies business objects as envelopes, and guards projectPresentationMeta', { timeout: 60_000 }, async () => {
    const cap = new CapabilityRegistry()
    const tracker = new PluginTaskTracker()
    const outSchema = {
      type: 'object',
      properties: {
        output: { type: 'number' },
        isError: { type: 'string' },
        structuredOutput: { type: 'string' },
        presentationMeta: { type: 'number' },
        details: { type: 'string' },
        secretLine: { type: 'string' },
      },
      required: ['output', 'isError'],
    }
    const metaSchema = {
      type: 'object',
      properties: { code: { type: 'integer' }, label: { type: 'string' } },
      required: ['code', 'label'],
      additionalProperties: false,
    }
    let metaMode: 'valid' | 'undefined' | 'invalid_schema' | 'oversized' = 'valid'
    cap.registerAction('biz', {
      id: 'report',
      description: 'returns raw business object colliding with envelope keys',
      inputSchema: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
      outputSchema: outSchema,
      exposeAsTool: true,
      presentationMetaSchema: metaSchema,
      projectPresentationMeta: (input: { tag: string }, out: { output: number }) => {
        if (metaMode === 'undefined') return undefined
        if (metaMode === 'invalid_schema') return { wrong: true }
        if (metaMode === 'oversized') return { code: out.output, label: 'z'.repeat(TOOL_PRESENTATION_META_MAX_BYTES) }
        return { code: out.output, label: `${input.tag}:SEC"RET\nLINE` }
      },
      handler: () => ({
        output: 42,
        isError: 'not-a-boolean',
        structuredOutput: 'business-str',
        presentationMeta: 99,
        details: 'business-details',
        secretLine: 'SEC"RET\nLINE',
      }),
    })

    const fakeConv = {
      id: 1,
      title: 't',
      profileId: 'assistant',
      tags: [],
      cwd: '/tmp/test',
      model: 'faux/faux-1',
      thinkingLevel: '',
      status: 'idle' as const,
      stateChangeSeq: 1,
      completionSeq: 0,
      unread: false,
      pinned: false,
      pendingAskCount: 0,
      createdAt: 0,
      updatedAt: 0,
    }
    const execOpts = {
      assertActive: () => {},
      getConversation: () => fakeConv,
      tracker,
      isPluginRegistered: () => true,
    }
    const installed: Extension[] = []
    const redact = (t: string) => t.replaceAll('SEC"RET\nLINE', '[REDACTED]')
    const fakeToolDeps: HelmxToolDeps = {
      envFabric: createEnvFabric({}).execution,
      dataDir: '/tmp/test',
      defaultCwd: '/tmp/test',
      hubUrl: 'http://127.0.0.1:3202',
      redact,
      artifacts: {
        spill: async () => ({ text: 'spill' }),
        get: async () => ({} as never),
        readContent: async () => '',
        readBuffer: async () => new Uint8Array(),
      },
    }
    const registryModule = new RuntimeToolRegistry({
      registry: { install(ext: Extension) { installed.push(ext) } },
      toolDeps: fakeToolDeps,
      getPluginHost: () => ({
        invokeAction: (p, a, input, ctx) => cap.invokeAction(p, a, input, ctx ?? {}, execOpts),
        executeTool: (name, input, ctx) => cap.executeTool(name, input, ctx, execOpts),
        listTools: () => cap.listTools(['biz']),
        listActions: () => cap.listActions(['biz']),
      }),
      isArtifactAuthorized: () => true,
      redact,
      getConversation: () => fakeConv,
    })

    registryModule.installKernelTools()
    registryModule.refreshPluginTools()

    const pluginExt = installed.find((e) => e.name === 'helmx-plugins')!
    const derivedTool = pluginExt.tools![0]!
    // Gap A fixed: structuredOutputSchema forwarded to pi-durable defineTool.
    assert.deepEqual((derivedTool as { structuredOutputSchema?: unknown }).structuredOutputSchema, outSchema)
    assert.deepEqual(registryModule.getToolSchemas(derivedTool.name), {
      structuredOutputSchema: outSchema,
      presentationMetaSchema: metaSchema,
    })
    assert.ok(registryModule.getToolSchemas('edit')?.presentationMetaSchema !== undefined)
    assert.ok(registryModule.getToolSchemas('read')?.presentationMetaSchema !== undefined)
    assert.equal(registryModule.getToolSchemas('register_artifact')?.presentationMetaSchema, ARTIFACT_REGISTER_META_SCHEMA)
    assert.equal(registryModule.getToolSchemas('read_artifact')?.presentationMetaSchema, ARTIFACT_READ_META_SCHEMA)

    // Gap C fixed: naked business object with output/isError/structuredOutput/presentationMeta/details keys succeeds.
    const res = await derivedTool.execute({ tag: 'run' }, { conversationId: 1, callId: 'c1' } as never, {} as never)
    assert.equal(res.isError, undefined)
    const parsedText = JSON.parse((res.output as Array<{ text: string }>)[0]!.text) as Record<string, unknown>
    assert.equal(parsedText['output'], 42)
    assert.equal(parsedText['isError'], 'not-a-boolean')
    assert.equal(parsedText['secretLine'], '[REDACTED]', 'per-value JSON redaction must redact secrets containing quotes and newlines')
    assert.deepEqual(res.structuredOutput, parsedText)
    assert.deepEqual(res.details, { code: 42, label: 'run:[REDACTED]' })

    // Undefined projection omits details cleanly (no structuredOutput auto-mirror).
    metaMode = 'undefined'
    const noMetaRes = await derivedTool.execute({ tag: 'run' }, { conversationId: 1, callId: 'c2' } as never, {} as never)
    assert.equal(noMetaRes.details, undefined)
    assert.deepEqual(noMetaRes.structuredOutput, parsedText)

    // Invalid schema or oversized projection fails explicitly without truncation.
    metaMode = 'invalid_schema'
    await assert.rejects(
      () => derivedTool.execute({ tag: 'run' }, { conversationId: 1, callId: 'c3' } as never, {} as never),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_tool_result' && err.message.includes('presentationMetaSchema'),
    )
    metaMode = 'oversized'
    await assert.rejects(
      () => derivedTool.execute({ tag: 'run' }, { conversationId: 1, callId: 'c4' } as never, {} as never),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_tool_result' && err.message.includes('max byte size'),
    )

    // Direct actionToolResult sanity check: no details without projector.
    const bare = actionToolResult({ output: 1, isError: 'x' }, {}, redact, { structuredOutputSchema: outSchema, toolName: 'biz_act' })
    assert.equal(bare.details, undefined)
    assert.deepEqual(bare.structuredOutput, { output: 1, isError: 'x' })
  })

  it('HookBridge.afterTool & prepareToolResultWith: enforce presentationMeta/structuredOutput guard once without double-redaction', { timeout: 60_000 }, async () => {
    let redactCalls = 0
    const redact = (t: string) => {
      redactCalls += 1
      return t.replaceAll('SECRET', '[REDACTED]')
    }
    const metaSchema = {
      type: 'object',
      properties: { badge: { type: 'string' } },
      required: ['badge'],
      additionalProperties: false,
    }
    const structuredSchema = {
      type: 'object',
      properties: { ok: { type: 'boolean' } },
      required: ['ok'],
      additionalProperties: false,
    }

    const fakeHost = {
      listTools: () => [
        {
          name: 'guarded_tool',
          description: 'guarded',
          inputSchema: { type: 'object' },
          structuredOutputSchema: structuredSchema,
          presentationMetaSchema: metaSchema,
          sourcePluginId: 'demo',
          sourceKind: 'tool' as const,
        },
        {
          name: 'plain_tool',
          description: 'plain',
          inputSchema: { type: 'object' },
          sourcePluginId: 'demo',
          sourceKind: 'tool' as const,
        },
      ],
      listActions: () => [],
      runHook: async () => ({ action: 'continue' }),
      runHookAround: async (_name: string, payload: unknown, next: (p: unknown) => Promise<unknown>) => next(payload),
    } as unknown as PluginHost

    let installedExt: Extension | undefined
    const artifacts = {
      spill: async (_convId: number, _id: string, text: string) => ({ text }),
    }
    const bridge = new HookBridge({
      registry: { install(ext: Extension) { installedExt = ext } },
      pluginHost: () => fakeHost,
      prepareToolResult: (convId, res, opts) => prepareToolResultWith(artifacts, redact, convId, res, opts),
      safeSummary: () => undefined,
      currentRunInputs: () => [],
      redact,
      artifacts,
    })
    bridge.install()

    const toolHook = (installedExt!.hooks![0] as unknown as {
      handlers: {
        afterTool: (
          call: { id: string; name: string; arguments: Record<string, unknown> },
          result: Record<string, unknown>,
          api: { conversationId: number },
        ) => Promise<Record<string, unknown>>
      }
    }).handlers

    // 1. Valid result: redacts output, structuredOutput, and details in a single guard pass (no double guardToolExecutionResult).
    const sampleRaw = {
      output: [{ type: 'text' as const, text: 'out SECRET' }],
      structuredOutput: { ok: true },
      details: { badge: 'new SECRET' },
    }
    redactCalls = 0
    await prepareToolResultWith(artifacts, redact, 1, sampleRaw, {
      toolName: 'guarded_tool',
      callId: 'c0',
      structuredOutputSchema: structuredSchema,
      presentationMetaSchema: metaSchema,
      enforceSchemas: true,
    })
    const singlePassCalls = redactCalls
    assert.ok(singlePassCalls > 0)

    redactCalls = 0
    const okRes = await toolHook.afterTool(
      { id: 'c1', name: 'guarded_tool', arguments: {} },
      sampleRaw,
      { conversationId: 1 },
    )
    assert.equal(okRes['isError'], undefined)
    assert.deepEqual(okRes['output'], [{ type: 'text', text: 'out [REDACTED]' }])
    assert.deepEqual(okRes['structuredOutput'], { ok: true })
    assert.deepEqual(okRes['details'], { badge: 'new [REDACTED]' })
    // Single pass: afterTool must match one prepareToolResultWith pass (double guard would be 2x).
    assert.equal(
      redactCalls,
      singlePassCalls,
      `afterTool must run guardToolExecutionResult only once (got ${redactCalls} redact calls vs single-pass baseline ${singlePassCalls})`,
    )

    // 2. Invalid raw tool results MUST all converge to `isError: true` with `details: undefined` and `structuredOutput: undefined`.
    const deep13 = (() => {
      let cur: unknown = { leaf: 1 }
      for (let i = 0; i < TOOL_PRESENTATION_META_MAX_DEPTH; i += 1) cur = { next: cur }
      return cur
    })()
    const tooManyNodes = { items: Array.from({ length: TOOL_PRESENTATION_META_MAX_NODES }, (_, i) => i) }
    const nonEnumMeta: Record<string, unknown> = { badge: 'ok' }
    Object.defineProperty(nonEnumMeta, 'hidden', { value: 'SECRET', enumerable: false })
    const symbolMeta: Record<PropertyKey, unknown> = { badge: 'ok', [Symbol('k')]: 'v' }
    const arrWithExtra = [1] as unknown[] & { extra?: string }
    arrWithExtra.extra = 'dropped'
    const badCases: Array<{ label: string; toolName: string; rawResult: Record<string, unknown>; pattern: RegExp }> = [
      {
        label: 'details on tool without presentationMetaSchema rejected',
        toolName: 'plain_tool',
        rawResult: { output: [{ type: 'text', text: 'ok' }], details: { badge: 'x' } },
        pattern: /presentationMetaSchema/,
      },
      {
        label: 'details violating schema rejected',
        toolName: 'guarded_tool',
        rawResult: { output: [{ type: 'text', text: 'ok' }], details: { badge: 123 } },
        pattern: /presentationMetaSchema/,
      },
      {
        label: 'details > 64 KiB rejected without truncation',
        toolName: 'guarded_tool',
        rawResult: { output: [{ type: 'text', text: 'ok' }], details: { badge: 'a'.repeat(TOOL_PRESENTATION_META_MAX_BYTES) } },
        pattern: /max byte size/,
      },
      {
        label: 'details depth > 12 rejected',
        toolName: 'guarded_tool',
        rawResult: { output: [{ type: 'text', text: 'ok' }], details: deep13 },
        pattern: /max nesting depth/,
      },
      {
        label: 'details nodes > 2000 rejected',
        toolName: 'guarded_tool',
        rawResult: { output: [{ type: 'text', text: 'ok' }], details: tooManyNodes },
        pattern: /max node count/,
      },
      {
        label: 'details prototype key rejected',
        toolName: 'guarded_tool',
        rawResult: { output: [{ type: 'text', text: 'ok' }], details: JSON.parse('{"badge":"ok","__proto__":1}') },
        pattern: /prototype key/,
      },
      {
        label: 'details NaN rejected (not laundered to null)',
        toolName: 'guarded_tool',
        rawResult: { output: [{ type: 'text', text: 'ok' }], details: { badge: 'ok', bad: Number.NaN } },
        pattern: /non-finite/,
      },
      {
        label: 'details non-enumerable own property rejected (not silently dropped)',
        toolName: 'guarded_tool',
        rawResult: { output: [{ type: 'text', text: 'ok' }], details: nonEnumMeta },
        pattern: /non-enumerable/,
      },
      {
        label: 'details symbol own key rejected (not silently dropped)',
        toolName: 'guarded_tool',
        rawResult: { output: [{ type: 'text', text: 'ok' }], details: symbolMeta },
        pattern: /symbol key/,
      },
      {
        label: 'details array extra own property rejected (not silently dropped)',
        toolName: 'guarded_tool',
        rawResult: { output: [{ type: 'text', text: 'ok' }], details: { badge: 'ok', items: arrWithExtra } },
        pattern: /extra own property/,
      },
      {
        label: 'structuredOutput violating schema rejected',
        toolName: 'guarded_tool',
        rawResult: { output: [{ type: 'text', text: 'ok' }], structuredOutput: { ok: 'nope' }, details: { badge: 'ok' } },
        pattern: /structuredOutputSchema/,
      },
      {
        label: 'structuredOutput on tool without structuredOutputSchema rejected',
        toolName: 'plain_tool',
        rawResult: { output: [{ type: 'text', text: 'ok' }], structuredOutput: { ok: true } },
        pattern: /structuredOutputSchema/,
      },
    ]
    for (const c of badCases) {
      const res = await toolHook.afterTool(
        { id: `bad-${c.label}`, name: c.toolName, arguments: {} },
        c.rawResult,
        { conversationId: 1 },
      )
      assert.equal(res['isError'], true, `${c.label}: must set isError: true`)
      assert.equal(res['details'], undefined, `${c.label}: must NOT persist details`)
      assert.equal(res['structuredOutput'], undefined, `${c.label}: must NOT persist structuredOutput`)
      const text = ((res['output'] as Array<{ text: string }>)[0] ?? { text: '' }).text
      assert.match(text, c.pattern, `${c.label}: unexpected error text "${text}"`)
    }

    // 3. Direct prepareToolResultWith rejects non-finite / undefined / prototype key / accessor / oversized details before JSON.stringify.
    await assert.rejects(
      () => prepareToolResultWith(artifacts, redact, 1, { output: [{ type: 'text', text: 'ok' }], details: { n: Number.NaN } as never }),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_tool_result',
    )
    await assert.rejects(
      () => prepareToolResultWith(artifacts, redact, 1, { output: [{ type: 'text', text: 'ok' }], details: { u: undefined } as never }),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_tool_result',
    )
    await assert.rejects(
      () => prepareToolResultWith(artifacts, redact, 1, { output: [{ type: 'text', text: 'ok' }], details: JSON.parse('{"__proto__":1}') }),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_tool_result',
    )

    // 4. Enumerable getters on details must NEVER execute and must fail closed (cleared details + isError: true).
    let detailsGetterCalled = false
    const makeDetailsGetter = () => {
      const obj: Record<string, unknown> = {}
      Object.defineProperty(obj, 'badge', {
        get() {
          detailsGetterCalled = true
          return 'forged'
        },
        enumerable: true,
      })
      return obj
    }

    await assert.rejects(
      () => prepareToolResultWith(artifacts, redact, 1, { output: [{ type: 'text', text: 'ok' }], details: makeDetailsGetter() as never }),
      (err: unknown) => err instanceof HelmxError && err.code === 'invalid_tool_result' && err.message.includes('accessor'),
    )
    assert.equal(detailsGetterCalled, false, 'prepareToolResultWith must reject details getter without invocation')

    const rawDetailsRes = await toolHook.afterTool(
      { id: 'bad-details-getter-raw', name: 'guarded_tool', arguments: {} },
      { output: [{ type: 'text', text: 'orig' }], details: makeDetailsGetter() },
      { conversationId: 1 },
    )
    assert.equal(detailsGetterCalled, false, 'HookBridge.afterTool must reject raw details getter without invocation')
    assert.equal(rawDetailsRes['isError'], true)
    assert.equal(rawDetailsRes['details'], undefined)
    assert.match(((rawDetailsRes['output'] as Array<{ text: string }>)[0] ?? { text: '' }).text, /accessor/)
  })

  it('prepareToolResultWith: exempts self-bounded read/read_artifact/bash from outer spill while enforcing redaction and schema guard', { timeout: 60_000 }, async () => {
    let spillCalls = 0
    const artifacts = {
      spill: async (_convId: number, _id: string, text: string) => {
        spillCalls += 1
        return { text: `spilled:${text.slice(0, 8)}`, artifact: { id: 'spill-1' } }
      },
    }
    const redact = (t: string) => t.replaceAll('SECRET', '[REDACTED]')
    const largeText = `${'a'.repeat(40_000)} SECRET`
    for (const toolName of ['read', 'read_artifact', 'bash']) {
      const guarded = await prepareToolResultWith(
        artifacts,
        redact,
        1,
        { output: [{ type: 'text', text: largeText }] },
        { toolName },
      )
      assert.equal(spillCalls, 0, `${toolName} must skip outer spill`)
      const outText = (guarded.output?.[0] as { text: string }).text
      assert.ok(outText.includes('[REDACTED]') && !outText.includes('SECRET'))
      assert.equal(outText.length, largeText.length + '[REDACTED]'.length - 'SECRET'.length)
    }

    const spilledPlugin = await prepareToolResultWith(
      artifacts,
      redact,
      1,
      { output: [{ type: 'text', text: largeText }] },
      { toolName: 'other_tool' },
    )
    assert.equal(spillCalls, 1, 'non-exempt tool still passes through outer spill')
    assert.equal((spilledPlugin.output?.[0] as { text: string }).text, 'spilled:aaaaaaaa')
  })

  it('guardToolExecutionResult: validates and redacts rest envelope fields without JSON.stringify, preserving output/diagnostics/usage/control and rejecting non-JSON disguises', { timeout: 60_000 }, () => {
    const redact = (s: string) => s.replaceAll('SECRET', '[REDACTED]')

    // 1. Valid complete envelope (output text+image, isError, diagnostics, usage, control, structuredOutput, details)
    const guarded = guardToolExecutionResult(
      {
        output: [
          { type: 'text', text: 'hello SECRET', textSignature: 'sig-SECRET' },
          { type: 'image', data: 'base64-SECRET', mimeType: 'image/png' },
        ],
        isError: false,
        diagnostics: [
          { severity: 'info', message: 'info SECRET' },
          { severity: 'warn', message: 'warn SECRET', code: 'CODE_SECRET' },
          { severity: 'error', message: 'err' },
        ],
        usage: {
          input: 12,
          output: 8,
          cacheRead: 2,
          cacheWrite: 1,
          cacheWrite1h: 1,
          reasoning: 3,
          totalTokens: 23,
          cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03, totalFromProvider: true },
        },
        control: {
          addTools: ['tool_SECRET'],
          terminate: false,
          handoff: 'continue with SECRET',
        },
        structuredOutput: { ok: true, token: 'SECRET' },
        details: { badge: 'ok SECRET' },
      },
      redact,
      {
        toolName: 'full_tool',
        callId: 'call-1',
        structuredOutputSchema: { type: 'object', properties: { ok: { type: 'boolean' }, token: { type: 'string' } }, required: ['ok', 'token'], additionalProperties: false },
        presentationMetaSchema: { type: 'object', properties: { badge: { type: 'string' } }, required: ['badge'], additionalProperties: false },
        enforceSchemas: true,
      },
    )
    assert.deepEqual(guarded, {
      output: [
        { type: 'text', text: 'hello [REDACTED]', textSignature: 'sig-[REDACTED]' },
        { type: 'image', data: 'base64-[REDACTED]', mimeType: 'image/png' },
      ],
      isError: false,
      diagnostics: [
        { severity: 'info', message: 'info [REDACTED]' },
        { severity: 'warn', message: 'warn [REDACTED]', code: 'CODE_[REDACTED]' },
        { severity: 'error', message: 'err' },
      ],
      usage: {
        input: 12,
        output: 8,
        cacheRead: 2,
        cacheWrite: 1,
        cacheWrite1h: 1,
        reasoning: 3,
        totalTokens: 23,
        cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03, totalFromProvider: true },
      },
      control: {
        addTools: ['tool_[REDACTED]'],
        terminate: false,
        handoff: 'continue with [REDACTED]',
      },
      structuredOutput: { ok: true, token: '[REDACTED]' },
      details: { badge: 'ok [REDACTED]' },
    })

    // pi-durable finalResult spreads `details: undefined` when no presentationMeta is emitted; must stay valid.
    const withoutDetails = guardToolExecutionResult(
      { output: [{ type: 'text', text: 'ok' }], details: undefined, diagnostics: [] },
      redact,
    )
    assert.deepEqual(withoutDetails, { output: [{ type: 'text', text: 'ok' }], diagnostics: [] })
    assert.equal('details' in withoutDetails, false)

    // 2. Every non-JSON / disguised / dangerous rest-field payload must fail explicitly with invalid_tool_result.
    let getterOrToJsonInvoked = false
    const makeGetterObj = (key: string, enumerable: boolean) => {
      const o: Record<string, unknown> = { type: 'text', text: 'ok' }
      Object.defineProperty(o, key, {
        get() {
          getterOrToJsonInvoked = true
          return 'forged'
        },
        enumerable,
      })
      return o
    }

    class DisguisedBlock {
      toJSON() {
        getterOrToJsonInvoked = true
        return { type: 'text', text: 'forged' }
      }
    }
    class DisguisedResult {
      toJSON() {
        getterOrToJsonInvoked = true
        return { output: [{ type: 'text', text: 'forged' }] }
      }
    }
    const plainWithToJson = {
      type: 'text',
      text: 'ok',
      toJSON() {
        getterOrToJsonInvoked = true
        return { type: 'text', text: 'forged' }
      },
    }
    const nonEnumToJson = { type: 'text', text: 'ok' }
    Object.defineProperty(nonEnumToJson, 'toJSON', {
      value: () => {
        getterOrToJsonInvoked = true
        return { type: 'text', text: 'forged' }
      },
      enumerable: false,
    })

    const cyclicDiag: Record<string, unknown> = { severity: 'warn', message: 'loop' }
    cyclicDiag['self'] = cyclicDiag

    const nonEnumRoot: Record<string, unknown> = { output: [{ type: 'text', text: 'ok' }] }
    Object.defineProperty(nonEnumRoot, 'SECRET_HIDDEN', { value: 'SECRET', enumerable: false })

    const symRoot: Record<PropertyKey, unknown> = { output: [{ type: 'text', text: 'ok' }] }
    symRoot[Symbol('SECRET_SYM')] = 'x'

    const symNested: Record<PropertyKey, unknown> = { severity: 'info', message: 'ok' }
    symNested[Symbol('nested')] = 1

    // eslint-disable-next-line no-sparse-arrays
    const sparseOutput = [, { type: 'text', text: 'ok' }]
    const extraPropArray = [{ type: 'text', text: 'ok' }] as unknown[] & { extra?: string }
    extraPropArray.extra = 'sneaky'
    const protoKeyArray = [{ type: 'text', text: 'ok' }]
    Object.defineProperty(protoKeyArray, '__proto__', { value: { polluted: true }, enumerable: false })
    const getterElemArray = [{ type: 'text', text: 'ok' }]
    Object.defineProperty(getterElemArray, '0', {
      get() {
        getterOrToJsonInvoked = true
        return { type: 'text', text: 'forged' }
      },
      enumerable: true,
    })

    const badPayloads: Array<{ label: string; value: unknown }> = [
      { label: 'non-plain result (class with toJSON)', value: new DisguisedResult() },
      { label: 'null result', value: null },
      { label: 'undefined top-level output', value: { output: undefined } },
      { label: 'undefined top-level isError', value: { output: [], isError: undefined } },
      { label: 'undefined nested output property', value: { output: [{ type: 'text', text: 'ok', textSignature: undefined }] } },
      { label: 'undefined nested diagnostic code', value: { diagnostics: [{ severity: 'warn', message: 'm', code: undefined }] } },
      { label: 'symbol value in output', value: { output: [{ type: 'text', text: Symbol('s') }] } },
      { label: 'symbol own key on root', value: symRoot },
      { label: 'symbol own key on nested diagnostic', value: { diagnostics: [symNested] } },
      { label: 'function value in output', value: { output: [{ type: 'text', text: () => 'x' }] } },
      { label: 'bigint in usage', value: { usage: { input: 10n, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } },
      { label: 'NaN in usage', value: { usage: { input: Number.NaN, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } } },
      { label: 'Infinity in usage cost', value: { usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: Number.POSITIVE_INFINITY } } } },
      { label: 'circular reference in diagnostics', value: { diagnostics: [cyclicDiag] } },
      { label: 'non-enumerable root key', value: nonEnumRoot },
      { label: 'enumerable getter on output block', value: { output: [makeGetterObj('textSignature', true)] } },
      { label: 'non-enumerable getter on output block', value: { output: [makeGetterObj('lazy', false)] } },
      { label: 'enumerable getter on array element', value: { output: getterElemArray } },
      { label: 'prototype key __proto__ on root', value: JSON.parse('{"output":[],"__proto__":1}') },
      { label: 'prototype key constructor in diagnostics', value: { diagnostics: [{ severity: 'warn', message: 'm', constructor: {} }] } },
      { label: 'prototype key prototype in control', value: { control: { terminate: true, prototype: {} } } },
      { label: 'prototype key on output array', value: { output: protoKeyArray } },
      { label: 'toJSON method on plain object', value: { output: [plainWithToJson] } },
      { label: 'non-enumerable toJSON on plain object', value: { output: [nonEnumToJson] } },
      { label: 'class instance with toJSON in output', value: { output: [new DisguisedBlock()] } },
      { label: 'Date (builtin toJSON) in output', value: { output: [new Date()] } },
      { label: 'sparse array hole in output', value: { output: sparseOutput } },
      { label: 'extra own property on output array', value: { output: extraPropArray } },
      { label: 'unsupported top-level field', value: { output: [], forged: 'SECRET' } },
      { label: 'unsupported field in diagnostic', value: { diagnostics: [{ severity: 'info', message: 'ok', extra: 1 }] } },
      { label: 'non-finite structuredOutput without schema', value: { output: [], structuredOutput: { n: Number.NEGATIVE_INFINITY } } },
      {
        label: 'enumerable getter on details root',
        value: {
          output: [],
          details: Object.defineProperty({ ok: true }, 'SECRET_BADGE', {
            get() {
              getterOrToJsonInvoked = true
              return 'forged'
            },
            enumerable: true,
          }),
        },
      },
      {
        label: 'enumerable getter nested inside details',
        value: {
          output: [],
          details: {
            nested: Object.defineProperty({ ok: true }, 'badge', {
              get() {
                getterOrToJsonInvoked = true
                return 'forged'
              },
              enumerable: true,
            }),
          },
        },
      },
      {
        label: 'write-only setter on details',
        value: {
          output: [],
          details: Object.defineProperty({ ok: true }, 'writeOnly', {
            set() {
              getterOrToJsonInvoked = true
            },
            enumerable: true,
          }),
        },
      },
      {
        label: 'enumerable getter on array element inside details',
        value: {
          output: [],
          details: {
            items: Object.defineProperty(['a'], '0', {
              get() {
                getterOrToJsonInvoked = true
                return 'forged'
              },
              enumerable: true,
            }),
          },
        },
      },
    ]

    for (const c of badPayloads) {
      assert.throws(
        () => guardToolExecutionResult(c.value as never, redact, { toolName: 'test_tool' }),
        (err: unknown) => {
          assert.ok(err instanceof HelmxError, `${c.label}: expected HelmxError, got ${String(err)}`)
          assert.equal(err.code, 'invalid_tool_result', `${c.label}: expected invalid_tool_result, got ${err.code}`)
          assert.equal(err.status, 500, `${c.label}: expected status 500`)
          assert.equal(err.message.includes('SECRET'), false, `${c.label}: error message leaked secret: ${err.message}`)
          return true
        },
        `${c.label}: must throw invalid_tool_result`,
      )
    }
    assert.equal(getterOrToJsonInvoked, false, 'getters and toJSON disguises must never be invoked during guard')
  })

  it('pluginToolResult & HookBridge.afterTool: validates, redacts, and passes through PluginToolResultEnvelope.control while rejecting invalid/forbidden payloads', { timeout: 60_000 }, async () => {
    const redact = (s: string) => s.replaceAll('SECRET', '[REDACTED]')

    // 1. Valid control shapes (including control-only envelope, terminate boolean, exact 128 KiB handoff, and redaction)
    const validControl: PluginToolControl = { handoff: 'resume with SECRET', terminate: true }
    const envelope: PluginToolResultEnvelope = {
      output: 'switching model SECRET',
      control: validControl,
    }
    const fullRes = pluginToolResult(envelope, redact, { toolName: 'plan_propose', callId: 'c1' })
    assert.deepEqual(fullRes, {
      output: [{ type: 'text', text: 'switching model [REDACTED]' }],
      control: { handoff: 'resume with [REDACTED]', terminate: true },
    })

    const controlOnlyRes = pluginToolResult({ control: { handoff: 'only handoff SECRET' } }, redact, { toolName: 'plan_propose' })
    assert.deepEqual(controlOnlyRes, {
      output: [],
      control: { handoff: 'only handoff [REDACTED]' },
    })

    const falseErrorAndTerminate = pluginToolResult(
      { output: 'ok', isError: false, control: { terminate: false } },
      redact,
      { toolName: 'plan_propose' },
    )
    assert.deepEqual(falseErrorAndTerminate, {
      output: [{ type: 'text', text: 'ok' }],
      control: { terminate: false },
    })

    const maxBytes = 128 * 1024
    const exactBoundary = pluginToolResult({ output: 'ok', control: { handoff: 'a'.repeat(maxBytes) } }, redact)
    assert.equal(exactBoundary.control?.handoff?.length, maxBytes)

    // 2. Invalid control shapes and disallowed combinations must all throw HelmxError('invalid_tool_result') without invoking getters.
    let getterInvoked = false
    const getterControl: Record<string, unknown> = {}
    Object.defineProperty(getterControl, 'handoff', {
      get() {
        getterInvoked = true
        return 'forged'
      },
      enumerable: true,
    })
    const setterControl: Record<string, unknown> = {}
    Object.defineProperty(setterControl, 'terminate', {
      set() {
        getterInvoked = true
      },
      enumerable: true,
    })
    const nonEnumControl: Record<string, unknown> = { handoff: 'ok' }
    Object.defineProperty(nonEnumControl, 'hidden', { value: 1, enumerable: false })
    const symbolControl: Record<PropertyKey, unknown> = { handoff: 'ok', [Symbol('k')]: 1 }
    const outerAccessorEnvelope: Record<string, unknown> = { output: 'ok' }
    Object.defineProperty(outerAccessorEnvelope, 'control', {
      get() {
        getterInvoked = true
        return { handoff: 'forged' }
      },
      enumerable: true,
    })
    const outerNonEnumEnvelope: Record<string, unknown> = { output: 'ok' }
    Object.defineProperty(outerNonEnumEnvelope, 'control', { value: { handoff: 'ok' }, enumerable: false })

    const invalidCases: Array<{ label: string; payload: unknown }> = [
      { label: 'empty handoff string', payload: { output: 'ok', control: { handoff: '' } } },
      { label: 'whitespace-only handoff string', payload: { output: 'ok', control: { handoff: '  \n\t ' } } },
      { label: 'handoff reduced to empty after redact', payload: { output: 'ok', control: { handoff: 'EMPTY_AFTER_REDACT' } } },
      { label: 'non-string handoff', payload: { output: 'ok', control: { handoff: 123 } } },
      { label: 'ASCII handoff > 128 KiB', payload: { output: 'ok', control: { handoff: 'a'.repeat(maxBytes + 1) } } },
      { label: 'UTF-8 multibyte handoff > 128 KiB', payload: { output: 'ok', control: { handoff: '中'.repeat(43_691) } } },
      { label: 'non-boolean terminate', payload: { output: 'ok', control: { terminate: 'true' } } },
      { label: 'rejected addTools', payload: { output: 'ok', control: { addTools: ['bash'] } } },
      { label: 'rejected unknown key', payload: { output: 'ok', control: { handoff: 'ok', extra: 1 } } },
      { label: 'rejected secret unknown key', payload: { output: 'ok', control: { SECRET_KEY: 1 } } },
      { label: 'prototype key __proto__', payload: JSON.parse('{"output":"ok","control":{"handoff":"ok","__proto__":1}}') },
      { label: 'prototype key constructor', payload: { output: 'ok', control: { constructor: {} } } },
      { label: 'prototype key prototype', payload: { output: 'ok', control: { prototype: {} } } },
      { label: 'non-enumerable property on control', payload: { output: 'ok', control: nonEnumControl } },
      { label: 'accessor getter on control', payload: { output: 'ok', control: getterControl } },
      { label: 'accessor setter on control', payload: { output: 'ok', control: setterControl } },
      { label: 'symbol own key on control', payload: { output: 'ok', control: symbolControl } },
      { label: 'undefined value inside control', payload: { output: 'ok', control: { handoff: 'ok', terminate: undefined } } },
      { label: 'non-plain control null', payload: { output: 'ok', control: null } },
      { label: 'non-plain control array', payload: { output: 'ok', control: ['handoff'] } },
      { label: 'non-plain control Date', payload: { output: 'ok', control: new Date() } },
      { label: 'outer envelope getter for control', payload: outerAccessorEnvelope },
      { label: 'outer envelope non-enumerable control', payload: outerNonEnumEnvelope },
      { label: 'isError: true + control.handoff', payload: { output: 'err', isError: true, control: { handoff: 'next' } } },
      { label: 'isError: true + control.terminate', payload: { output: 'err', isError: true, control: { terminate: true } } },
      { label: 'isError: true + empty control', payload: { isError: true, control: {} } },
    ]

    const testRedact = (s: string) => redact(s).replaceAll('EMPTY_AFTER_REDACT', '   ')
    for (const c of invalidCases) {
      assert.throws(
        () => pluginToolResult(c.payload, testRedact, { toolName: 'plan_propose', callId: 'c-bad' }),
        (err: unknown) => {
          assert.ok(err instanceof HelmxError, `${c.label}: expected HelmxError, got ${String(err)}`)
          assert.equal(err.code, 'invalid_tool_result', `${c.label}: expected invalid_tool_result, got ${err.code}`)
          assert.equal(err.status, 500, `${c.label}: expected status 500`)
          assert.equal(err.message.includes('SECRET'), false, `${c.label}: error message leaked secret: ${err.message}`)
          return true
        },
        `${c.label}: must throw invalid_tool_result`,
      )
    }
    assert.equal(getterInvoked, false, 'control getters/setters must never be invoked')

    // 3. actionToolResult remains unchanged (no control passthrough on derived exposeAsTool actions).
    const actionRes = actionToolResult(
      { ok: true, control: { handoff: 'ignored-business-field', terminate: true } },
      {},
      redact,
      { structuredOutputSchema: { type: 'object' }, toolName: 'biz_action' },
    )
    assert.equal('control' in actionRes, false)

    // 4. HookBridge.afterTool & prepareToolResultWith seamlessly pass pluginToolResult's control through.
    let installedExt: Extension | undefined
    const artifacts = {
      spill: async (_convId: number, _id: string, text: string) => ({ text }),
    }
    const bridge = new HookBridge({
      registry: { install(ext: Extension) { installedExt = ext } },
      pluginHost: () =>
        ({
          listTools: () => [
            {
              name: 'plan_propose',
              description: 'plan',
              inputSchema: { type: 'object' },
              sourcePluginId: 'builtin:plan',
              sourceKind: 'tool' as const,
            },
          ],
          listActions: () => [],
          runHook: async () => ({ action: 'continue' }),
          runHookAround: async (_name: string, payload: unknown, next: (p: unknown) => Promise<unknown>) => next(payload),
        }) as unknown as PluginHost,
      prepareToolResult: (convId, res, opts) => prepareToolResultWith(artifacts, redact, convId, res, opts),
      safeSummary: () => undefined,
      currentRunInputs: () => [],
      redact,
      artifacts,
    })
    bridge.install()

    const toolHook = (installedExt!.hooks![0] as unknown as {
      handlers: {
        afterTool: (
          call: { id: string; name: string; arguments: Record<string, unknown> },
          result: Record<string, unknown>,
          api: { conversationId: number },
        ) => Promise<Record<string, unknown>>
      }
    }).handlers

    const bridged = await toolHook.afterTool(
      { id: 'c-bridge', name: 'plan_propose', arguments: {} },
      fullRes as unknown as Record<string, unknown>,
      { conversationId: 1 },
    )
    assert.equal(bridged['isError'], undefined)
    assert.deepEqual(bridged['output'], [{ type: 'text', text: 'switching model [REDACTED]' }])
    assert.deepEqual(bridged['control'], { handoff: 'resume with [REDACTED]', terminate: true })
  })

  it('setAbortFallback: merges redacted schema-validated output & details on ToolTask abort, cleans up on normal completion or non-abort error, and ignores broken fallback without dropping abort error', { timeout: 60_000 }, async () => {
    const installed: Extension[] = []
    const sharedRegistry = {
      install(ext: Extension) {
        installed.push(ext)
      },
    }
    const redact = (t: string) => t.replaceAll('SECRET', '[REDACTED]')
    const metaSchema: JsonSchema = {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        status: { type: 'string' },
        tag: { type: 'string' },
      },
      required: ['ok', 'status', 'tag'],
      additionalProperties: false,
    }
    const fakeConv = {
      id: 1,
      title: 'test',
      profileId: 'assistant',
      ownedBy: 'human' as const,
      tags: [],
      cwd: '/tmp/test',
      model: 'faux/faux-1',
      thinkingLevel: '',
      status: 'idle' as const,
      stateChangeSeq: 1,
      completionSeq: 0,
      unread: false,
      pinned: false,
      pendingAskCount: 0,
      createdAt: 0,
      updatedAt: 0,
    }
    const cap = new CapabilityRegistry()
    const tracker = new PluginTaskTracker()
    const execOpts = {
      tracker,
      isPluginRegistered: () => true,
      assertActive: () => {},
      getConversation: () => fakeConv,
    }
    let behavior: 'abort_after_fallback' | 'normal' | 'throw_error' | 'invalid_fallback_abort' = 'abort_after_fallback'
    cap.registerTool('demo', {
      name: 'abort_meta_tool',
      description: 'abort fallback tool',
      inputSchema: { type: 'object', properties: {} },
      presentationMetaSchema: metaSchema,
      async execute(_input, ctx) {
        if (behavior === 'abort_after_fallback') {
          ctx.setAbortFallback?.({
            output: 'fallback SECRET coord',
            presentationMeta: { ok: false, status: 'aborted', tag: 'tag:SECRET' },
          })
          abortController.abort()
          return { output: 'should be overridden by abort' }
        }
        if (behavior === 'normal') {
          ctx.setAbortFallback?.({
            output: 'should not leak',
            presentationMeta: { ok: false, status: 'aborted', tag: 'leaked' },
          })
          return { output: 'normal done', presentationMeta: { ok: true, status: 'completed', tag: 'ok' } }
        }
        if (behavior === 'throw_error') {
          ctx.setAbortFallback?.({
            output: 'should not leak on error',
            presentationMeta: { ok: false, status: 'aborted', tag: 'leaked' },
          })
          throw new Error('non-abort failure')
        }
        ctx.setAbortFallback?.({
          output: 'fallback before invalid meta',
          presentationMeta: { wrongKey: 123 },
        })
        abortController.abort()
        return { output: 'aborted' }
      },
    })

    const fakeHost: PluginHostToolTarget = {
      invokeAction: (p, a, input, ctx) => cap.invokeAction(p, a, input, ctx ?? {}, execOpts),
      executeTool: (name, input, ctx) => cap.executeTool(name, input, ctx, execOpts),
      listTools: () => cap.listTools(['demo']),
      listActions: () => [],
    }
    const artifacts = {
      spill: async (_convId: number, _id: string, text: string) => ({ text }),
      get: async () => ({} as never),
      readContent: async () => '',
      readBuffer: async () => new Uint8Array(),
    }
    const fakeToolDeps: HelmxToolDeps = {
      envFabric: createEnvFabric({}).execution,
      dataDir: '/tmp/test',
      defaultCwd: '/tmp/test',
      hubUrl: 'http://127.0.0.1:3202',
      redact,
      artifacts,
    }

    const registryModule = new RuntimeToolRegistry({
      registry: sharedRegistry,
      toolDeps: fakeToolDeps,
      getPluginHost: () => fakeHost,
      isArtifactAuthorized: () => true,
      redact,
      getConversation: () => fakeConv,
    })
    const bridge = new HookBridge({
      registry: sharedRegistry,
      pluginHost: () =>
        ({
          ...fakeHost,
          runHook: async () => ({ action: 'continue' }),
          runHookAround: async (_name: string, payload: unknown, next: (p: unknown) => Promise<unknown>) => next(payload),
        }) as unknown as PluginHost,
      prepareToolResult: (convId, res, opts) => prepareToolResultWith(artifacts, redact, convId, res, opts),
      safeSummary: () => undefined,
      currentRunInputs: () => [],
      redact,
      artifacts,
    })

    bridge.install()
    registryModule.refreshPluginTools()

    const pluginExt = installed.find((e) => e.name === 'helmx-plugins')!
    const tool = pluginExt.tools!.find((t) => t.name === 'abort_meta_tool')!
    const bridgeExt = installed.find((e) => e.name === 'helmx-hook-bridge')!
    const toolHook = (bridgeExt.hooks![0] as unknown as {
      handlers: {
        afterTool: (
          call: { id: string; name: string; arguments: Record<string, unknown> },
          result: Record<string, unknown>,
          api: { conversationId: number },
        ) => Promise<Record<string, unknown>>
      }
    }).handlers

    // 1. Aborted call retains staged fallback until HookBridge.afterTool consumes it once.
    let abortController = new AbortController()
    await assert.rejects(
      () => tool.execute({}, { conversationId: 1, callId: 'c-abort-1' } as never, { abortSignal: abortController.signal } as never),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    )
    const rawAbortResult = {
      output: [],
      isError: true,
      diagnostics: [{ severity: 'error', code: 'aborted', message: 'Tool abort_meta_tool was aborted' }],
    }
    const merged = await toolHook.afterTool({ id: 'c-abort-1', name: 'abort_meta_tool', arguments: {} }, rawAbortResult, {
      conversationId: 1,
    })
    assert.equal(merged['isError'], true)
    assert.deepEqual(merged['diagnostics'], rawAbortResult.diagnostics)
    assert.deepEqual(merged['output'], [{ type: 'text', text: 'fallback [REDACTED] coord' }])
    assert.deepEqual(merged['details'], { ok: false, status: 'aborted', tag: 'tag:[REDACTED]' })

    // Second lookup for the same callId does not re-consume the fallback.
    const second = await toolHook.afterTool({ id: 'c-abort-1', name: 'abort_meta_tool', arguments: {} }, rawAbortResult, {
      conversationId: 1,
    })
    assert.equal(second['details'], undefined)
    assert.deepEqual(second['output'], [])

    // 2. Normal completion cleans up fallback immediately.
    behavior = 'normal'
    abortController = new AbortController()
    const okRes = await tool.execute({}, { conversationId: 1, callId: 'c-normal-1' } as never, { abortSignal: abortController.signal } as never)
    assert.deepEqual(okRes.details, { ok: true, status: 'completed', tag: 'ok' })
    const afterNormalAbortProbe = await toolHook.afterTool(
      { id: 'c-normal-1', name: 'abort_meta_tool', arguments: {} },
      rawAbortResult,
      { conversationId: 1 },
    )
    assert.equal(afterNormalAbortProbe['details'], undefined)

    // 3. Non-abort throw cleans up fallback immediately.
    behavior = 'throw_error'
    abortController = new AbortController()
    await assert.rejects(
      () => tool.execute({}, { conversationId: 1, callId: 'c-err-1' } as never, { abortSignal: abortController.signal } as never),
      (err: unknown) => err instanceof Error && err.message === 'non-abort failure',
    )
    const afterErrAbortProbe = await toolHook.afterTool(
      { id: 'c-err-1', name: 'abort_meta_tool', arguments: {} },
      rawAbortResult,
      { conversationId: 1 },
    )
    assert.equal(afterErrAbortProbe['details'], undefined)

    // 4. Schema-invalid fallback is ignored gracefully without losing original abort result.
    behavior = 'invalid_fallback_abort'
    abortController = new AbortController()
    await assert.rejects(
      () => tool.execute({}, { conversationId: 1, callId: 'c-bad-fb' } as never, { abortSignal: abortController.signal } as never),
      (err: unknown) => err instanceof Error && err.name === 'AbortError',
    )
    const badFallbackMerged = await toolHook.afterTool(
      { id: 'c-bad-fb', name: 'abort_meta_tool', arguments: {} },
      rawAbortResult,
      { conversationId: 1 },
    )
    assert.equal(badFallbackMerged['isError'], true)
    assert.deepEqual(badFallbackMerged['diagnostics'], rawAbortResult.diagnostics)
    assert.equal(badFallbackMerged['details'], undefined)
    assert.deepEqual(badFallbackMerged['output'], [])
  })

  it('run_action invokes all CONVERSATION_ACTION_GUARD_CAPABILITY_ID providers with true idempotent and skips discover/describe', { timeout: 60_000 }, async () => {
    const installed: Extension[] = []
    const cap = new CapabilityRegistry()
    const tracker = new PluginTaskTracker()
    const getConv = (id: number) => ({
      id,
      title: 'test',
      profileId: 'assistant',
      tags: [],
      cwd: '/mem/test',
      model: 'faux/faux-1',
      thinkingLevel: '',
      status: 'idle' as const,
      stateChangeSeq: 1,
      completionSeq: 0,
      unread: false,
      pinned: false,
      pendingAskCount: 0,
      createdAt: 0,
      updatedAt: 0,
    })
    const execOpts = {
      assertActive: () => {},
      getConversation: getConv,
      tracker,
      isPluginRegistered: () => true,
    }
    cap.registerAction('demo', {
      id: 'read',
      description: 'idempotent read',
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
      outputSchema: { type: 'object' },
      idempotent: true,
      handler: async (input) => ({ read: input }),
    })
    cap.registerAction('demo', {
      id: 'write',
      description: 'mutating write',
      inputSchema: { type: 'object', properties: { v: { type: 'string' } } },
      outputSchema: { type: 'object' },
      handler: async (input) => ({ wrote: input }),
    })

    const recorded: Array<{
      conversationId: number
      pluginId: string
      actionId: string
      idempotent: boolean
      surface: string
    }> = []
    let invokeCount = 0

    const guardProviders = [
      {
        pluginId: 'guard-audit',
        impl: {
          assertActionAllowed(input) {
            recorded.push({ ...input })
          },
        } satisfies ConversationActionGuardCapability,
      },
      {
        pluginId: 'guard-policy',
        impl: {
          assertActionAllowed(input) {
            if (!input.idempotent) {
              throw new HelmxError('plan_blocked', 'non-idempotent action blocked', 403)
            }
          },
        } satisfies ConversationActionGuardCapability,
      },
    ]

    let usePrepareAction = true
    const fakeHost: PluginHostToolTarget = {
      prepareAction: (p, a, input, ctx, caller) => {
        if (!usePrepareAction) throw new Error('unexpected prepareAction call')
        return cap.prepareAction(p, a, input, ctx ?? {}, { ...execOpts, ...(caller !== undefined ? { caller } : {}) })
      },
      invokeAction: async (p, a, input, ctx, caller) => {
        invokeCount += 1
        return cap.invokeAction(p, a, input, ctx ?? {}, { ...execOpts, ...(caller !== undefined ? { caller } : {}) })
      },
      executeTool: (name, input, ctx) => cap.executeTool(name, input, ctx, execOpts),
      listTools: () => [],
      listActions: () => cap.listActions(['demo']),
      consumeCapability: <T,>(capabilityId: string) =>
        (capabilityId === CONVERSATION_ACTION_GUARD_CAPABILITY_ID ? guardProviders : []) as unknown as ReadonlyArray<{
          pluginId: string
          impl: T
        }>,
    }

    const artifacts = {
      spill: async (_convId: number, _id: string, text: string) => ({ text }),
      get: async () => ({} as never),
      readContent: async () => '',
      readBuffer: async () => new Uint8Array(),
    }
    const registryModule = new RuntimeToolRegistry({
      registry: { install(ext) { installed.push(ext) } },
      toolDeps: {
        envFabric: createEnvFabric({}).execution,
        dataDir: '/mem/test',
        defaultCwd: '/mem/test',
        hubUrl: 'http://127.0.0.1:3202',
        redact: (t) => t,
        artifacts,
      },
      getPluginHost: () => fakeHost,
      isArtifactAuthorized: () => true,
      redact: (t) => t,
      getConversation: (id) => ({
        id,
        title: 'test',
        profileId: 'assistant',
        tags: [],
        cwd: '/mem/test',
        model: 'faux/faux-1',
        thinkingLevel: '',
        status: 'idle',
        stateChangeSeq: 1,
        completionSeq: 0,
        unread: false,
        pinned: false,
        pendingAskCount: 0,
        createdAt: 0,
        updatedAt: 0,
      }),
    })
    registryModule.installKernelTools()
    const runActionTool = installed[0]!.tools!.find((t) => t.name === 'run_action') as unknown as {
      execute: (args: Record<string, unknown>, api: { conversationId: number }, ctx: { abortSignal?: AbortSignal }) => Promise<{
        output: Array<{ type: 'text'; text: string }>
        isError?: boolean
      }>
    }

    // discover & describe never hit conversation action guard.
    const disc = await runActionTool.execute({ discover: true }, { conversationId: 9 }, {})
    assert.equal(disc.isError, undefined)
    const desc = await runActionTool.execute({ actionId: 'demo.write', describe: true }, { conversationId: 9 }, {})
    assert.equal(desc.isError, undefined)
    assert.equal(recorded.length, 0)

    // Idempotent read passes guard (from prepareAction) and invokes handler.
    const readRes = await runActionTool.execute({ actionId: 'demo.read', input: { q: 'hi' } }, { conversationId: 9 }, {})
    assert.equal(readRes.isError, undefined)
    assert.equal(invokeCount, 1)
    assert.deepEqual(recorded, [
      { conversationId: 9, pluginId: 'demo', actionId: 'read', idempotent: true, surface: 'run_action' },
    ])

    // Non-idempotent write is blocked before invokeAction runs.
    const writeRes = await runActionTool.execute({ actionId: 'demo.write', input: { v: 'mut' } }, { conversationId: 9 }, {})
    assert.equal(writeRes.isError, true)
    assert.ok(writeRes.output[0]!.text.includes('non-idempotent action blocked'))
    assert.equal(invokeCount, 1)
    assert.deepEqual(recorded.at(-1), {
      conversationId: 9,
      pluginId: 'demo',
      actionId: 'write',
      idempotent: false,
      surface: 'run_action',
    })

    // Fallback when a host mock omits prepareAction: derives idempotent from listActions().
    usePrepareAction = false
    delete fakeHost.prepareAction
    const fallbackRead = await runActionTool.execute({ actionId: 'demo.read', input: { q: 'fb' } }, { conversationId: 10 }, {})
    assert.equal(fallbackRead.isError, undefined)
    assert.equal(invokeCount, 2)
    assert.deepEqual(recorded.at(-1), {
      conversationId: 10,
      pluginId: 'demo',
      actionId: 'read',
      idempotent: true,
      surface: 'run_action',
    })
  })
})
