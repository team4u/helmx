/**
 * Focused tests for microkernel host public mechanisms:
 * - epoch guard across wrapHostApi sub-ports (409 plugin_context_expired after disable);
 * - optional backend function/object ports (501 not_supported, late-bound resolution, bound `this`, task tracking);
 * - `withFileLock` epoch re-check, `openTunnel` lifecycle tracking & dispose cleanup;
 * - `onUpdate` settled-drop, prompt projection, `forkConversation`, `createArtifact`/`readArtifact`/attachments,
 *   `reset`/`compact` (human channel & guarded), `deliverAgentReport`, `searchConversations`, and `nodeIpc.listNodes`.
 */
import { describe, test } from 'vitest'
import assert from 'node:assert/strict'
import { rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import net from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import {
  HelmxError,
  type HelmxHostApi,
  type HumanChannelHandle,
  type NodeTunnelTarget,
  type PluginDefinition,
} from '@helmx/protocol'
import type { PluginHostBackend } from '../src/plugins/index.js'
import type { PluginHostOptionalFunctionPort } from '../src/plugins/types.js'
import { MAX_ARTIFACT_BYTES } from '../src/services/index.js'
import { projectToolPromptSections } from '../src/runtime/hook-projection.js'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { assertRejectsCode, deferred, useTempDir, type CleanupRegistrar } from './helpers.js'
import { createTestPluginHost, makeConversation, throwsCode } from './helpers/plugins-fixture.js'
import { openTestRuntime } from './helpers/runtime-fixture.js'

// ---------------------------------------------------------------------------
// Fixture setup
// ---------------------------------------------------------------------------

interface OpenTunnelStub {
  calls: Array<{ nodeId: string; target: NodeTunnelTarget; signal: AbortSignal | undefined }>
  delayMs: number
  duplexes: PassThrough[]
  failures: Array<Error | undefined>
}

function makeBackendOverrides(over: { openTunnel?: OpenTunnelStub } = {}): Partial<PluginHostBackend> {
  return {
    listActiveSpawnExecutions: () => [],
    profiles: {
      list: async () => [{ id: 'assistant' }] as never,
      get: async (id) => ({ id }) as never,
      getSystem: async () => '',
      save: async (p) => p,
      directory: async (id) => `/data/profiles/${id}`,
    },
    skills: { list: async () => [], readFile: async () => '', ensureSkill: async () => {} },
    secrets: { get: async () => undefined, set: async () => {}, delete: async () => {}, addRedaction: () => () => {} },
    nodeIpc: { isOnline: () => true, getNodeHubUrl: () => undefined },
    forkConversation: async (id, opts) => ({
      ...makeConversation(id + 100),
      parentConversationId: id,
      title: opts?.title ?? `conv-${id} (fork)`,
    }),
    getConversationDetail: async (id) => ({ ...makeConversation(id), entries: [] }) as never,
    getConversationOwnership: () => 'helmx',
    listArtifacts: async () => [],
    refreshModels: async () => ({ providers: [], aborted: false, errors: {}, models: [], providerCatalog: [] }),
    withFileLock: async (_p, fn) => fn(),
    atomicWriteFile: async () => {},
    completeText: async () => '',
    executionEnv: () =>
      ({ readTextFile: async () => 'content', exec: async () => ({ code: 0, stdout: '', stderr: '' }) }) as never,
    ...(over.openTunnel !== undefined
      ? {
          openTunnel: (nodeId: string, target: NodeTunnelTarget, signal?: AbortSignal) => {
            const stub = over.openTunnel!
            stub.calls.push({ nodeId, target, signal })
            return new Promise<PassThrough>((resolve, reject) => {
              const timer = setTimeout(() => {
                const failure = stub.failures.shift()
                if (failure !== undefined) { reject(failure); return }
                const duplex = new PassThrough()
                stub.duplexes.push(duplex)
                resolve(duplex)
              }, stub.delayMs)
              signal?.addEventListener(
                'abort',
                () => {
                  clearTimeout(timer)
                  reject(new HelmxError('aborted', 'tunnel establishment aborted', 499))
                },
                { once: true },
              )
            })
          },
        }
      : {}),
  }
}

function usePluginHost(
  t: CleanupRegistrar,
  hostOverrides: Partial<PluginHostBackend> = {},
) {
  const { host } = createTestPluginHost({
    hostOverrides: { ...makeBackendOverrides(), ...hostOverrides },
  })
  t.onTestFinished(() => host.dispose().catch(() => {}))
  return host
}

describe('host public mechanism suite', () => {
  test('epoch guard: post-disable calls on stale host handle reject 409 plugin_context_expired', async (t) => {
    const host = usePluginHost(t)
    let captured!: HelmxHostApi
    await host.register({ id: 'p:epoch', definePlugin(ctx) { captured = ctx.host } }, { enabled: true })
    assert.equal((await captured.profiles.get('assistant')) !== undefined, true)
    await host.disable('p:epoch')

    const expired: Array<() => unknown> = [
      () => captured.profiles.list(),
      () => captured.skills.list(),
      () => captured.secrets.get('k'),
      () => captured.nodeIpc.isOnline('local'),
      () => captured.completeText({ conversationId: 1, systemPrompt: '', text: '' }),
      () => captured.searchConversations('x'),
      () => captured.forkConversation(1, { entryId: 1 }),
      () => captured.updateConversationGuarded(1, { title: 'x' }),
      () => captured.resetConversationGuarded(1),
      () => captured.compactConversationGuarded(1),
      () => captured.listArtifacts(1),
      () => captured.createArtifact(1, { name: 'a.txt', bytes: new Uint8Array([1]) }),
      () => captured.readArtifact(1, 'art-1'),
      () => captured.submitInputGuarded(1, 'late'),
      () => captured.abortConversationGuarded(1, {}),
      () => captured.deleteConversationGuarded(1),
      () => captured.getConversationSubmission(1, 'req-late'),
      () => captured.setConversationRuntimeModel(1, { model: 'faux/faux-1' }),
      () => captured.listModels(),
      () => captured.refreshModels(),
      () => captured.resolveTurnRequest(),
      () => captured.redact('x'),
      () => captured.executionEnv('local', '/tmp').canonicalPath('/tmp/x', BACKGROUND_CONTEXT),
      () => captured.withFileLock('/tmp/x', async () => 1),
      () => captured.atomicWriteFile('/tmp/x', 'y'),
    ]
    for (const call of expired) {
      await assertRejectsCode(async () => call(), 'plugin_context_expired')
    }

    await host.enable('p:epoch')
    await assert.doesNotReject(captured.profiles.get('assistant'))
  })

  test('every unwired optional backend port rejects 501 not_supported without falling back', async (t) => {
    const siblingCalls: string[] = []
    const host = usePluginHost(t, {
      deliverAgentReport: async () => { siblingCalls.push('deliverAgentReport') },
      updateConversation: async (id) => { siblingCalls.push('updateConversation'); return makeConversation(id) },
      submitInputGuarded: undefined,
      updateConversationGuarded: undefined,
      abortConversationGuarded: undefined,
      deleteConversationGuarded: undefined,
      resetConversationGuarded: undefined,
      compactConversationGuarded: undefined,
      getConversationSubmission: undefined,
      searchConversations: undefined,
      setConversationRuntimeModel: undefined,
      createArtifact: undefined,
      readArtifact: undefined,
      listModels: undefined,
    })
    let api!: HelmxHostApi
    await host.register({ id: 'p:unwired-ports', definePlugin(ctx) { api = ctx.host } }, { enabled: true })

    const cid7 = { conversationId: 7 }
    const cases: Array<{
      call: () => unknown
      port: PluginHostOptionalFunctionPort
      details?: Record<string, unknown>
    }> = [
      { call: () => api.submitInputGuarded(7, 'late'), port: 'submitInputGuarded', details: cid7 },
      {
        call: () => api.updateConversationGuarded(7, { title: 'late' }),
        port: 'updateConversationGuarded',
        details: cid7,
      },
      { call: () => api.abortConversationGuarded(7, {}), port: 'abortConversationGuarded', details: cid7 },
      { call: () => api.deleteConversationGuarded(7), port: 'deleteConversationGuarded', details: cid7 },
      { call: () => api.resetConversationGuarded(7), port: 'resetConversationGuarded', details: cid7 },
      { call: () => api.compactConversationGuarded(7), port: 'compactConversationGuarded', details: cid7 },
      { call: () => api.getConversationSubmission(7, 'req-1'), port: 'getConversationSubmission', details: cid7 },
      { call: () => api.searchConversations('hello'), port: 'searchConversations' },
      {
        call: () => api.setConversationRuntimeModel(7, { model: 'faux/faux-1' }),
        port: 'setConversationRuntimeModel',
        details: cid7,
      },
      {
        call: () => api.createArtifact(7, { name: 'a.txt', bytes: new Uint8Array([1]) }),
        port: 'createArtifact',
        details: cid7,
      },
      {
        call: () => api.readArtifact(7, 'art-1'),
        port: 'readArtifact',
        details: { conversationId: 7, artifactId: 'art-1' },
      },
      { call: () => api.listModels(), port: 'listModels' },
    ]
    const covered = new Set<PluginHostOptionalFunctionPort>(cases.map((c) => c.port))
    const expectedPorts: PluginHostOptionalFunctionPort[] = [
      'submitInputGuarded', 'updateConversationGuarded', 'abortConversationGuarded', 'deleteConversationGuarded',
      'resetConversationGuarded', 'compactConversationGuarded', 'getConversationSubmission',
      'searchConversations', 'setConversationRuntimeModel', 'createArtifact', 'readArtifact', 'listModels',
    ]
    for (const port of expectedPorts) assert.ok(covered.has(port), `test table must cover optional port ${port}`)
    assert.equal(cases.length, 12)
    for (const { call, port, details } of cases) {
      const err = (await assertRejectsCode(async () => call(), 'not_supported', 501)) as HelmxError
      assert.ok(err.message.includes(`(host.${port})`), `${port}: message must name unwired port: ${err.message}`)
      assert.deepEqual(err.details, details, port)
    }
    assert.deepEqual(siblingCalls, [])
  })

  test('ctx.host.kitSync: unwired members reject 501; late-installed port resolves at call time', async (t) => {
    const { host, backend: liveBackend } = createTestPluginHost({
      hostOverrides: { ...makeBackendOverrides(), kitSync: undefined },
    })
    t.onTestFinished(() => host.dispose().catch(() => {}))

    let api!: HelmxHostApi
    await host.register({ id: 'p:kitsync-port', definePlugin(ctx) { api = ctx.host } }, { enabled: true })
    const kit = api.kitSync
    const members: Array<{ name: string; call: () => unknown }> = [
      { name: 'getKitsStatePath', call: () => kit.getKitsStatePath() },
      { name: 'getStagingRoot', call: () => kit.getStagingRoot() },
      { name: 'getInstalledPluginsDir', call: () => kit.getInstalledPluginsDir() },
      { name: 'resolveLocalSkillDir', call: () => kit.resolveLocalSkillDir({ id: 's', name: 's', references: [] }, {}) },
      { name: 'listSkills', call: () => kit.listSkills({}) },
      { name: 'readRemoteSkillFile', call: () => kit.readRemoteSkillFile('s', 'helmx/kit.json', { nodeId: 'local' }) },
      { name: 'listTemplates', call: () => kit.listTemplates() },
      { name: 'containsSecret', call: () => kit.containsSecret('x') },
      { name: 'assertWritable', call: () => kit.assertWritable() },
      { name: 'getRegisteredTiers', call: () => kit.getRegisteredTiers() },
      { name: 'isModelDisabled', call: () => kit.isModelDisabled('faux', 'faux-1') },
      { name: 'getManagedPluginRecord', call: () => kit.getManagedPluginRecord('ext') },
      { name: 'resolvePluginSourceDir', call: () => kit.resolvePluginSourceDir('ext') },
      { name: 'doctorPluginDir', call: () => kit.doctorPluginDir('/tmp/x') },
      { name: 'buildPluginStandaloneBundle', call: () => kit.buildPluginStandaloneBundle({ pluginDir: '/tmp/x', outDir: '/tmp/y' }) },
    ]
    for (const { name, call } of members) {
      const err = (await assertRejectsCode(async () => call(), 'not_supported', 501)) as HelmxError
      assert.ok(err.message.includes(`(host.kitSync.${name})`), `${name}: ${err.message}`)
    }
    assert.equal(host.activeTaskCount('p:kitsync-port'), 0)

    const seen: string[] = []
    liveBackend.kitSync = {
      getKitsStatePath: () => '/data/kits-state.json',
      getStagingRoot: () => '/data/.staging',
      getInstalledPluginsDir: () => '/data/installed-plugins',
      resolveLocalSkillDir: () => '/data/skills/s',
      listSkills: async () => { seen.push('listSkills'); return [{ id: 's', name: 's', references: [] }] },
      readRemoteSkillFile: async () => '',
      listTemplates: async () => [],
      containsSecret: () => false,
      assertWritable: () => {},
      getRegisteredTiers: () => ({}),
      isModelDisabled: () => false,
      getManagedPluginRecord: () => undefined,
      resolvePluginSourceDir: async () => undefined,
      doctorPluginDir: async () => undefined,
      buildPluginStandaloneBundle: async () => undefined,
    }
    assert.equal(kit.getKitsStatePath(), '/data/kits-state.json')
    assert.equal(kit.resolveLocalSkillDir({ id: 's', name: 's', references: [] }, {}), '/data/skills/s')
    assert.equal((await kit.listSkills({})).length, 1)
    assert.deepEqual(seen, ['listSkills'])
  })

  test('optional backend ports resolve late-bound, preserve bound this, and track live tasks', async (t) => {
    const resetGate = deferred<void>()
    t.onTestFinished(() => resetGate.resolve())
    class LatePortsBackend {
      readonly log: string[] = []
      async resetConversationGuarded(id: number): Promise<ReturnType<typeof makeConversation>> {
        this.log.push(`reset:${id}`)
        await resetGate.promise
        return makeConversation(id)
      }
    }
    const recorder = new LatePortsBackend()
    const liveBackend: PluginHostBackend = Object.assign(
      recorder,
      createTestPluginHost().backend,
      makeBackendOverrides(),
      { setConversationRuntimeModel: undefined, resetConversationGuarded: undefined },
    )
    const { host } = createTestPluginHost({ host: liveBackend })
    t.onTestFinished(() => host.dispose().catch(() => {}))

    let api!: HelmxHostApi
    await host.register({ id: 'p:late-ports', definePlugin(ctx) { api = ctx.host } }, { enabled: true })

    for (const call of [
      () => api.setConversationRuntimeModel(1, { model: 'faux/faux-1' }),
      () => api.resetConversationGuarded(3),
    ]) {
      await assertRejectsCode(async () => call(), 'not_supported', 501)
    }
    assert.equal(host.activeTaskCount('p:late-ports'), 0)

    liveBackend.setConversationRuntimeModel = async (id, target) => ({
      ...makeConversation(id),
      title: `model:${target?.model ?? 'default'}`,
    })
    delete liveBackend.resetConversationGuarded
    assert.equal((await api.setConversationRuntimeModel(1, { model: 'faux/faux-1' })).title, 'model:faux/faux-1')

    const resetting = api.resetConversationGuarded(3)
    assert.deepEqual(recorder.log, ['reset:3'], 'backend method must receive backend as this')
    assert.equal(host.activeTaskCount('p:late-ports'), 1)
    await assertRejectsCode(() => host.disable('p:late-ports'), 'plugin_has_live_tasks', 409)
    resetGate.resolve()
    assert.equal((await resetting).id, 3)
    await host.disable('p:late-ports')
    await assertRejectsCode(
      async () => api.setConversationRuntimeModel(1, { model: 'faux/faux-1' }),
      'plugin_context_expired',
      409,
    )
  })

  test('withFileLock: re-checks epoch after acquiring lock inside queue before invoking fn', async (t) => {
    const gate = deferred<void>()
    t.onTestFinished(() => gate.resolve())
    const host = usePluginHost(t, {
      withFileLock: async <T,>(path: string, fn: () => Promise<T>) => {
        if (path === '/tmp/hold') await gate.promise
        return fn()
      },
    })
    let second: Promise<unknown> | undefined
    const def: PluginDefinition = {
      id: 'p:lock',
      definePlugin(ctx) {
        ctx.service({
          id: 's',
          async start() {
            void ctx.host.withFileLock('/tmp/hold', async () => 'first').catch(() => {})
            await delay(10)
            second = ctx.host.withFileLock('/tmp/hold', async () => 'should-not-run')
          },
          async stop() {},
        })
      },
    }
    await host.register(def, { enabled: true })
    await delay(30)
    assert.ok(second, 'second lock request should be queued')
    void host.dispose()
    await delay(5)
    gate.resolve()
    await assert.rejects(
      second,
      (err: unknown) =>
        err instanceof HelmxError && (err.code === 'plugin_context_expired' || err.code === 'plugin_host_disposed'),
    )
  })

  test('openTunnel lifecycle tracking: active TCP blocks disable, close unblocks, failures clean', async (t) => {
    const stub: OpenTunnelStub = { calls: [], delayMs: 20, duplexes: [], failures: [] }
    const host = usePluginHost(t, makeBackendOverrides({ openTunnel: stub }))
    let hostApi!: HelmxHostApi
    await host.register({ id: 'p:tunnel', definePlugin(ctx) { hostApi = ctx.host } }, { enabled: true })

    const opening = hostApi.openTunnel('remote-1', { host: 'db.internal', port: 5432 })
    assert.equal(stub.calls.length, 1)
    await assertRejectsCode(() => host.disable('p:tunnel'), 'plugin_has_live_tasks', 409)
    const duplex = await opening
    await assertRejectsCode(() => host.disable('p:tunnel'), 'plugin_has_live_tasks')
    duplex.destroy()
    await delay(30)
    await host.disable('p:tunnel')

    stub.failures.push(new HelmxError('node_tunnel_connect_failed', 'setup failed', 502))
    let hostApi2!: HelmxHostApi
    await host.register({ id: 'p:tunnel2', definePlugin(ctx) { hostApi2 = ctx.host } }, { enabled: true })
    await assertRejectsCode(() => hostApi2.openTunnel('remote-1', { port: 5432 }), 'node_tunnel_connect_failed')
    await host.disable('p:tunnel2')
  })

  test('openTunnel: host dispose destroys active and late-arriving Duplexes', async (t) => {
    for (const delayMs of [0, 20]) {
      const stub: OpenTunnelStub = { calls: [], delayMs, duplexes: [], failures: [] }
      const host = usePluginHost(t, makeBackendOverrides({ openTunnel: stub }))
      let api!: HelmxHostApi
      await host.register({ id: `p:tunnel-dispose-${delayMs}`, definePlugin(ctx) { api = ctx.host } }, { enabled: true })
      const opening = api.openTunnel('local', { port: 9000 })
      if (delayMs === 0) {
        const duplex = await opening
        await host.dispose()
        assert.equal(duplex.destroyed, true)
      } else {
        const rejected = assert.rejects(
          opening,
          (err: unknown) =>
            err instanceof HelmxError && (err.code === 'plugin_host_disposed' || err.code === 'plugin_context_expired'),
        )
        await host.dispose()
        await rejected
        assert.equal(stub.duplexes[0]?.destroyed, true)
      }
    }
  })

  test('onUpdate: forwards string partials to output and silently drops late partials after settle', async () => {
    const chunks: string[] = []
    let settled = false
    const output = (chunk: string): void => {
      if (settled) throw new Error('Tool call has settled')
      chunks.push(chunk)
    }
    const onUpdate = (partial: { output: string | Array<{ type: 'text'; text: string }> }): void => {
      const text = typeof partial.output === 'string' ? partial.output : partial.output.map((b) => b.text).join('')
      try {
        output(text)
      } catch (err) {
        if (err instanceof Error && err.message.includes('has settled')) return
        throw err
      }
    }
    onUpdate({ output: 'part-1 ' })
    onUpdate({ output: [{ type: 'text', text: 'part-2' }] })
    assert.deepEqual(chunks, ['part-1 ', 'part-2'])
    settled = true
    onUpdate({ output: 'late' })
    assert.deepEqual(chunks, ['part-1 ', 'part-2'])
  })

  test('prompt projection: only active tools populate sections; guidelines array expands', () => {
    const base = [
      { id: 'profile.system', text: 'SYS' },
      { id: 'prompt.tools.update_memory', text: 'stale snippet (should be overwritten)' },
      { id: 'prompt.tools.ghost_tool', text: 'ghost section (tool stripped, should be removed)' },
    ]
    const projected = projectToolPromptSections(base, [
      { name: 'update_memory', promptSnippet: 'use update_memory to save memory.' },
      { name: 'load_skill', promptGuidelines: ['read SKILL.md first', 'read references on demand'] },
    ])
    assert.ok(!projected.map((s) => s.id).includes('prompt.tools.ghost_tool'))
    assert.equal(
      projected.find((s) => s.id === 'prompt.tools.update_memory')?.text,
      'use update_memory to save memory.',
    )
    const guidelines = projected.find((s) => s.id === 'prompt.tools.guidelines')
    assert.ok(guidelines?.text.includes('- load_skill: read SKILL.md first'))
    assert.ok(guidelines?.text.includes('- load_skill: read references on demand'))
    const cleared = projectToolPromptSections(projected, [])
    assert.ok(!cleared.some((s) => s.id.startsWith('prompt.tools.')))
  })

  test('ctx.host.forkConversation: real Runtime wiring, boundary errors, liveTasks, and expiry', async (t) => {
    const forkGate = deferred<ReturnType<typeof makeConversation>>()
    t.onTestFinished(() => forkGate.resolve(makeConversation(101)))
    const host = usePluginHost(t, { forkConversation: async () => forkGate.promise })
    let liveHost!: HelmxHostApi
    await host.register({ id: 'p:fork-live', definePlugin(ctx) { liveHost = ctx.host } }, { enabled: true })

    const pendingFork = liveHost.forkConversation(1, { entryId: 1, title: 'in-flight' })
    await delay(10)
    await assertRejectsCode(() => host.disable('p:fork-live'), 'plugin_has_live_tasks', 409)
    forkGate.resolve({ ...makeConversation(101), parentConversationId: 1, title: 'in-flight' })
    const stubForked = await pendingFork
    assert.equal(stubForked.parentConversationId, 1)
    assert.equal(stubForked.title, 'in-flight')
    await host.disable('p:fork-live')
    await assertRejectsCode(async () => liveHost.forkConversation(1, { entryId: 1 }), 'plugin_context_expired', 409)

    // 2. Real KernelRuntime end-to-end wiring
    const rtDir = await useTempDir(t, 'helmx-host-fork-rt-')
    const runtime = await openTestRuntime(t, { dir: rtDir, buildProvider: createPluginBuildProvider() })
    runtime.__faux.setResponses([fauxAssistantMessage('recorded passcode ALPHA-99')])

    let realHost!: HelmxHostApi
    await runtime.plugins.register({ id: 'p:fork-real', definePlugin(ctx) { realHost = ctx.host } }, { enabled: true })
    await runtime.services.profiles.save({ id: 'reviewer', name: 'review', model: 'faux/faux-1', cwd: rtDir })
    const parent = await runtime.conversations.createConversation({
      profileId: 'reviewer',
      cwd: rtDir,
      title: 'parent conversation',
    })
    await runtime.conversations.submitInput(parent.id, 'please remember passcode ALPHA-99')
    await runtime.conversations.waitForIdle(parent.id)
    const lastEntryId = Number((await runtime.conversations.getConversationDetail(parent.id)).entries.at(-1)!.id)
    assert.ok(Number.isSafeInteger(lastEntryId) && lastEntryId > 0)

    for (const badEntryId of [0, -1, 1.5]) {
      await assertRejectsCode(
        () => realHost.forkConversation(parent.id, { entryId: badEntryId }),
        'validation_error',
        400,
      )
    }
    await assertRejectsCode(() => realHost.forkConversation(999999, { entryId: lastEntryId }), 'not_found', 404)
    await assertRejectsCode(() => realHost.forkConversation(parent.id, { entryId: 999999 }), 'not_found', 404)

    const forked = await realHost.forkConversation(parent.id, { entryId: lastEntryId, title: 'custom fork title' })
    assert.equal(forked.parentConversationId, undefined)
    assert.equal(forked.title, 'custom fork title')
    assert.equal(forked.profileId, 'reviewer')
    assert.equal(forked.cwd, rtDir)
    assert.equal(forked.model, 'faux/faux-1')
    assert.ok(
      JSON.stringify((await runtime.conversations.getConversationDetail(forked.id)).entries).includes('ALPHA-99'),
    )

    const cleanForked = await realHost.forkConversation(parent.id)
    assert.equal(cleanForked.parentConversationId, undefined)
    assert.equal(cleanForked.title, 'parent conversation (fork)')
    assert.ok(
      JSON.stringify((await runtime.conversations.getConversationDetail(cleanForked.id)).entries).includes('ALPHA-99'),
    )

    const emptyParent = await runtime.conversations.createConversation({
      profileId: 'reviewer',
      cwd: rtDir,
      title: 'empty parent',
    })
    await assertRejectsCode(() => realHost.forkConversation(emptyParent.id), 'fork_empty_history', 409)

    await runtime.plugins.disable('p:fork-real')
    await assertRejectsCode(
      async () => realHost.forkConversation(parent.id, { entryId: lastEntryId }),
      'plugin_context_expired',
      409,
    )
  })

  test('ctx.host.createArtifact / readArtifact / reset+compact / report / search: real runtime', async (t) => {
    const rtDir = await useTempDir(t, 'helmx-host-attach-rt-')
    const runtime = await openTestRuntime(t, { dir: rtDir, buildProvider: createPluginBuildProvider() })
    runtime.__faux.setResponses([
      (context) => {
        const sawManifest = JSON.stringify(context.messages).includes('[Attached Files]')
        return fauxAssistantMessage(sawManifest ? 'ATTACHMENT_MANIFEST_SEEN' : 'ATTACHMENT_MANIFEST_MISSING')
      },
      () => fauxAssistantMessage('SUBMISSION_PROBE_DONE'),
    ])

    let realHost!: HelmxHostApi
    let realChannel!: HumanChannelHandle
    await runtime.plugins.register(
      {
        id: 'p:attach-real',
        definePlugin(ctx) {
          realHost = ctx.host
          realChannel = ctx.humanChannel({ label: 'Attach Test Channel' })
        },
      },
      { enabled: true },
    )

    await runtime.services.profiles.save({ id: 'courier', name: 'courier', model: 'faux/faux-1', cwd: rtDir })
    const conv = await runtime.conversations.createConversation({
      profileId: 'courier',
      cwd: rtDir,
      title: 'attachment relay',
    })
    const other = await runtime.conversations.createConversation({
      profileId: 'courier',
      cwd: rtDir,
      title: 'sibling conversation',
    })

    // createArtifact boundary validation
    const oneByte = new Uint8Array([1])
    for (const [fn, code, status] of [
      [() => realHost.createArtifact(0, { name: 'a.txt', bytes: oneByte }), 'validation_error', 400],
      [
        () => realHost.createArtifact(conv.id, { name: 'a.txt', bytes: 'x' as unknown as Uint8Array }),
        'validation_error',
        400,
      ],
      [() => realHost.createArtifact(conv.id, { name: '../escape.txt', bytes: oneByte }), 'validation_error', 400],
      [
        () => realHost.createArtifact(conv.id, { name: 'huge.bin', bytes: new Uint8Array(MAX_ARTIFACT_BYTES + 1) }),
        'artifact_too_large',
        413,
      ],
      [() => realHost.createArtifact(999_999, { name: 'missing.txt', bytes: oneByte }), 'not_found', 404],
    ] as const) {
      await assertRejectsCode(fn, code, status)
    }

    // Happy path: text artifact (SecretStash redacted) + binary PNG
    runtime.stash.addRedaction('sk-artifact-secret-42')
    const textMeta = await realHost.createArtifact(conv.id, {
      name: 'note.md',
      mimeType: 'text/markdown',
      bytes: new TextEncoder().encode('# relay note sk-artifact-secret-42'),
    })
    assert.equal(textMeta.kind, 'upload')
    assert.equal(textMeta.conversationId, conv.id)
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    const imageMeta = await realHost.createArtifact(conv.id, {
      name: 'photo.png',
      mimeType: 'image/png',
      bytes: pngBytes,
    })
    assert.deepEqual(
      (await realHost.listArtifacts(conv.id)).map((m) => m.id).sort(),
      [textMeta.id, imageMeta.id].sort(),
    )

    // readArtifact: byte fidelity, redaction, isolated ArrayBuffer, and auth boundaries
    const readText = await realHost.readArtifact(conv.id, textMeta.id)
    assert.equal(readText.metadata.id, textMeta.id)
    const decodedText = new TextDecoder().decode(readText.bytes)
    assert.ok(decodedText.includes('# relay note') && !decodedText.includes('sk-artifact-secret-42'))
    const readPng = await realHost.readArtifact(conv.id, imageMeta.id)
    assert.deepEqual([...readPng.bytes], [...pngBytes])
    assert.equal(readPng.bytes.byteOffset, 0)
    assert.equal(readPng.bytes.byteLength, readPng.bytes.buffer.byteLength)
    readPng.bytes[0] = 0x00
    assert.equal((await realHost.readArtifact(conv.id, imageMeta.id)).bytes[0], 0x89)

    const siblingMeta = await realHost.createArtifact(other.id, {
      name: 'private.txt',
      bytes: new TextEncoder().encode('sibling only'),
    })
    const siblingRead = await realHost.readArtifact(conv.id, siblingMeta.id)
    assert.equal(Buffer.from(siblingRead.bytes).toString('utf8'), 'sibling only')
    const convs = runtime.conversations
    for (const [fn, code, status] of [
      [() => realHost.readArtifact(conv.id, 'no-such-artifact'), 'not_found', 404],
      [() => realHost.readArtifact(0, textMeta.id), 'validation_error', 400],
      [() => realHost.readArtifact(conv.id, '   '), 'validation_error', 400],
      [() => convs.submitInput(conv.id, 'x', { attachments: [siblingMeta.id] }), 'artifact_forbidden', 403],
      [() => convs.submitInput(conv.id, 'x', { attachments: ['no-such-artifact'] }), 'not_found', 404],
      [() => convs.submitInput(conv.id, 'x', { attachments: [42] as unknown as string[] }), 'validation_error', 400],
      [() => realHost.readArtifact(conv.id, textMeta.id, { maxBytes: -1 }), 'validation_error', 400],
      [() => realHost.readArtifact(conv.id, textMeta.id, { maxBytes: 1.5 }), 'validation_error', 400],
    ] as const) {
      await assertRejectsCode(fn, code, status)
    }

    // Bounded readArtifact({ maxBytes }): enforces exact byte limit on the same authorized path
    const exactLimitRead = await realHost.readArtifact(conv.id, textMeta.id, { maxBytes: readText.bytes.byteLength })
    assert.equal(exactLimitRead.bytes.byteLength, readText.bytes.byteLength)
    await assertRejectsCode(
      () => realHost.readArtifact(conv.id, textMeta.id, { maxBytes: readText.bytes.byteLength - 1 }),
      'artifact_too_large',
      413,
    )
    // Stale/smaller registered metadata size must still fail against actual disk size
    const actualDiskBytes = 128
    await writeFile(join(rtDir, textMeta.path), Buffer.alloc(actualDiskBytes, 0x7a))
    await assertRejectsCode(
      () => realHost.readArtifact(conv.id, textMeta.id, { maxBytes: 32 }),
      'artifact_too_large',
      413,
    )
    await writeFile(join(rtDir, textMeta.path), readText.bytes)

    // Full relay: submitInput with attachments reaches the model with [Attached Files]
    await runtime.conversations.submitInput(conv.id, 'please review the attached files', {
      origin: 'trigger',
      attachments: [textMeta.id, imageMeta.id],
    })
    await runtime.conversations.waitForIdle(conv.id)
    const detail = await runtime.conversations.getConversationDetail(conv.id)
    const inputEntry = detail.entries.find(
      (e) => e.kind === 'user' || JSON.stringify(e).includes('please review the attached files'),
    )
    assert.ok(inputEntry)
    const serialized = JSON.stringify(inputEntry)
    assert.ok(serialized.includes('note.md') && serialized.includes('photo.png'))
    assert.ok(JSON.stringify(detail.entries).includes('ATTACHMENT_MANIFEST_SEEN'))

    // Fork-source lineage & read parity
    const childConv = await realHost.forkConversation(conv.id, { title: 'child reader' })
    assert.equal(childConv.parentConversationId, undefined)
    assert.equal(childConv.ownedBy, 'human')
    assert.equal(childConv.forkedFrom?.conversationId, conv.id)
    assert.deepEqual([...(await realHost.readArtifact(childConv.id, imageMeta.id)).bytes], [...pngBytes])
    const peerOwnMeta = await realHost.createArtifact(childConv.id, {
      name: 'peer-only.txt',
      bytes: new TextEncoder().encode('peer secret'),
    })
    const peerRead = await realHost.readArtifact(conv.id, peerOwnMeta.id)
    assert.equal(Buffer.from(peerRead.bytes).toString('utf8'), 'peer secret')
    await assertRejectsCode(
      () => runtime.conversations.submitInput(conv.id, 'x', { attachments: [peerOwnMeta.id] }),
      'artifact_forbidden',
      403,
    )

    // Missing disk file -> 404 artifact_file_missing; symlink escape -> 500 artifact_path_illegal
    const missingMeta = await realHost.createArtifact(conv.id, {
      name: 'vanish.txt',
      bytes: new TextEncoder().encode('bye'),
    })
    const vanishDiskPath = join(rtDir, missingMeta.path)
    await rm(vanishDiskPath)
    await assertRejectsCode(() => realHost.readArtifact(conv.id, missingMeta.id), 'artifact_file_missing', 404)
    const outsideSecret = join(rtDir, 'outside-secret.txt')
    await writeFile(outsideSecret, 'TOP-SECRET')
    await symlink(outsideSecret, vanishDiskPath)
    await assertRejectsCode(() => realHost.readArtifact(conv.id, missingMeta.id), 'artifact_path_illegal', 500)

    // Human-channel vs guarded context maintenance
    assert.equal(realHost.getConversationOwnership(conv.id), 'human')
    await assertRejectsCode(
      () => realHost.resetConversationGuarded(conv.id, { handoff: 'blocked' }),
      'ownership_conflict',
      409,
    )
    await assertRejectsCode(
      () => realHost.compactConversationGuarded(conv.id, { instructions: 'blocked' }),
      'ownership_conflict',
      409,
    )
    const seqBeforeHumanReset = realHost.getConversation(conv.id).stateChangeSeq
    const humanReset = await realChannel.resetConversation(conv.id, { handoff: 'human /clear' })
    assert.equal(humanReset.ownedBy, 'human')
    assert.equal(humanReset.stateChangeSeq, seqBeforeHumanReset + 1)
    const humanCompact = await realChannel.compactConversation(conv.id, { instructions: 'human /compact' })
    assert.ok(Number.isSafeInteger(humanCompact.taskId) && humanCompact.taskId > 0)
    assert.equal(humanCompact.conversation.ownedBy, 'human')
    assert.equal(humanCompact.conversation.stateChangeSeq, seqBeforeHumanReset + 2)

    assert.equal(realHost.getConversationOwnership(childConv.id), 'human')
    realHost.markConversationOwnership(childConv.id, 'helmx')
    assert.equal(realHost.getConversationOwnership(childConv.id), 'helmx')
    const childSeq = realHost.getConversation(childConv.id).stateChangeSeq
    await assertRejectsCode(
      () => realHost.resetConversationGuarded(childConv.id, undefined, { expectedStateSeq: childSeq + 10 }),
      'state_seq_conflict',
      409,
    )
    const guardedReset = await realHost.resetConversationGuarded(
      childConv.id,
      { handoff: 'auto reset' },
      { expectedOwnership: 'helmx', expectedStateSeq: childSeq },
    )
    assert.equal(guardedReset.stateChangeSeq, childSeq + 1)
    const guardedCompact = await realHost.compactConversationGuarded(
      childConv.id,
      { instructions: 'auto compact' },
      { expectedOwnership: 'helmx', expectedStateSeq: childSeq + 1 },
    )
    assert.ok(Number.isSafeInteger(guardedCompact.taskId) && guardedCompact.taskId > 0)
    assert.equal(guardedCompact.conversation.stateChangeSeq, childSeq + 2)

    // Deletion mid-flight safety
    await runtime.conversations.deleteConversation(other.id)
    await assertRejectsCode(
      () => realHost.createArtifact(other.id, { name: 'late.txt', bytes: new TextEncoder().encode('x') }),
      'not_found',
      404,
    )

    // Durable submission lookup & deliverAgentReport
    let builtinHost!: HelmxHostApi
    await runtime.plugins.register(
      { id: 'builtin:attach-report', definePlugin(ctx) { builtinHost = ctx.host } },
      { enabled: true },
    )
    runtime.__faux.setResponses([
      () => fauxAssistantMessage('ext report ack'),
      () => fauxAssistantMessage('SUBMISSION_PROBE_DONE'),
    ])
    await realHost.deliverAgentReport(conv.id, 'external plugin report', {
      requestId: 'host-core-ports:non-builtin',
      meta: { renderer: 'test:probe' },
    })
    await runtime.conversations.waitForIdle(conv.id)
    assert.equal((await realHost.getConversationSubmission(conv.id, 'host-core-ports:non-builtin'))?.status, 'done')

    for (const badOpts of [
      { requestId: '   ', meta: { renderer: 'test:probe' } },
      { requestId: 'r-bad-busy', whenBusy: 'reject' as never, meta: { renderer: 'test:probe' } },
      { requestId: 'r-bad-meta', meta: {} as never },
      { requestId: 'r-bad-rend', meta: { renderer: '   ' } },
      { requestId: 'r-att', meta: { renderer: 'test:probe' }, attachments: [textMeta.id] } as never,
      { requestId: 'r-rpl', meta: { renderer: 'test:probe' }, replaceFromEntryId: 1 } as never,
      { requestId: 'r-org', meta: { renderer: 'test:probe' }, origin: 'human' } as never,
    ]) {
      await assertRejectsCode(() => builtinHost.deliverAgentReport(conv.id, 'x', badOpts), 'validation_error', 400)
    }
    for (const missingConvId of [other.id, 999_999]) {
      await assertRejectsCode(
        () =>
          builtinHost.deliverAgentReport(missingConvId, 'missing', {
            requestId: `r-missing-${missingConvId}`,
            meta: { renderer: 'test:probe' },
          }),
        'not_found',
        404,
      )
    }

    const reqId = 'host-core-ports:req-1'
    assert.equal(await realHost.getConversationSubmission(conv.id, reqId), undefined)
    await builtinHost.deliverAgentReport(conv.id, 'submission probe', {
      requestId: reqId,
      meta: { renderer: 'test:probe', tag: 'report' },
    })
    await runtime.conversations.waitForIdle(conv.id)
    const subInfo = await realHost.getConversationSubmission(conv.id, reqId)
    assert.equal(subInfo?.requestId, reqId)
    assert.equal(subInfo?.status, 'done')
    const afterReportJson = JSON.stringify((await runtime.conversations.getConversationDetail(conv.id)).entries)
    assert.ok(afterReportJson.includes('"origin":"agent"') && afterReportJson.includes('"renderer":"test:probe"'))
    await assertRejectsCode(() => realHost.getConversationSubmission(conv.id, '   '), 'validation_error', 400)
    await assertRejectsCode(() => realHost.getConversationSubmission(other.id, reqId), 'not_found', 404)

    // ctx.host.searchConversations
    const assistantConv = await runtime.conversations.createConversation({
      profileId: 'assistant',
      cwd: rtDir,
      title: 'assistant search target',
    })
    runtime.__faux.setResponses([
      () => fauxAssistantMessage('ack courier human'),
      () => fauxAssistantMessage('ack courier helmx'),
      () => fauxAssistantMessage('ack assistant human'),
    ])
    for (const [id, text] of [
      [conv.id, 'shared_search_needle courier human top-level'],
      [childConv.id, 'shared_search_needle courier helmx child'],
      [assistantConv.id, 'shared_search_needle assistant human top-level'],
    ] as const) {
      await runtime.conversations.submitInput(id, text)
      await runtime.conversations.waitForIdle(id)
    }

    const allSearchHits = await realHost.searchConversations('shared_search_needle')
    assert.equal(allSearchHits.hasMore, false)
    assert.deepEqual(
      allSearchHits.hits.map((h) => h.conversationId).sort((a, b) => a - b),
      [conv.id, childConv.id, assistantConv.id].sort((a, b) => a - b),
    )
    const courierTopHuman = await realHost.searchConversations('shared_search_needle', {
      profileId: 'courier',
      ownedBy: 'human',
      topLevelOnly: true,
      limit: 5,
    })
    assert.deepEqual(courierTopHuman.hits.map((h) => h.conversationId), [conv.id])
    assert.equal(courierTopHuman.hits[0]?.profileId, 'courier')
    assert.equal(courierTopHuman.hits[0]?.ownedBy, 'human')
    assert.equal(typeof courierTopHuman.hits[0]?.updatedAt, 'number')
    const helmxHits = await realHost.searchConversations('shared_search_needle', { ownedBy: 'helmx' })
    assert.deepEqual(helmxHits.hits.map((h) => h.conversationId), [childConv.id])
    await assertRejectsCode(
      () => realHost.searchConversations('shared_search_needle', { limit: 101 }),
      'validation_error',
      400,
    )

    // Tombstoned conversation artifact retained via fork: unauthorized reader fails at 403 artifact_forbidden
    // even when passing { maxBytes: 1 }, while surviving fork reads within maxBytes cleanly.
    const tombstoned = await realHost.createConversation({ profileId: 'courier', cwd: rtDir, title: 'tombstone-auth' })
    runtime.__faux.setResponses([() => fauxAssistantMessage('tombstone-seed')])
    await runtime.conversations.submitInput(tombstoned.id, 'seed')
    await runtime.conversations.waitForIdle(tombstoned.id)
    const tombArt = await realHost.createArtifact(tombstoned.id, {
      name: 'secret.txt',
      bytes: new TextEncoder().encode('cannot cross'),
    })
    const tombFork = await realHost.forkConversation(tombstoned.id, { title: 'tomb-survivor' })
    await runtime.conversations.deleteConversation(tombstoned.id)
    await assertRejectsCode(
      () => realHost.readArtifact(conv.id, tombArt.id, { maxBytes: 1 }),
      'artifact_forbidden',
      403,
    )
    assert.equal(
      Buffer.from((await realHost.readArtifact(tombFork.id, tombArt.id, { maxBytes: 100 })).bytes).toString('utf8'),
      'cannot cross',
    )

    await runtime.plugins.disable('p:attach-real')
    for (const staleCall of [
      () => realHost.searchConversations('shared_search_needle'),
      () => realHost.listArtifacts(conv.id),
      () => realHost.createArtifact(conv.id, { name: 'late.txt', bytes: new TextEncoder().encode('x') }),
      () => realHost.readArtifact(conv.id, textMeta.id),
      () => realChannel.resetConversation(conv.id),
      () => realHost.resetConversationGuarded(conv.id),
      () => realChannel.compactConversation(conv.id),
      () => realHost.compactConversationGuarded(conv.id),
    ]) {
      await assertRejectsCode(async () => staleCall(), 'plugin_context_expired', 409)
    }
  })

  test('ctx.host.openTunnel({ host, port }): real KernelRuntime wiring end-to-end', async (t) => {
    const runtime = await openTestRuntime(t, { buildProvider: createPluginBuildProvider() })
    const tcp = net.createServer((socket) => { socket.on('data', (chunk) => socket.end(chunk)) })
    await new Promise<void>((resolve) => tcp.listen(0, '127.0.0.1', resolve))
    t.onTestFinished(() => new Promise<void>((resolve) => tcp.close(() => resolve())))
    const port = (tcp.address() as net.AddressInfo).port

    let realHost!: HelmxHostApi
    await runtime.plugins.register({ id: 'p:env-rt', definePlugin(ctx) { realHost = ctx.host } }, { enabled: true })

    const stream = await realHost.openTunnel('local', { host: '127.0.0.1', port })
    const echoed = await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = []
      stream.on('data', (c: Buffer) => chunks.push(c))
      stream.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      stream.once('error', reject)
      stream.write('ping-tcp')
    })
    assert.equal(echoed, 'ping-tcp')
    stream.destroy()
    await delay(20)
    await runtime.plugins.disable('p:env-rt')
    await assertRejectsCode(
      async () => realHost.openTunnel('local', { host: '127.0.0.1', port }),
      'plugin_context_expired',
      409,
    )
  })

  test('ctx.host.nodeIpc.listNodes() + typed onEvent/emitEvent: real KernelRuntime wiring', async (t) => {
    const rtDir = await useTempDir(t, 'helmx-host-nodes-rt-')
    const runtime = await openTestRuntime(t, { dir: rtDir, buildProvider: createPluginBuildProvider() })
    const issued = await runtime.nodes.issueNodeToken('node-gpu')
    assert.ok(issued.token.length > 0)

    let realHost!: HelmxHostApi
    const deletedIds: number[] = []
    const notifications: string[] = []
    await runtime.plugins.register(
      {
        id: 'p:nodes-events',
        definePlugin(ctx) {
          realHost = ctx.host
          ctx.host.onEvent('conversation.deleted', (ev) => { deletedIds.push(ev.conversationId) })
          ctx.host.onEvent('notification', (ev) => { notifications.push(`${ev.level}:${ev.title}`) })
        },
      },
      { enabled: true },
    )
    assert.equal(typeof realHost.nodeIpc.listNodes, 'function')

    const nodes = realHost.nodeIpc.listNodes!()
    assert.deepEqual(
      nodes.map((n) => ({ id: n.id, kind: n.kind, online: n.online })),
      [
        { id: 'local', kind: 'local', online: true },
        { id: 'node-gpu', kind: 'byom', online: false },
      ],
    )
    assert.ok(!JSON.stringify(nodes).includes(issued.token))

    nodes[0]!.hostname = 'mutated-host'
    if (nodes[0]!.health) nodes[0]!.health.uptimeSec = -999
    const fresh = realHost.nodeIpc.listNodes!()
    assert.notEqual(fresh[0]!.hostname, 'mutated-host')
    assert.notEqual(fresh[0]!.health?.uptimeSec, -999)

    await realHost.emitEvent('notification', { level: 'info', title: 'hello', body: 'world' })
    assert.deepEqual(notifications, ['info:hello'])
    const conv = await runtime.conversations.createConversation({ cwd: rtDir, title: 'temp' })
    await runtime.conversations.deleteConversation(conv.id)
    assert.deepEqual(deletedIds, [conv.id])

    await runtime.plugins.disable('p:nodes-events')
    throwsCode(() => realHost.nodeIpc.listNodes!(), 'plugin_context_expired', 409)
  })
})
