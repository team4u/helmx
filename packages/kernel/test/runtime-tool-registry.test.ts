import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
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
import { createEnvFabric } from '@helmx/envfabric'
import {
  RuntimeToolRegistry,
  wrapToolExecute,
  type PluginHostToolTarget,
} from '../src/runtime/tool-registry.js'
import { HookBridge, prepareToolResultWith } from '../src/runtime/hook-bridge.js'
import {
  actionToolResult,
  guardToolExecutionResult,
  pluginToolResult,
} from '../src/runtime/tools/tool-result-contract.js'
import type { HelmxToolDeps } from '../src/runtime/tool-deps.js'
import type { CapabilityDescriptor, PluginHost } from '../src/plugins/index.js'
import { CapabilityRegistry } from '../src/plugins/capability-registry.js'
import { PluginTaskTracker } from '../src/plugins/tracking.js'
import { makeConversationSummary } from './helpers.js'

type TextToolOutput = { output: Array<{ type: 'text'; text: string }>; isError?: boolean }
type SimpleTool = {
  parameters: { properties: Record<string, unknown> }
  execute: (
    args: Record<string, unknown>,
    api: { conversationId: number; callId?: string },
    ctx: { abortSignal?: AbortSignal },
  ) => Promise<TextToolOutput>
}
type AfterToolHandler = (
  call: { id: string; name: string; arguments: Record<string, unknown> },
  result: Record<string, unknown>,
  api: { conversationId: number },
) => Promise<Record<string, unknown>>

const sharedExecution = createEnvFabric({}).execution
const identity = (t: string) => t
const redactSecret = (t: string) => t.replaceAll('SECRET', '[REDACTED]')
const OBJ_SCHEMA: JsonSchema = { type: 'object' }
const CONV1 = { conversationId: 1 }

function makeConv(id = 1, tags: string[] = []) {
  return makeConversationSummary({
    id,
    title: 'test',
    profileId: 'assistant',
    ownedBy: 'human',
    tags,
    cwd: '/mem/test',
    model: 'faux/faux-1',
    thinkingLevel: '',
    status: 'idle',
    stateChangeSeq: 1,
    completionSeq: 0,
    createdAt: 0,
    updatedAt: 0,
  })
}

function makeManifest(
  pluginId: string,
  id: string,
  description: string,
  extra: Partial<ActionManifest> = {},
): ActionManifest {
  return { pluginId, id, description, inputSchema: OBJ_SCHEMA, outputSchema: OBJ_SCHEMA, ...extra }
}

function makeFakeArtifacts(
  spill?: (_convId: number, _id: string, text: string) => Promise<{ text: string }>,
) {
  return {
    spill: spill ?? (async () => ({ text: 'spill' })),
    get: async () => ({} as never),
    readContent: async () => '',
    readBuffer: async () => new Uint8Array(),
  }
}

function makeFakeToolDeps(overrides: Partial<HelmxToolDeps> = {}): HelmxToolDeps {
  return {
    envFabric: sharedExecution,
    dataDir: '/mem/test',
    defaultCwd: '/mem/test',
    hubUrl: 'http://127.0.0.1:3202',
    redact: identity,
    artifacts: makeFakeArtifacts(),
    ...overrides,
  }
}

function makeFakeHost(overrides: Partial<PluginHostToolTarget> = {}): PluginHostToolTarget {
  return {
    invokeAction: async () => {
      throw new Error('not implemented')
    },
    executeTool: async () => {
      throw new Error('not implemented')
    },
    listTools: () => [],
    listActions: () => [],
    ...overrides,
  }
}

function setupRegistry(opts: {
  host?: PluginHostToolTarget | undefined
  redact?: (t: string) => string
  tags?: () => string[]
  toolDeps?: Partial<HelmxToolDeps>
  installKernel?: boolean
  installPlugins?: boolean
} = {}) {
  const installed: Extension[] = []
  const redact = opts.redact ?? identity
  const sharedRegistry = { install(ext: Extension) { installed.push(ext) } }
  const registry = new RuntimeToolRegistry({
    registry: sharedRegistry,
    toolDeps: makeFakeToolDeps({ redact, ...opts.toolDeps }),
    getPluginHost: () => opts.host,
    isArtifactAuthorized: () => true,
    redact,
    getConversation: (id) => makeConv(id, opts.tags?.() ?? []),
  })
  if (opts.installKernel) registry.installKernelTools()
  if (opts.installPlugins) registry.refreshPluginTools()
  const getTool = (extName: string, toolName: string): SimpleTool => {
    const ext = installed.find((e) => e.name === extName)
    return ext!.tools!.find((t) => t.name === toolName) as unknown as SimpleTool
  }
  return {
    installed,
    sharedRegistry,
    registry,
    getTool,
    getRunAction: () => getTool('helmx-core', 'run_action'),
  }
}

function setupHookBridge(opts: {
  listTools: () => CapabilityDescriptor[]
  redact: (t: string) => string
  installed?: Extension[]
  registry?: { install(ext: Extension): void }
  hostExtra?: Partial<PluginHostToolTarget>
}): AfterToolHandler {
  const installed = opts.installed ?? []
  const artifacts = { spill: async (_c: number, _id: string, text: string) => ({ text }) }
  const bridge = new HookBridge({
    registry: opts.registry ?? { install(ext: Extension) { installed.push(ext) } },
    pluginHost: () =>
      ({
        ...opts.hostExtra,
        listTools: opts.listTools,
        listActions: () => [],
        runHook: async () => ({ action: 'continue' }),
        runHookAround: async (_n: string, p: unknown, next: (v: unknown) => Promise<unknown>) => next(p),
      }) as unknown as PluginHost,
    prepareToolResult: (convId, res, prepareOpts) =>
      prepareToolResultWith(artifacts, opts.redact, convId, res, prepareOpts),
    safeSummary: () => undefined,
    currentRunInputs: () => [],
    redact: opts.redact,
    artifacts,
  })
  bridge.install()
  const ext = installed.find((e) => e.name === 'helmx-hook-bridge')!
  return (ext.hooks![0] as unknown as { handlers: { afterTool: AfterToolHandler } }).handlers.afterTool
}

function assertThrowsInvalidResult(fn: () => unknown, match?: string | RegExp, label?: string): void {
  assert.throws(
    fn,
    (err: unknown) => {
      assert.ok(err instanceof HelmxError, `${label ?? 'case'}: expected HelmxError, got ${String(err)}`)
      assert.equal(err.code, 'invalid_tool_result', `${label ?? 'case'}: got ${err.code}`)
      assert.equal(err.status, 500, `${label ?? 'case'}: expected status 500`)
      assert.equal(err.message.includes('SECRET'), false, `${label ?? 'case'}: leaked secret: ${err.message}`)
      if (typeof match === 'string') assert.ok(err.message.includes(match), `${label ?? 'case'}: ${err.message}`)
      if (match instanceof RegExp) assert.match(err.message, match)
      return true
    },
    label ? `${label}: must throw invalid_tool_result` : undefined,
  )
}

function withGetter<T extends object>(
  obj: T,
  key: string,
  onHit: () => void,
  value: unknown = 'forged',
  enumerable = true,
): T {
  Object.defineProperty(obj, key, {
    get() {
      onHit()
      return value
    },
    enumerable,
  })
  return obj
}

function withSetter<T extends object>(obj: T, key: string, onHit: () => void, enumerable = true): T {
  Object.defineProperty(obj, key, {
    set() {
      onHit()
    },
    enumerable,
  })
  return obj
}

