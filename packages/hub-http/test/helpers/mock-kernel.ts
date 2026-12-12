/**
 * Shared mock `CoreRoutesTarget` + `CallLog` + HTTP dispatch helpers for `@helmx/hub-http` schema & routing tests.
 * Service ports the real runtime always wires (`ConversationService.getConversation`, `ModelRegistry.reloadModels`,
 * `SecretStash`, ...) are stubbed here too: the routes execute the kernel command tables, which expect them.
 */
import assert from 'node:assert/strict'
import { HelmxError } from '@helmx/protocol'
import { handleApi, type CoreRoutesTarget } from '../../src/index.js'

export type MockCallLog = Record<string, unknown[]>

export function newMockCallLog(): MockCallLog {
  return {
    authSetup: [], authLogin: [], credentialSet: [], providersSave: [],
    pluginDisable: [], pluginConfig: [], actionInvoke: [], submitInput: [],
    runtimeModel: [], skillSave: [], skillDelete: [],
    resetConversation: [], forkConversation: [], listAsks: [], answerAsk: [],
    withdrawQueuedInput: [], promoteQueuedInput: [],
    setDefaultModel: [], setModelThinkingDefault: [], setDisabledModels: [],
    issueNodeToken: [], upgradeNode: [], startNodeForward: [], execEnv: [],
  }
}

export function createMockRoutesKernel(
  calls: MockCallLog = newMockCallLog(),
  overrides: Partial<CoreRoutesTarget> = {},
): CoreRoutesTarget {
  const modelThinkingLevels: Record<string, string> = {}
  const kernel = {
    dataDir: '/tmp/helmx-schema-parity',
    auth: {
      status: async () => ({ configured: true }),
      verifyToken: async () => true,
      setup: async (password: string) => {
        calls.authSetup!.push(password)
        return { token: 'issued-token' } as never
      },
      login: async (password: string) => {
        calls.authLogin!.push(password)
        return { token: 'issued-token' } as never
      },
    },
    events: { response: () => new Response(null, { status: 200 }) },
    sessionDocEvents: {
      seq: 0,
      openStream: () => { throw new HelmxError('not_implemented', 'not wired', 501) },
      openMultiplexStream: () => { throw new HelmxError('not_implemented', 'not wired', 501) },
    },
    profiles: {
      list: async () => [],
      get: async () => undefined,
      save: async (p: unknown) => p,
      delete: async () => {},
      getSystem: async () => '',
      getEnriched: async (id: string) => ({ id }),
      createProfile: async (p: unknown) => p,
      replaceProfile: async (id: string, p: unknown) => ({ ...(p as object), id }),
      patchProfile: async (id: string, _raw: unknown, p: unknown) => ({ ...(p as object), id }),
      deleteProfile: async () => {},
      ensureDefault: async () => ({ id: 'assistant' }),
      mutationEpoch: 0,
      invalidateCache: () => {},
    },
    skills: {
      list: async () => [],
      readFile: async () => '',
      saveCustomSkill: async (id: string, input: unknown) => {
        calls.skillSave!.push([id, input])
        return { id, name: id, references: [] }
      },
      deleteCustomSkill: async (id: string) => {
        calls.skillDelete!.push(id)
      },
    },
    credentials: {
      list: async () => [],
      set: async (id: string, value: string) => {
        calls.credentialSet!.push([id, value])
      },
      delete: async () => {},
    },
    providers: {
      list: async () => [],
      save: async (items: unknown) => {
        calls.providersSave!.push(items)
        return items
      },
    },
    artifacts: {
      get: async () => { throw new HelmxError('not_found', 'x', 404) },
      list: async () => [],
      writeUploaded: async () => { throw new HelmxError('not_found', 'x', 404) },
    },
    plugins: {
      list: async () => [],
      get: () => undefined,
      getManifest: (id: string) => ({
        id,
        name: id,
        enabled: true,
        status: 'active',
        dependencies: [],
        hooks: [],
        actions: [],
        tools: [],
        ui: [],
        routes: [],
        docs: [],
        configFields: [],
        providers: [],
        services: [],
        clientModules: [],
      }),
      listConfigCatalog: () => [],
      enable: async () => {},
      disable: async (id: string, opts?: { force?: boolean }) => {
        calls.pluginDisable!.push([id, opts])
      },
      listActions: async () => [],
      invokeAction: async (pluginId: string, actionId: string, input: unknown, ctx?: { conversationId?: number }) => {
        calls.actionInvoke!.push([pluginId, actionId, input, ctx])
        return null
      },
      getConfig: () => ({}),
      getConfigSchema: () => ({}),
      getConfigSources: () => ({}),
      setConfig: (id: string, values: unknown) => {
        calls.pluginConfig!.push([id, values])
      },
      listRoutes: () => [],
      getPublicDoc: async () => ({ pluginId: 'p', name: 'n', value: {} }),
      getPublicSessionDoc: () => {
        throw new HelmxError('not_found', 'doc not found', 404)
      },
      getClientModule: async () => {
        throw new HelmxError('not_implemented', 'not wired', 501)
      },
      consumeCapability: () => [],
      beginTask: () => {},
      endTask: () => {},
      assertConversationActionGuard: () => {},
      issueChannelTicket: async () => {
        throw new HelmxError('not_found', 'channel not found', 404)
      },
      consumeChannelTicket: () => {
        throw new HelmxError('not_found', 'channel not found', 404)
      },
      getChannelConfig: () => undefined,
    },
    conversations: {
      listConversations: () => [],
      alignProfileConversations: async () => {},
      getConversation: (id: number) => ({ id, stateChangeSeq: 0 }),
      getConversationDetail: async (id: number) => { throw new HelmxError('not_found', `conversation not found: ${id}`, 404) },
      getConversationEntry: async (id: number, entryId: number) => { throw new HelmxError('not_found', `entry ${entryId} not found in conversation ${id}`, 404) },
      createConversation: async () => { throw new HelmxError('not_found', 'x', 404) },
      updateConversation: async () => { throw new HelmxError('not_found', 'x', 404) },
      setConversationRuntimeModel: async (id: number, target: unknown) => {
        calls.runtimeModel!.push([id, target])
        return { id, runtimeModelOverride: target !== null ? true : undefined } as never
      },
      deleteConversation: async () => { throw new HelmxError('not_found', 'x', 404) },
      submitInput: async (id: number, text: string, opts?: unknown) => {
        calls.submitInput!.push([id, text, opts])
        return { submissionId: 'sub-1' }
      },
      withdrawQueuedInput: async (id: number, opts: { submissionId: number }) => {
        calls.withdrawQueuedInput!.push([id, opts])
        return { status: 'withdrawn' } as never
      },
      promoteQueuedInput: async (id: number, opts: { submissionId: number }) => {
        calls.promoteQueuedInput!.push([id, opts])
        return { status: 'promoted' } as never
      },
      waitForInput: async () => { throw new HelmxError('not_found', 'x', 404) },
      continueConversation: async () => ({ submissionId: 'sub-1' }),
      abortConversation: async () => {},
      resetConversation: async (id: number, opts?: unknown) => {
        calls.resetConversation!.push([id, opts])
        return { id }
      },
      compactConversation: async () => { throw new HelmxError('not_found', 'x', 404) },
      forkConversation: async (id: number, opts: unknown) => {
        calls.forkConversation!.push([id, opts])
        return { id: id + 100 }
      },
      search: async () => [],
    },
    asks: {
      listAsks: (filter?: unknown) => {
        calls.listAsks!.push(filter)
        return []
      },
      answerAsk: async (id: string, answers: unknown, expectedStateSeq?: number) => {
        calls.answerAsk!.push([id, answers, expectedStateSeq])
        return { id } as never
      },
      cancelAsk: async () => ({ id: 'x' } as never),
    },
    stash: { redact: (text: string) => text },
    models: {
      reloadModels: async () => {},
      listModels: async () => ({
        models: [],
        thinkingLevels: {},
        ...(Object.keys(modelThinkingLevels).length > 0 ? { modelThinkingLevels: { ...modelThinkingLevels } } : {}),
      }),
      setDisabledModels: async (provider: string | undefined, disabledModels: string[]) => {
        calls.setDisabledModels!.push([provider, disabledModels])
        return { models: [], thinkingLevels: {} }
      },
      setDefaultModel: async (
        model?: string,
        thinkingLevel?: string,
        compactionModel?: string,
        compactionThinkingLevel?: string,
        levels?: Record<string, string>,
        update?: { model: string; level: string },
      ) => {
        const args: unknown[] = compactionThinkingLevel !== undefined
          ? [model, thinkingLevel, compactionModel, compactionThinkingLevel]
          : compactionModel !== undefined
            ? [model, thinkingLevel, compactionModel]
            : [model, thinkingLevel]
        if (levels !== undefined) args.push(levels)
        if (update !== undefined) args.push(update)
        calls.setDefaultModel!.push(args)
        if (levels !== undefined) {
          for (const key of Object.keys(modelThinkingLevels)) delete modelThinkingLevels[key]
          Object.assign(modelThinkingLevels, levels)
        }
        if (update !== undefined) {
          if (update.level === '') delete modelThinkingLevels[update.model]
          else modelThinkingLevels[update.model] = update.level
        }
      },
      setModelThinkingDefault: async (model: string, level: string) => {
        calls.setModelThinkingDefault!.push([model, level])
        if (level === '') delete modelThinkingLevels[model]
        else modelThinkingLevels[model] = level
      },
      listModelProviders: () => [],
    },
    nodes: {
      listNodes: async () => [],
      issueNodeToken: async (nodeId: string, opts?: { hubUrl?: string }) => {
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(nodeId)) {
          throw new HelmxError('validation_error', 'nodeId must match node ID format', 400, { nodeId })
        }
        calls.issueNodeToken!.push(opts !== undefined ? [nodeId, opts] : nodeId)
        return { nodeId, token: 'node-token', createdAt: 0 } as never
      },
      removeNode: async () => {},
      checkNodeUpgrade: async () => ({ currentVersion: '1.0.0', latestVersion: '1.0.0', updateAvailable: false }),
      upgradeNode: async (nodeId: string, input?: unknown) => {
        calls.upgradeNode!.push([nodeId, input])
        return { ok: true, previousVersion: '1.0.0', targetVersion: '1.1.0', upgraded: true } as never
      },
      execEnv: async (req: unknown) => {
        calls.execEnv!.push(req)
        return { ok: true, exitCode: 0, stdout: '', stderr: '', timedOut: false } as never
      },
    },
    nodeForward: {
      start: async (nodeId: string, input: unknown) => {
        calls.startNodeForward!.push([nodeId, input])
        return {
          forwardId: 'fwd-11111111-2222-3333-4444-555555555555',
          nodeId, listenHost: '127.0.0.1', listenPort: 1, targetPort: 2,
          activeConnections: 0, totalConnections: 0,
        } as never
      },
      stop: async () => {},
      get: () => undefined,
      list: () => [],
      onEvent: () => () => {},
      onStopped: () => () => {},
      acquireLease: () => () => {},
    },
    ...overrides,
  }
  return kernel as unknown as CoreRoutesTarget
}