function withHidden<T extends object>(obj: T, key: string, value: unknown): T {
  Object.defineProperty(obj, key, { value, enumerable: false })
  return obj
}

describe('RuntimeToolRegistry and wrapToolExecute unit tests', () => {
  it('wrapToolExecute: passes through to underlying tool execute when not aborted', async () => {
    let calledWith: unknown = undefined
    const wrapped = wrapToolExecute(async (args) => {
      calledWith = args
      return { output: [{ type: 'text', text: 'normal-output' }] }
    })
    const res = (await wrapped({ param: 123 } as never, { callId: 'call-none' } as never, {})) as TextToolOutput
    assert.deepEqual(calledWith, { param: 123 })
    assert.deepEqual(res.output, [{ type: 'text', text: 'normal-output' }])
  })

  it('installKernelTools: registers helmx-core extension (9 core tools) all wrapped with wrapToolExecute', async () => {
    let invokedAction: { pluginId: string; actionId: string; input: unknown } | undefined
    const demoManifest = makeManifest('demo', 'test', 'test action', {
      inputSchema: {
        type: 'object',
        properties: { nested: { type: 'object', properties: { deep: { type: 'string' } } } },
        required: ['nested'],
      },
      scope: { tags: ['alpha'] },
    })
    let listedActions: ActionManifest[] = [demoManifest]
    let conversationTags: string[] = ['alpha']
    const { installed, getTool, getRunAction } = setupRegistry({
      redact: (t) => t.replace(/secret/g, '[REDACTED]'),
      tags: () => conversationTags,
      toolDeps: {
        loadSkillForConversation: async (_convId, input) => {
          if (input.skillId === 'forbidden') throw new HelmxError('skill_not_available', 'blocked secret detail', 403)
          return { text: `skill ${input.skillId}:${input.path ?? 'SKILL.md'} with secret` }
        },
      },
      host: makeFakeHost({
        invokeAction: async (pluginId, actionId, input) => {
          invokedAction = { pluginId, actionId, input }
          return { message: 'done with secret' }
        },
        listActions: () => listedActions,
      }),
      installKernel: true,
    })

    assert.equal(installed.length, 1)
    const coreExt = installed[0]!
    assert.equal(coreExt.name, 'helmx-core')
    const expectedCoreTools = [
      'ask_user', 'bash', 'edit', 'load_skill', 'read',
      'read_artifact', 'register_artifact', 'run_action', 'write',
    ]
    assert.deepEqual(coreExt.tools!.map((t) => t.name).sort(), expectedCoreTools.sort())

    const loadSkillTool = getTool('helmx-core', 'load_skill')
    const skillOk = await loadSkillTool.execute({ skillId: 'demo', path: 'references/a.md' }, CONV1, {})
    assert.equal(skillOk.isError, undefined)
    assert.equal(skillOk.output[0]!.text, 'skill demo:references/a.md with [REDACTED]')
    const skillErr = await loadSkillTool.execute({ skillId: 'forbidden' }, CONV1, {})
    assert.equal(skillErr.isError, true)
    assert.equal(skillErr.output[0]!.text, 'skill_not_available: blocked [REDACTED] detail')

    const runAction = getRunAction()
    const badIdRes = await runAction.execute({ actionId: 'no-dot' }, CONV1, {})
    assert.equal(badIdRes.isError, true)
    assert.ok(badIdRes.output[0]!.text.includes('invalid action ID'))

    const okRes = await runAction.execute({ actionId: 'demo.test', input: { foo: 'bar' } }, CONV1, {})
    assert.equal(okRes.isError, undefined)
    assert.deepEqual(invokedAction, { pluginId: 'demo', actionId: 'test', input: { foo: 'bar' } })
    assert.ok(okRes.output[0]!.text.includes('[REDACTED]') && !okRes.output[0]!.text.includes('secret'))

    // describe mode: returns full manifest (including nested schema) without calling handler
    invokedAction = undefined
    const descRes = await runAction.execute({ actionId: 'demo.test', describe: true }, CONV1, {})
    assert.equal(descRes.isError, undefined)
    assert.equal(invokedAction, undefined, 'describe mode must not invoke invokeAction')
    const parsed = JSON.parse(descRes.output[0]!.text) as ActionManifest
    assert.equal(parsed.pluginId, 'demo')
    assert.equal(parsed.id, 'test')
    assert.deepEqual(parsed.inputSchema, demoManifest.inputSchema, 'nested schema must remain intact and readable')
    assert.deepEqual(parsed.outputSchema, demoManifest.outputSchema)

    // describe: undeclared, out-of-scope (no schema leak), and deactivated plugin all reject explicitly
    const unknownRes = await runAction.execute({ actionId: 'demo.missing', describe: true }, CONV1, {})
    assert.equal(unknownRes.isError, true)
    assert.ok(unknownRes.output[0]!.text.includes('does not declare action'))

    conversationTags = ['beta']
    const scopedOut = await runAction.execute({ actionId: 'demo.test', describe: true }, CONV1, {})
    assert.equal(scopedOut.isError, true)
    assert.ok(scopedOut.output[0]!.text.includes('scope'))
    assert.ok(!scopedOut.output[0]!.text.includes('deep'), 'out-of-scope error must not leak schema contents')
    conversationTags = ['alpha']

    listedActions = []
    const disabledRes = await runAction.execute({ actionId: 'demo.test', describe: true }, CONV1, {})
    assert.equal(disabledRes.isError, true)
    assert.ok(disabledRes.output[0]!.text.includes('does not declare action'))
  })

  it('run_action discover: true discovers public in-scope actions and validates mutually exclusive flags', async () => {
    let invokeCount = 0
    const emptyStrict: JsonSchema = { type: 'object', properties: {}, additionalProperties: false }
    const arrOut: JsonSchema = { type: 'array', items: { type: 'object' } }
    const allActions: ActionManifest[] = [
      makeManifest('builtin:zeta', 'inspect', 'Inspect zeta with SECRET_TOKEN', {
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string' }, verbose: { type: 'boolean' } },
          required: ['id'],
        },
        exposeToPrompt: false,
        idempotent: true,
        cli: { command: ['zeta', 'inspect-item'] },
      }),
      makeManifest('builtin:alpha', 'tool_action', 'Direct tool action', {
        inputSchema: emptyStrict,
        exposeAsTool: true,
        toolName: 'alpha_tool',
        exposeToPrompt: false,
        cli: { hidden: true },
      }),
      makeManifest('builtin:alpha', 'normal', 'Normal public action', {
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
      }),
      makeManifest('builtin:alpha', 'ui_only', 'UI only action', { visibility: 'ui' }),
      makeManifest('builtin:alpha', 'internal_only', 'Internal only action', { visibility: 'internal' }),
      makeManifest('builtin:triggers', 'webhook_create', 'Blocked in all conversations', {
        scope: { conversationIds: [] },
      }),
      makeManifest('builtin:triggers', 'webhook_update', 'Update webhook metadata', {
        exposeToPrompt: false,
        cli: { command: ['webhook', 'update'] },
        inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      }),
      makeManifest('builtin:scoped', 'alpha_only', 'Requires alpha tag', { scope: { tags: ['alpha'] } }),
      makeManifest('core:conversations', 'search', 'Search conversations', {
        exposeToPrompt: false,
        idempotent: true,
        cli: { command: ['search'] },
        inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] },
        outputSchema: arrOut,
      }),
      makeManifest('core:profiles', 'list', 'List profiles', {
        exposeToPrompt: false,
        idempotent: true,
        cli: { command: ['profiles', 'list'] },
        inputSchema: emptyStrict,
        outputSchema: arrOut,
      }),
      makeManifest('core:profiles', 'no_cli_hidden', 'Hidden CLI core action', {
        exposeToPrompt: false,
        cli: { hidden: true },
        inputSchema: emptyStrict,
      }),
    ]

    let activeActions = [...allActions]
    let convTags: string[] = ['beta']
    const { getRunAction } = setupRegistry({
      redact: (t) => t.replace(/SECRET_TOKEN/g, '[REDACTED]'),
      tags: () => convTags,
      host: makeFakeHost({
        invokeAction: async () => {
          invokeCount += 1
          return { ok: true }
        },
        listActions: () => activeActions,
      }),
      installKernel: true,
    })
    const runAction = getRunAction()

    assert.equal(Object.hasOwn(runAction.parameters.properties, 'discover'), true)
    assert.equal(Object.hasOwn(runAction.parameters.properties, 'list'), false, 'legacy list parameter removed')

    const discover = async (extra: Record<string, unknown> = {}) => {
      const res = await runAction.execute({ discover: true, ...extra }, CONV1, {})
      assert.equal(res.isError, undefined)
      return JSON.parse(res.output[0]!.text) as Array<Record<string, unknown>>
    }

    // 1. Deterministically sorted compact public in-scope actions with redacted descriptions.
    const items = await discover()
    assert.equal(invokeCount, 0, 'discover mode must never invoke action handlers')
    assert.deepEqual(items, [
      {
        actionId: 'builtin:alpha.normal',
        description: 'Normal public action',
        parameterSummary: 'q: string(optional)',
      },
      {
        actionId: 'builtin:alpha.tool_action',
        description: 'Direct tool action',
        parameterSummary: '(no parameters)',
        toolName: 'alpha_tool',
      },
      {
        actionId: 'builtin:triggers.webhook_update',
        description: 'Update webhook metadata',
        parameterSummary: 'id: string(required)',
      },
      {
        actionId: 'builtin:zeta.inspect',
        description: 'Inspect zeta with [REDACTED]',
        parameterSummary: 'id: string(required), verbose: boolean(optional)',
        idempotent: true,
      },
      {
        actionId: 'core:conversations.search',
        description: 'Search conversations',
        parameterSummary: 'q: string(required)',
        idempotent: true,
      },
      {
        actionId: 'core:profiles.list',
        description: 'List profiles',
        parameterSummary: '(no parameters)',
        idempotent: true,
      },
      {
        actionId: 'core:profiles.no_cli_hidden',
        description: 'Hidden CLI core action',
        parameterSummary: '(no parameters)',
      },
    ])
    for (const omitted of ['pluginId', 'id', 'exposeAsTool', 'toolName']) {
      assert.equal(Object.hasOwn(items[0]!, omitted), false)
    }
    assert.equal(Object.hasOwn(items[1]!, 'idempotent'), false)
    assert.equal(Object.hasOwn(items[6]!, 'cli'), false, 'compact list items must omit cli field')

    // 2. Scope updates are respected (alpha tag unlocks alpha_only; conversationIds: [] stays blocked).
    convTags = ['alpha']
    const withAlpha = await discover()
    assert.ok(withAlpha.some((item) => item['actionId'] === 'builtin:scoped.alpha_only'))
    assert.ok(!withAlpha.some((item) => item['actionId'] === 'builtin:triggers.webhook_create'))

    // 3. Exact pluginId filter, namespace prefix filter, and case-insensitive `query` filter.
    const filterCases: Array<[Record<string, unknown>, string[]]> = [
      [{ pluginId: 'builtin:triggers' }, ['builtin:triggers.webhook_update']],
      [{ pluginId: 'core:' }, ['core:conversations.search', 'core:profiles.list', 'core:profiles.no_cli_hidden']],
      [
        { pluginId: 'builtin:' },
        [
          'builtin:alpha.normal',
          'builtin:alpha.tool_action',
          'builtin:scoped.alpha_only',
          'builtin:triggers.webhook_update',
          'builtin:zeta.inspect',
        ],
      ],
      [{ pluginId: 'builtin:disabled' }, []],
      [{ query: 'WEBHOOK' }, ['builtin:triggers.webhook_update']],
      [{ pluginId: 'core:', query: 'profile' }, ['core:profiles.list', 'core:profiles.no_cli_hidden']],
      [{ query: 'alpha_tool' }, ['builtin:alpha.tool_action']],
    ]
    for (const [filter, expectedIds] of filterCases) {
      assert.deepEqual((await discover(filter)).map((i) => i['actionId']), expectedIds)
    }

    // 4. Disabled plugin (absent from listActions) disappears immediately.
    activeActions = activeActions.filter((m) => m.pluginId !== 'builtin:zeta')
    assert.ok(!(await discover()).some((item) => String(item['actionId']).startsWith('builtin:zeta.')))

    // 5. Mutual exclusion and malformed argument rejections (all isError: true).
    const invalidCalls: Array<[Record<string, unknown>, string]> = [
      [{ discover: true, describe: true }, 'discover: true cannot be combined with describe: true'],
      [{ discover: true, actionId: 'builtin:alpha.normal' }, 'discover: true cannot be combined with actionId'],
      [{ discover: true, input: {} }, 'discover: true cannot be combined with input'],
      [{ discover: true, pluginId: '' }, 'pluginId'],
      [{ discover: true, pluginId: '   ' }, 'pluginId'],
      [{ discover: true, query: '' }, 'query'],
      [{ discover: true, query: '   ' }, 'query'],
      [{ pluginId: 'builtin:alpha' }, 'pluginId is only valid when discover: true'],
      [{ query: 'foo' }, 'query is only valid when discover: true'],
      [{ actionId: 'builtin:alpha.normal', pluginId: 'builtin:alpha' }, 'pluginId is only valid when discover: true'],
      [{ actionId: 'builtin:alpha.normal', query: 'foo' }, 'query is only valid when discover: true'],
      [{}, 'pass discover: true to discover actions'],
      [{ discover: false }, 'missing actionId'],
      [{ list: true }, 'missing actionId'],
      [{ actionId: '' }, 'missing actionId'],
      [{ actionId: 'no-dot' }, 'invalid action ID'],
      [{ actionId: '.trailing' }, 'invalid action ID'],
      [{ actionId: 'trailing.' }, 'invalid action ID'],
    ]
    for (const [args, expectSubstr] of invalidCalls) {
      const res = await runAction.execute(args, CONV1, {})
      assert.equal(res.isError, true, `expected isError: true for args ${JSON.stringify(args)}`)
      assert.ok(res.output[0]!.text.includes(expectSubstr), `got "${res.output[0]!.text}" for ${JSON.stringify(args)}`)
    }
    assert.equal(invokeCount, 0)
  })

  it('installPluginTools and refreshPluginTools: hot-install and refresh plugin CapabilityDescriptor', async () => {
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
    const { installed, registry, getTool } = setupRegistry({
      redact: (t) => t.replace(/token-123/g, '***'),
      host: makeFakeHost({
        listTools: () => currentTools,
        executeTool: async (name, args, context) => {
          executedToolCall = { name, args, context }
          return 'result contains token-123'
        },
      }),
      installPlugins: true,
    })

    assert.equal(installed.length, 1)
    assert.equal(installed[0]!.name, 'helmx-plugins')
    assert.equal(installed[0]!.tools?.length, 1)
    assert.equal(installed[0]!.tools?.[0]?.name, 'custom_search')

    const res = await getTool('helmx-plugins', 'custom_search').execute(
      { q: 'helmx' },
      { conversationId: 10, callId: 'call-custom-1' },
      { abortSignal: undefined },
    )
    assert.ok(executedToolCall !== undefined)
    const fwd = executedToolCall.context as Record<string, unknown>
    assert.equal(typeof fwd['setAbortFallback'], 'function')
    assert.deepEqual(
      {
        name: executedToolCall.name,
        args: executedToolCall.args,
        context: { conversationId: fwd['conversationId'], callId: fwd['callId'], signal: fwd['signal'] },
      },
      {
        name: 'custom_search',
        args: { q: 'helmx' },
        context: { conversationId: 10, callId: 'call-custom-1', signal: undefined },
      },
    )
    assert.ok(res.output[0]!.text.includes('***') && !res.output[0]!.text.includes('token-123'))

    currentTools = []
    registry.refreshPluginTools()
    assert.equal(installed.length, 2)
    assert.equal(installed[1]!.name, 'helmx-plugins')
    assert.equal(installed[1]!.tools?.length, 0)
  })

  it('wrapToolExecute: throws unified abort error if abortSignal fired during execution', async () => {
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

  it('installKernelTools: only read and read_artifact declare replay: "safe"', () => {
    const { installed } = setupRegistry({ installKernel: true })
    const byName = new Map(installed[0]!.tools!.map((t) => [t.name, t]))
    assert.equal(byName.get('read')?.replay, 'safe')
    assert.equal(byName.get('read_artifact')?.replay, 'safe')
    for (const unsafeName of ['bash', 'write', 'edit', 'register_artifact', 'run_action']) {
      assert.notEqual(byName.get(unsafeName)?.replay, 'safe', `${unsafeName} must not declare replay: safe`)
    }
  })

  it('installPluginTools and CapabilityRegistry: validate and forward PluginToolSpec.replay', () => {
    const cap = new CapabilityRegistry()
    const exec = () => ({ ok: true })
    cap.registerTool('demo', {
      name: 'safe_tool', description: 'safe', inputSchema: OBJ_SCHEMA, replay: 'safe', execute: exec,
    })
    cap.registerTool('demo', {
      name: 'unsafe_tool', description: 'unsafe', inputSchema: OBJ_SCHEMA, replay: 'unsafe', execute: exec,
    })
    cap.registerTool('demo', { name: 'default_tool', description: 'default', inputSchema: OBJ_SCHEMA, execute: exec })
    assert.throws(
      () =>
        cap.registerTool('demo', {
          name: 'bad_replay_tool',
          description: 'bad',
          inputSchema: OBJ_SCHEMA,
          replay: 'always' as never,
          execute: exec,
        }),
      (error: unknown) => error instanceof HelmxError && error.code === 'invalid_tool_spec' && error.status === 400,
    )

    const { installed } = setupRegistry({
      host: makeFakeHost({ listTools: () => cap.listTools(['demo']) }),
      installPlugins: true,
    })
    const byName = new Map(installed[0]!.tools!.map((t) => [t.name, t]))
    assert.equal(byName.get('safe_tool')?.replay, 'safe')
    assert.equal(byName.get('unsafe_tool')?.replay, 'unsafe')
    assert.equal(byName.get('default_tool')?.replay, undefined)
    assert.equal(Object.hasOwn(byName.get('default_tool')!, 'replay'), false)
  })

  it('pluginToolResult: separates output, structuredOutput, and presentationMeta with strict schema + budget', () => {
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
    const withMeta = { presentationMetaSchema: metaSchema, toolName: 'demo' }

    // 1. structuredOutput alone NEVER auto-mirrors to details.
    const noMeta = pluginToolResult(
      { output: 'text SECRET', structuredOutput: { ok: true, payload: 'big SECRET' } },
      redactSecret,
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
      redactSecret,
      { structuredOutputSchema: structuredSchema, presentationMetaSchema: metaSchema, toolName: 'demo', callId: 'c2' },
    )
    assert.deepEqual(both.structuredOutput, { ok: true, payload: 'full [REDACTED]' })
    assert.deepEqual(both.details, { badge: 'ok [REDACTED]', count: 3 })

    // 3-6. Invalid structuredOutput, undeclared/oversized/invalid presentationMeta, and legacy details.
    let getterCalled = false
    const badResults: Array<[unknown, Parameters<typeof pluginToolResult>[2], string | undefined]> = [
      [
        { output: 'ok', structuredOutput: { ok: 'not-bool', payload: 'x' }, presentationMeta: { badge: 'no' } },
        { structuredOutputSchema: structuredSchema, ...withMeta },
        'structuredOutputSchema',
      ],
      [
        { output: 'ok', presentationMeta: { badge: 'orphan' } },
        { toolName: 'demo', callId: 'c3' },
        'presentationMetaSchema',
      ],
      [{ output: 'ok', details: { badge: 'legacy' } }, withMeta, 'presentationMeta'],
      [{ details: { badge: 'details-only' } }, withMeta, 'presentationMeta'],
      [withHidden({}, 'details', { secret: 'x' }), withMeta, 'presentationMeta'],
      [withGetter({}, 'details', () => { getterCalled = true }, { secret: 'y' }), withMeta, 'presentationMeta'],
      [
        { output: 'ok', presentationMeta: { badge: 'x'.repeat(TOOL_PRESENTATION_META_MAX_BYTES) } },
        withMeta,
        'max byte size',
      ],
      [{ output: 'ok', presentationMeta: { badge: 'ok', extra: 1 } }, withMeta, 'presentationMetaSchema'],
      [{ output: 'ok', presentationMeta: [1, 2] }, withMeta, undefined],
      [
        { output: 'ok', presentationMeta: JSON.parse('{"badge":"ok","__proto__":1}') },
        { presentationMetaSchema: OBJ_SCHEMA, toolName: 'demo' },
        'prototype key',
      ],
    ]
    for (const [payload, opts, match] of badResults) {
      assertThrowsInvalidResult(() => pluginToolResult(payload, redactSecret, opts), match)
    }
    assert.equal(getterCalled, false, 'details getter must be rejected via descriptor check without evaluation')
  })

  it('exposeAsTool action via RuntimeToolRegistry: forwards schemas and guards projectPresentationMeta', async () => {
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

    const fakeConv = makeConv(1)
    const execOpts = {
      assertActive: () => {}, getConversation: () => fakeConv, tracker, isPluginRegistered: () => true,
    }
    const redact = (t: string) => t.replaceAll('SEC"RET\nLINE', '[REDACTED]')
    const { installed, registry } = setupRegistry({
      redact,
      host: makeFakeHost({
        invokeAction: (p, a, input, ctx) => cap.invokeAction(p, a, input, ctx ?? {}, execOpts),
        executeTool: (name, input, ctx) => cap.executeTool(name, input, ctx, execOpts),
        listTools: () => cap.listTools(['biz']),
        listActions: () => cap.listActions(['biz']),
      }),
      installKernel: true,
      installPlugins: true,
    })

    const derivedTool = installed.find((e) => e.name === 'helmx-plugins')!.tools![0]!
    assert.deepEqual((derivedTool as { structuredOutputSchema?: unknown }).structuredOutputSchema, outSchema)
    assert.deepEqual(registry.getToolSchemas(derivedTool.name), {
      structuredOutputSchema: outSchema,
      presentationMetaSchema: metaSchema,
    })
    assert.ok(registry.getToolSchemas('edit')?.presentationMetaSchema !== undefined)
    assert.ok(registry.getToolSchemas('read')?.presentationMetaSchema !== undefined)
    assert.equal(registry.getToolSchemas('register_artifact')?.presentationMetaSchema, ARTIFACT_REGISTER_META_SCHEMA)
    assert.equal(registry.getToolSchemas('read_artifact')?.presentationMetaSchema, ARTIFACT_READ_META_SCHEMA)

    const runDerived = (callId: string) =>
      derivedTool.execute({ tag: 'run' }, { conversationId: 1, callId } as never, {} as never)

    const res = await runDerived('c1')
    assert.equal(res.isError, undefined)
    const parsedText = JSON.parse((res.output as Array<{ text: string }>)[0]!.text) as Record<string, unknown>
    assert.equal(parsedText['output'], 42)
    assert.equal(parsedText['isError'], 'not-a-boolean')
    assert.equal(parsedText['secretLine'], '[REDACTED]', 'per-value JSON redaction handles quotes and newlines')
    assert.deepEqual(res.structuredOutput, parsedText)
    assert.deepEqual(res.details, { code: 42, label: 'run:[REDACTED]' })

    metaMode = 'undefined'
    const noMetaRes = await runDerived('c2')
    assert.equal(noMetaRes.details, undefined)
    assert.deepEqual(noMetaRes.structuredOutput, parsedText)

    metaMode = 'invalid_schema'
    await assert.rejects(
      () => runDerived('c3'),
      (err: unknown) =>
        err instanceof HelmxError &&
        err.code === 'invalid_tool_result' &&
        err.message.includes('presentationMetaSchema'),
    )
    metaMode = 'oversized'
    await assert.rejects(
      () => runDerived('c4'),
      (err: unknown) =>
        err instanceof HelmxError && err.code === 'invalid_tool_result' && err.message.includes('max byte size'),
    )

    const bare = actionToolResult({ output: 1, isError: 'x' }, {}, redact, {
      structuredOutputSchema: outSchema,
      toolName: 'biz_act',
    })
    assert.equal(bare.details, undefined)
    assert.deepEqual(bare.structuredOutput, { output: 1, isError: 'x' })
  })

  it('HookBridge.afterTool & prepareToolResultWith: enforce guard once without double-redaction', async () => {
    let redactCalls = 0
    const redact = (t: string) => {
      redactCalls += 1
      return redactSecret(t)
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
    const artifacts = { spill: async (_convId: number, _id: string, text: string) => ({ text }) }
    const afterTool = setupHookBridge({
      redact,
      listTools: () => [
        {
          name: 'guarded_tool',
          description: 'guarded',
          inputSchema: OBJ_SCHEMA,
          structuredOutputSchema: structuredSchema,
          presentationMetaSchema: metaSchema,
          sourcePluginId: 'demo',
          sourceKind: 'tool',
        },
        {
          name: 'plain_tool',
          description: 'plain',
          inputSchema: OBJ_SCHEMA,
          sourcePluginId: 'demo',
          sourceKind: 'tool',
        },
      ],
    })

    // 1. Valid result: single guard pass (no double guardToolExecutionResult).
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
    const okRes = await afterTool({ id: 'c1', name: 'guarded_tool', arguments: {} }, sampleRaw, CONV1)
    assert.equal(okRes['isError'], undefined)
    assert.deepEqual(okRes['output'], [{ type: 'text', text: 'out [REDACTED]' }])
    assert.deepEqual(okRes['structuredOutput'], { ok: true })
    assert.deepEqual(okRes['details'], { badge: 'new [REDACTED]' })
    assert.equal(redactCalls, singlePassCalls, `expected single guard pass (${singlePassCalls}), got ${redactCalls}`)

    // 2. Invalid raw tool results MUST all converge to isError: true with cleared details & structuredOutput.
    let deep13: unknown = { leaf: 1 }
    for (let i = 0; i < TOOL_PRESENTATION_META_MAX_DEPTH; i += 1) deep13 = { next: deep13 }
    const tooManyNodes = { items: Array.from({ length: TOOL_PRESENTATION_META_MAX_NODES }, (_, i) => i) }
    const arrWithExtra = Object.assign([1], { extra: 'dropped' })
    const okOut = [{ type: 'text', text: 'ok' }]
    const badCases: Array<[string, string, Record<string, unknown>, RegExp]> = [
      ['details without schema', 'plain_tool', { output: okOut, details: { badge: 'x' } }, /presentationMetaSchema/],
      ['details schema invalid', 'guarded_tool', { output: okOut, details: { badge: 123 } }, /presentationMetaSchema/],
      [
        'details > 64 KiB',
        'guarded_tool',
        { output: okOut, details: { badge: 'a'.repeat(TOOL_PRESENTATION_META_MAX_BYTES) } },
        /max byte size/,
      ],
      ['details depth > 12', 'guarded_tool', { output: okOut, details: deep13 }, /max nesting depth/],
      ['details nodes > 2000', 'guarded_tool', { output: okOut, details: tooManyNodes }, /max node count/],
      [
        'details prototype key',
        'guarded_tool',
        { output: okOut, details: JSON.parse('{"badge":"ok","__proto__":1}') },
        /prototype key/,
      ],
      ['details NaN', 'guarded_tool', { output: okOut, details: { badge: 'ok', bad: Number.NaN } }, /non-finite/],
      [
        'details non-enumerable prop',
        'guarded_tool',
        { output: okOut, details: withHidden({ badge: 'ok' }, 'hidden', 'SECRET') },
        /non-enumerable/,
      ],
      [
        'details symbol own key',
        'guarded_tool',
        { output: okOut, details: { badge: 'ok', [Symbol('k')]: 'v' } },
        /symbol key/,
      ],
      [
        'details array extra prop',
        'guarded_tool',
        { output: okOut, details: { badge: 'ok', items: arrWithExtra } },
        /extra own property/,
      ],
      [
        'structuredOutput schema violation',
        'guarded_tool',
        { output: okOut, structuredOutput: { ok: 'nope' }, details: { badge: 'ok' } },
        /structuredOutputSchema/,
      ],
      [
        'structuredOutput without schema',
        'plain_tool',
        { output: okOut, structuredOutput: { ok: true } },
        /structuredOutputSchema/,
      ],
    ]
    for (const [label, toolName, rawResult, pattern] of badCases) {
      const res = await afterTool({ id: `bad-${label}`, name: toolName, arguments: {} }, rawResult, CONV1)
      assert.equal(res['isError'], true, `${label}: must set isError: true`)
      assert.equal(res['details'], undefined, `${label}: must NOT persist details`)
      assert.equal(res['structuredOutput'], undefined, `${label}: must NOT persist structuredOutput`)
      assert.match(((res['output'] as Array<{ text: string }>)[0] ?? { text: '' }).text, pattern, label)
    }

    // 3. Direct prepareToolResultWith rejects non-finite / undefined / prototype key / accessor details.
    for (const details of [{ n: Number.NaN }, { u: undefined }, JSON.parse('{"__proto__":1}')]) {
      await assert.rejects(
        () => prepareToolResultWith(artifacts, redact, 1, { output: okOut as never, details: details as never }),
        (err: unknown) => err instanceof HelmxError && err.code === 'invalid_tool_result',
      )
    }

    // 4. Enumerable getters on details must NEVER execute and must fail closed.
    let detailsGetterCalled = false
    const makeDetailsGetter = () => withGetter({}, 'badge', () => { detailsGetterCalled = true })
    await assert.rejects(
      () =>
        prepareToolResultWith(artifacts, redact, 1, { output: okOut as never, details: makeDetailsGetter() as never }),
      (err: unknown) =>
        err instanceof HelmxError && err.code === 'invalid_tool_result' && err.message.includes('accessor'),
    )
    assert.equal(detailsGetterCalled, false)

    const rawDetailsRes = await afterTool(
      { id: 'bad-details-getter-raw', name: 'guarded_tool', arguments: {} },
      { output: [{ type: 'text', text: 'orig' }], details: makeDetailsGetter() },
      CONV1,
    )
    assert.equal(detailsGetterCalled, false)
    assert.equal(rawDetailsRes['isError'], true)
    assert.equal(rawDetailsRes['details'], undefined)
    assert.match(((rawDetailsRes['output'] as Array<{ text: string }>)[0] ?? { text: '' }).text, /accessor/)
  })

  it('prepareToolResultWith: exempts self-bounded read/read_artifact/bash from outer spill', async () => {
    let spillCalls = 0
    const artifacts = {
      spill: async (_convId: number, _id: string, text: string) => {
        spillCalls += 1
        return { text: `spilled:${text.slice(0, 8)}`, artifact: { id: 'spill-1' } }
      },
    }
    const largeText = `${'a'.repeat(40_000)} SECRET`
    for (const toolName of ['read', 'read_artifact', 'bash']) {
      const guarded = await prepareToolResultWith(
        artifacts,
        redactSecret,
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
      redactSecret,
      1,
      { output: [{ type: 'text', text: largeText }] },
      { toolName: 'other_tool' },
    )
    assert.equal(spillCalls, 1, 'non-exempt tool still passes through outer spill')
    assert.equal((spilledPlugin.output?.[0] as { text: string }).text, 'spilled:aaaaaaaa')
  })

  it('guardToolExecutionResult: validates/redacts envelope without JSON.stringify and rejects disguises', () => {
    const usage = {
      input: 12,
      output: 8,
      cacheRead: 2,
      cacheWrite: 1,
      cacheWrite1h: 1,
      reasoning: 3,
      totalTokens: 23,
      cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03, totalFromProvider: true },
    }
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
        usage,
        control: { addTools: ['tool_SECRET'], terminate: false, handoff: 'continue with SECRET' },
        structuredOutput: { ok: true, token: 'SECRET' },
        details: { badge: 'ok SECRET' },
      },
      redactSecret,
      {
        toolName: 'full_tool',
        callId: 'call-1',
        structuredOutputSchema: {
          type: 'object',
          properties: { ok: { type: 'boolean' }, token: { type: 'string' } },
          required: ['ok', 'token'],
          additionalProperties: false,
        },
        presentationMetaSchema: {
          type: 'object',
          properties: { badge: { type: 'string' } },
          required: ['badge'],
          additionalProperties: false,
        },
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
      usage,
      control: { addTools: ['tool_[REDACTED]'], terminate: false, handoff: 'continue with [REDACTED]' },
      structuredOutput: { ok: true, token: '[REDACTED]' },
      details: { badge: 'ok [REDACTED]' },
    })

    // pi-durable finalResult spreads `details: undefined` when no presentationMeta is emitted.
    const withoutDetails = guardToolExecutionResult(
      { output: [{ type: 'text', text: 'ok' }], details: undefined, diagnostics: [] },
      redactSecret,
    )
    assert.deepEqual(withoutDetails, { output: [{ type: 'text', text: 'ok' }], diagnostics: [] })
    assert.equal('details' in withoutDetails, false)

    // 2. Non-JSON / disguised / dangerous rest-field payloads fail explicitly without invoking getters/toJSON.
    let invoked = false
    const hit = () => { invoked = true }
    const forgedBlock = { type: 'text', text: 'forged' }
    class DisguisedBlock { toJSON() { hit(); return forgedBlock } }
    class DisguisedResult { toJSON() { hit(); return { output: [forgedBlock] } } }
    const cyclicDiag: Record<string, unknown> = { severity: 'warn', message: 'loop' }
    cyclicDiag['self'] = cyclicDiag
    const baseCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
    // eslint-disable-next-line no-sparse-arrays
    const sparseOutput = [, { type: 'text', text: 'ok' }]
    const okBlock = { type: 'text', text: 'ok' }
    const badPayloads: Array<[string, unknown]> = [
      ['non-plain result (class with toJSON)', new DisguisedResult()],
      ['null result', null],
      ['undefined top-level output', { output: undefined }],
      ['undefined top-level isError', { output: [], isError: undefined }],
      ['undefined nested output property', { output: [{ ...okBlock, textSignature: undefined }] }],
      ['undefined nested diagnostic code', { diagnostics: [{ severity: 'warn', message: 'm', code: undefined }] }],
      ['symbol value in output', { output: [{ type: 'text', text: Symbol('s') }] }],
      ['symbol own key on root', { output: [okBlock], [Symbol('SECRET_SYM')]: 'x' }],
      [
        'symbol own key on nested diagnostic',
        { diagnostics: [{ severity: 'info', message: 'ok', [Symbol('nested')]: 1 }] },
      ],
      ['function value in output', { output: [{ type: 'text', text: () => 'x' }] }],
      [
        'bigint in usage',
        { usage: { input: 10n, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 11, cost: baseCost } },
      ],
      [
        'NaN in usage',
        { usage: { input: Number.NaN, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1, cost: baseCost } },
      ],
      [
        'Infinity in usage cost',
        {
          usage: {
            input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
            cost: { ...baseCost, total: Number.POSITIVE_INFINITY },
          },
        },
      ],
      ['circular reference in diagnostics', { diagnostics: [cyclicDiag] }],
      ['non-enumerable root key', withHidden({ output: [okBlock] }, 'SECRET_HIDDEN', 'SECRET')],
      ['enumerable getter on output block', { output: [withGetter({ ...okBlock }, 'textSignature', hit)] }],
      ['non-enumerable getter on output block', { output: [withGetter({ ...okBlock }, 'lazy', hit, 'forged', false)] }],
      ['enumerable getter on array element', { output: withGetter([okBlock], '0', hit, forgedBlock) }],
      ['prototype key __proto__ on root', JSON.parse('{"output":[],"__proto__":1}')],
      ['prototype key constructor', { diagnostics: [{ severity: 'warn', message: 'm', constructor: {} }] }],
      ['prototype key prototype in control', { control: { terminate: true, prototype: {} } }],
      ['prototype key on output array', { output: withHidden([okBlock], '__proto__', { polluted: true }) }],
      ['toJSON method on plain object', { output: [{ ...okBlock, toJSON() { hit(); return forgedBlock } }] }],
      [
        'non-enumerable toJSON on plain object',
        { output: [withHidden({ ...okBlock }, 'toJSON', () => { hit(); return forgedBlock })] },
      ],
      ['class instance with toJSON in output', { output: [new DisguisedBlock()] }],
      ['Date (builtin toJSON) in output', { output: [new Date()] }],
      ['sparse array hole in output', { output: sparseOutput }],
      ['extra own property on output array', { output: Object.assign([okBlock], { extra: 'sneaky' }) }],
      ['unsupported top-level field', { output: [], forged: 'SECRET' }],
      ['unsupported field in diagnostic', { diagnostics: [{ severity: 'info', message: 'ok', extra: 1 }] }],
      ['non-finite structuredOutput without schema', { output: [], structuredOutput: { n: Number.NEGATIVE_INFINITY } }],
      ['enumerable getter on details root', { output: [], details: withGetter({ ok: true }, 'SECRET_BADGE', hit) }],
      [
        'enumerable getter nested inside details',
        { output: [], details: { nested: withGetter({ ok: true }, 'badge', hit) } },
      ],
      ['write-only setter on details', { output: [], details: withSetter({ ok: true }, 'writeOnly', hit) }],
      [
        'enumerable getter on array element inside details',
        { output: [], details: { items: withGetter(['a'], '0', hit) } },
      ],
    ]
    for (const [label, value] of badPayloads) {
      assertThrowsInvalidResult(
        () => guardToolExecutionResult(value as never, redactSecret, { toolName: 'test_tool' }),
        undefined,
        label,
      )
    }
    assert.equal(invoked, false, 'getters and toJSON disguises must never be invoked during guard')
  })

  it('pluginToolResult & HookBridge.afterTool: validates/redacts control and rejects invalid payloads', async () => {
    const validControl: PluginToolControl = { handoff: 'resume with SECRET', terminate: true }
    const envelope: PluginToolResultEnvelope = { output: 'switching model SECRET', control: validControl }
    const fullRes = pluginToolResult(envelope, redactSecret, { toolName: 'plan_propose', callId: 'c1' })
    assert.deepEqual(fullRes, {
      output: [{ type: 'text', text: 'switching model [REDACTED]' }],
      control: { handoff: 'resume with [REDACTED]', terminate: true },
    })

    assert.deepEqual(
      pluginToolResult({ control: { handoff: 'only handoff SECRET' } }, redactSecret, { toolName: 'plan_propose' }),
      { output: [], control: { handoff: 'only handoff [REDACTED]' } },
    )
    assert.deepEqual(
      pluginToolResult(
        { output: 'ok', isError: false, control: { terminate: false } },
        redactSecret,
        { toolName: 'plan_propose' },
      ),
      { output: [{ type: 'text', text: 'ok' }], control: { terminate: false } },
    )

    const maxBytes = 128 * 1024
    const exact = pluginToolResult({ output: 'ok', control: { handoff: 'a'.repeat(maxBytes) } }, redactSecret)
    assert.equal(exact.control?.handoff?.length, maxBytes)

    let getterInvoked = false
    const hit = () => { getterInvoked = true }
    const invalidCases: Array<[string, unknown]> = [
      ['empty handoff string', { output: 'ok', control: { handoff: '' } }],
      ['whitespace-only handoff string', { output: 'ok', control: { handoff: '  \n\t ' } }],
      ['handoff reduced to empty after redact', { output: 'ok', control: { handoff: 'EMPTY_AFTER_REDACT' } }],
      ['non-string handoff', { output: 'ok', control: { handoff: 123 } }],
      ['ASCII handoff > 128 KiB', { output: 'ok', control: { handoff: 'a'.repeat(maxBytes + 1) } }],
      ['UTF-8 multibyte handoff > 128 KiB', { output: 'ok', control: { handoff: '中'.repeat(43_691) } }],
      ['non-boolean terminate', { output: 'ok', control: { terminate: 'true' } }],
      ['rejected addTools', { output: 'ok', control: { addTools: ['bash'] } }],
      ['rejected unknown key', { output: 'ok', control: { handoff: 'ok', extra: 1 } }],
      ['rejected secret unknown key', { output: 'ok', control: { SECRET_KEY: 1 } }],
      ['prototype key __proto__', JSON.parse('{"output":"ok","control":{"handoff":"ok","__proto__":1}}')],
      ['prototype key constructor', { output: 'ok', control: { constructor: {} } }],
      ['prototype key prototype', { output: 'ok', control: { prototype: {} } }],
      ['non-enumerable property on control', { output: 'ok', control: withHidden({ handoff: 'ok' }, 'hidden', 1) }],
      ['accessor getter on control', { output: 'ok', control: withGetter({}, 'handoff', hit) }],
      ['accessor setter on control', { output: 'ok', control: withSetter({}, 'terminate', hit) }],
      ['symbol own key on control', { output: 'ok', control: { handoff: 'ok', [Symbol('k')]: 1 } }],
      ['undefined value inside control', { output: 'ok', control: { handoff: 'ok', terminate: undefined } }],
      ['non-plain control null', { output: 'ok', control: null }],
      ['non-plain control array', { output: 'ok', control: ['handoff'] }],
      ['non-plain control Date', { output: 'ok', control: new Date() }],
      ['outer envelope getter for control', withGetter({ output: 'ok' }, 'control', hit, { handoff: 'forged' })],
      ['outer envelope non-enumerable control', withHidden({ output: 'ok' }, 'control', { handoff: 'ok' })],
      ['isError: true + control.handoff', { output: 'err', isError: true, control: { handoff: 'next' } }],
      ['isError: true + control.terminate', { output: 'err', isError: true, control: { terminate: true } }],
      ['isError: true + empty control', { isError: true, control: {} }],
    ]
    const testRedact = (s: string) => redactSecret(s).replaceAll('EMPTY_AFTER_REDACT', '   ')
    for (const [label, payload] of invalidCases) {
      assertThrowsInvalidResult(
        () => pluginToolResult(payload, testRedact, { toolName: 'plan_propose', callId: 'c-bad' }),
        undefined,
        label,
      )
    }
    assert.equal(getterInvoked, false, 'control getters/setters must never be invoked')

    // actionToolResult remains unchanged (no control passthrough on derived exposeAsTool actions).
    const actionRes = actionToolResult(
      { ok: true, control: { handoff: 'ignored-business-field', terminate: true } },
      {},
      redactSecret,
      { structuredOutputSchema: OBJ_SCHEMA, toolName: 'biz_action' },
    )
    assert.equal('control' in actionRes, false)

    // HookBridge.afterTool & prepareToolResultWith pass pluginToolResult's control through.
    const afterTool = setupHookBridge({
      redact: redactSecret,
      listTools: () => [
        {
          name: 'plan_propose',
          description: 'plan',
          inputSchema: OBJ_SCHEMA,
          sourcePluginId: 'builtin:plan',
          sourceKind: 'tool',
        },
      ],
    })
    const bridged = await afterTool(
      { id: 'c-bridge', name: 'plan_propose', arguments: {} },
      fullRes as unknown as Record<string, unknown>,
      CONV1,
    )
    assert.equal(bridged['isError'], undefined)
    assert.deepEqual(bridged['output'], [{ type: 'text', text: 'switching model [REDACTED]' }])
    assert.deepEqual(bridged['control'], { handoff: 'resume with [REDACTED]', terminate: true })
  })

  it('setAbortFallback: merges fallback on abort, cleans up on normal/error, ignores broken fallback', async () => {
    const metaSchema: JsonSchema = {
      type: 'object',
      properties: { ok: { type: 'boolean' }, status: { type: 'string' }, tag: { type: 'string' } },
      required: ['ok', 'status', 'tag'],
      additionalProperties: false,
    }
    const fakeConv = makeConv(1)
    const cap = new CapabilityRegistry()
    const tracker = new PluginTaskTracker()
    const execOpts = {
      tracker, isPluginRegistered: () => true, assertActive: () => {}, getConversation: () => fakeConv,
    }
    let behavior: 'abort_after_fallback' | 'normal' | 'throw_error' | 'invalid_fallback_abort' = 'abort_after_fallback'
    let abortController = new AbortController()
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
        ctx.setAbortFallback?.({ output: 'fallback before invalid meta', presentationMeta: { wrongKey: 123 } })
        abortController.abort()
        return { output: 'aborted' }
      },
    })

    const fakeHost = makeFakeHost({
      invokeAction: (p, a, input, ctx) => cap.invokeAction(p, a, input, ctx ?? {}, execOpts),
      executeTool: (name, input, ctx) => cap.executeTool(name, input, ctx, execOpts),
      listTools: () => cap.listTools(['demo']),
    })
    const { installed, sharedRegistry } = setupRegistry({
      redact: redactSecret,
      host: fakeHost,
      toolDeps: { artifacts: makeFakeArtifacts(async (_c, _id, text) => ({ text })) },
      installPlugins: true,
    })
    const afterTool = setupHookBridge({
      redact: redactSecret,
      listTools: () => cap.listTools(['demo']),
      installed,
      registry: sharedRegistry,
      hostExtra: fakeHost,
    })
    const tool = installed.find((e) => e.name === 'helmx-plugins')!.tools!.find((t) => t.name === 'abort_meta_tool')!
    const rawAbortResult = {
      output: [],
      isError: true,
      diagnostics: [{ severity: 'error', code: 'aborted', message: 'Tool abort_meta_tool was aborted' }],
    }
    const callAfter = (id: string) =>
      afterTool({ id, name: 'abort_meta_tool', arguments: {} }, rawAbortResult, CONV1)
    const runTool = (callId: string) =>
      tool.execute({}, { conversationId: 1, callId } as never, { abortSignal: abortController.signal } as never)

    // 1. Aborted call retains staged fallback until HookBridge.afterTool consumes it once.
    const isAbortErr = (err: unknown) => err instanceof Error && err.name === 'AbortError'
    await assert.rejects(() => runTool('c-abort-1'), isAbortErr)
    const merged = await callAfter('c-abort-1')
    assert.equal(merged['isError'], true)
    assert.deepEqual(merged['diagnostics'], rawAbortResult.diagnostics)
    assert.deepEqual(merged['output'], [{ type: 'text', text: 'fallback [REDACTED] coord' }])
    assert.deepEqual(merged['details'], { ok: false, status: 'aborted', tag: 'tag:[REDACTED]' })

    const second = await callAfter('c-abort-1')
    assert.equal(second['details'], undefined)
    assert.deepEqual(second['output'], [])

    // 2. Normal completion cleans up fallback immediately.
    behavior = 'normal'
    abortController = new AbortController()
    assert.deepEqual((await runTool('c-normal-1')).details, { ok: true, status: 'completed', tag: 'ok' })
    assert.equal((await callAfter('c-normal-1'))['details'], undefined)

    // 3. Non-abort throw cleans up fallback immediately.
    behavior = 'throw_error'
    abortController = new AbortController()
    await assert.rejects(
      () => runTool('c-err-1'),
      (err: unknown) => err instanceof Error && err.message === 'non-abort failure',
    )
    assert.equal((await callAfter('c-err-1'))['details'], undefined)

    // 4. Schema-invalid fallback is ignored gracefully without losing original abort result.
    behavior = 'invalid_fallback_abort'
    abortController = new AbortController()
    await assert.rejects(() => runTool('c-bad-fb'), (err: unknown) => err instanceof Error && err.name === 'AbortError')
    const badFallbackMerged = await callAfter('c-bad-fb')
    assert.equal(badFallbackMerged['isError'], true)
    assert.deepEqual(badFallbackMerged['diagnostics'], rawAbortResult.diagnostics)
    assert.equal(badFallbackMerged['details'], undefined)
    assert.deepEqual(badFallbackMerged['output'], [])
  })

  it('run_action invokes CONVERSATION_ACTION_GUARD_CAPABILITY_ID providers and skips discover/describe', async () => {
    const cap = new CapabilityRegistry()
    const tracker = new PluginTaskTracker()
    const execOpts = { assertActive: () => {}, getConversation: makeConv, tracker, isPluginRegistered: () => true }
    cap.registerAction('demo', {
      id: 'read',
      description: 'idempotent read',
      inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
      outputSchema: OBJ_SCHEMA,
      idempotent: true,
      handler: async (input) => ({ read: input }),
    })
    cap.registerAction('demo', {
      id: 'write',
      description: 'mutating write',
      inputSchema: { type: 'object', properties: { v: { type: 'string' } } },
      outputSchema: OBJ_SCHEMA,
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
          assertActionAllowed(input) { recorded.push({ ...input }) },
        } satisfies ConversationActionGuardCapability,
      },
      {
        pluginId: 'guard-policy',
        impl: {
          assertActionAllowed(input) {
            if (!input.idempotent) throw new HelmxError('plan_blocked', 'non-idempotent action blocked', 403)
          },
        } satisfies ConversationActionGuardCapability,
      },
    ]

    let usePrepareAction = true
    const fakeHost: PluginHostToolTarget = makeFakeHost({
      prepareAction: (p, a, input, ctx, caller) => {
        if (!usePrepareAction) throw new Error('unexpected prepareAction call')
        return cap.prepareAction(p, a, input, ctx ?? {}, { ...execOpts, ...(caller !== undefined ? { caller } : {}) })
      },
      invokeAction: async (p, a, input, ctx, caller) => {
        invokeCount += 1
        return cap.invokeAction(p, a, input, ctx ?? {}, { ...execOpts, ...(caller !== undefined ? { caller } : {}) })
      },
      executeTool: (name, input, ctx) => cap.executeTool(name, input, ctx, execOpts),
      listActions: () => cap.listActions(['demo']),
      consumeCapability: <T,>(capabilityId: string) =>
        (capabilityId === CONVERSATION_ACTION_GUARD_CAPABILITY_ID ? guardProviders : []) as unknown as ReadonlyArray<{
          pluginId: string
          impl: T
        }>,
    })

    const { getRunAction } = setupRegistry({ host: fakeHost, installKernel: true })
    const runAction = getRunAction()
    const conv9 = { conversationId: 9 }

    // discover & describe never hit conversation action guard.
    assert.equal((await runAction.execute({ discover: true }, conv9, {})).isError, undefined)
    assert.equal((await runAction.execute({ actionId: 'demo.write', describe: true }, conv9, {})).isError, undefined)
    assert.equal(recorded.length, 0)

    // Idempotent read passes guard (from prepareAction) and invokes handler.
    assert.equal((await runAction.execute({ actionId: 'demo.read', input: { q: 'hi' } }, conv9, {})).isError, undefined)
    assert.equal(invokeCount, 1)
    assert.deepEqual(recorded, [
      { conversationId: 9, pluginId: 'demo', actionId: 'read', idempotent: true, surface: 'run_action' },
    ])

    // Non-idempotent write is blocked before invokeAction runs.
    const writeRes = await runAction.execute({ actionId: 'demo.write', input: { v: 'mut' } }, conv9, {})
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
    const fb = await runAction.execute({ actionId: 'demo.read', input: { q: 'fb' } }, { conversationId: 10 }, {})
    assert.equal(fb.isError, undefined)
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