export async function callMockApi(
  kernel: CoreRoutesTarget,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; code?: string; json: Record<string, unknown> }> {
  try {
    const response = await handleApi(
      new Request(`http://hub${path}`, {
        method,
        ...(body === undefined
          ? {}
          : { body: typeof body === 'string' ? body : JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
      }),
      kernel,
    )
    const json = (await response.json().catch(() => undefined)) as Record<string, unknown> & { error?: { code?: string } }
    return { status: response.status, code: json?.error?.code, json }
  } catch (error) {
    // ValidationError / HelmxError thrown directly (mapped uniformly into structured responses by hub.ts).
    if (error instanceof HelmxError) return { status: error.status, code: error.code, json: {} }
    throw error
  }
}

export async function expectMock400(
  kernel: CoreRoutesTarget,
  method: string,
  path: string,
  body?: unknown,
  why?: string,
): Promise<void> {
  const res = await callMockApi(kernel, method, path, body)
  assert.equal(res.status, 400, `should reject with 400: ${why ?? JSON.stringify(body)}`)
  assert.equal(res.code, 'validation_error')
}

export async function expectAll400(
  kernel: CoreRoutesTarget,
  method: string,
  path: string,
  bodies: readonly unknown[],
): Promise<void> {
  for (const body of bodies) {
    await expectMock400(kernel, method, path, body)
  }
}
