/**
 * Microkernel host public mechanism tests: epoch guard (409 plugin_context_expired),
 * optional backend ports (501 not_supported, late-bound resolution, bound `this`, liveTasks),
 * `withFileLock` epoch re-check, `openTunnel` tracking/dispose, `onUpdate`, prompt projection,
 * `forkConversation`, artifacts/attachments, reset+compact, `deliverAgentReport`, `searchConversations`, `nodeIpc.listNodes`.
 */
import { rejectsCode, throwsCode } from './helpers/errors.js'
import assert from 'node:assert/strict'
import { rm, symlink, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { once } from 'node:events'
import { describe, test } from 'vitest'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { HelmxError, type HelmxHostApi, type HumanChannelHandle } from '@helmx/protocol'
import type { PluginHostBackend } from '../src/plugins/index.js'
import type { PluginHostOptionalFunctionPort } from '../src/plugins/types.js'
import { projectToolPromptSections } from '../src/runtime/hook-projection.js'
import { MAX_ARTIFACT_BYTES } from '../src/services/index.js'
import { deferred, fauxToolMsg, waitFor, type CleanupRegistrar } from './helpers.js'
import { captureHostApi, makeTestPlugin, createTestPluginHost, makeConversation } from './helpers/plugin-fixture.js'
import { collectSettled, holdNextTurn, pauseInput, recordUpserts, registerHoldTool } from './helpers/conv-fixture.js'
import { submitAndWait, openTestRuntimeCtx } from './helpers/runtime-fixture.js'

const enc = (s: string) => new TextEncoder().encode(s)
const dec = (b: Uint8Array) => new TextDecoder().decode(b)

function makeBackendOverrides(): Partial<PluginHostBackend> {
  return {
    listActiveSpawnExecutions: () => [],
    profiles: { list: async () => [{ id: 'assistant' }] as never, get: async (id) => ({ id }) as never, getSystem: async () => '', save: async (p) => p, directory: async (id) => `/data/profiles/${id}` },
    skills: { list: async () => [], readFile: async () => '', ensureSkill: async () => {} },
    secrets: { get: async () => undefined, set: async () => {}, delete: async () => {}, addRedaction: () => () => {} },
    nodeIpc: { isOnline: () => true, getNodeHubUrl: () => undefined },
    forkConversation: async (id, opts) => ({ ...makeConversation(id + 100), parentConversationId: id, title: opts?.title ?? `conv-${id} (fork)` }),
    getConversationDetail: async (id) => ({ ...makeConversation(id), entries: [] }) as never,
    getConversationOwnership: () => 'helmx',
    listArtifacts: async () => [],
    refreshModels: async () => ({ providers: [], aborted: false, errors: {}, models: [], providerCatalog: [] }),
    withFileLock: async (_p, fn) => fn(),
    atomicWriteFile: async () => {},
    completeText: async () => '',
    executionEnv: () => ({ readTextFile: async () => 'content', exec: async () => ({ code: 0, stdout: '', stderr: '' }) }) as never,
  }
}

function usePluginHost(t: CleanupRegistrar, hostOverrides: Partial<PluginHostBackend> = {}) {
  const bundle = createTestPluginHost({ hostOverrides: { ...makeBackendOverrides(), ...hostOverrides } })
  t.onTestFinished(() => bundle.host.dispose().catch(() => {}))
  return bundle
}

describe('host public mechanism suite', () => {
  test('epoch guard: post-disable calls on stale host handle reject 409 plugin_context_expired', async (t) => {
    const { host } = usePluginHost(t)
    let captured!: HelmxHostApi
    await host.register({ id: 'p:epoch', definePlugin(ctx) { captured = ctx.host } }, { enabled: true })
    assert.ok((await captured.profiles.get('assistant')) !== undefined)
    await host.disable('p:epoch')

    const expired: Array<() => unknown> = [
      () => captured.profiles.list(), () => captured.skills.list(), () => captured.secrets.get('k'),
      () => captured.nodeIpc.isOnline('local'), () => captured.completeText({ conversationId: 1, systemPrompt: '', text: '' }),
      () => captured.searchConversations('x'), () => captured.forkConversation(1, { entryId: 1 }),
      () => captured.updateConversationGuarded(1, { title: 'x' }), () => captured.resetConversationGuarded(1),
      () => captured.compactConversationGuarded(1), () => captured.listArtifacts(1),
      () => captured.createArtifact(1, { name: 'a.txt', bytes: new Uint8Array([1]) }), () => captured.readArtifact(1, 'art-1'),
      () => captured.submitInputGuarded(1, 'late'), () => captured.abortConversationGuarded(1, {}),
      () => captured.deleteConversationGuarded(1), () => captured.getConversationSubmission(1, 'req-late'),
      () => captured.setConversationRuntimeModel(1, { model: 'faux/faux-1' }), () => captured.listModels(),
      () => captured.refreshModels(), () => captured.resolveTurnRequest(), () => captured.redact('x'),
      () => captured.executionEnv('local', '/tmp').canonicalPath('/tmp/x', BACKGROUND_CONTEXT),
      () => captured.withFileLock('/tmp/x', async () => 1), () => captured.atomicWriteFile('/tmp/x', 'y'),
    ]
    for (const call of expired) await rejectsCode(async () => call(), 'plugin_context_expired')

    await host.enable('p:epoch')
    await assert.doesNotReject(captured.profiles.get('assistant'))
  })

  test('every unwired optional backend port rejects 501 not_supported without falling back', async (t) => {
    const siblingCalls: string[] = []
    const cid7 = { conversationId: 7 }
    const cases: Record<PluginHostOptionalFunctionPort, [() => unknown, Record<string, unknown>?]> = {
      submitInputGuarded: [() => api.submitInputGuarded(7, 'late'), cid7],
      updateConversationGuarded: [() => api.updateConversationGuarded(7, { title: 'late' }), cid7],
      abortAgentSubmission: [() => api.abortAgentSubmission(7, 'req', 1), cid7],
      abortConversationGuarded: [() => api.abortConversationGuarded(7, {}), cid7],
      deleteConversationGuarded: [() => api.deleteConversationGuarded(7), cid7],
      resetConversationGuarded: [() => api.resetConversationGuarded(7), cid7],
      compactConversationGuarded: [() => api.compactConversationGuarded(7), cid7],
      getConversationSubmission: [() => api.getConversationSubmission(7, 'req-1'), cid7],
      searchConversations: [() => api.searchConversations('hello')],
      setConversationRuntimeModel: [() => api.setConversationRuntimeModel(7, { model: 'faux/faux-1' }), cid7],
      createArtifact: [() => api.createArtifact(7, { name: 'a.txt', bytes: new Uint8Array([1]) }), cid7],
      readArtifact: [() => api.readArtifact(7, 'art-1'), { conversationId: 7, artifactId: 'art-1' }],
      listModels: [() => api.listModels()],
    }
    assert.equal(Object.keys(cases).length, 13)
    const unwired = Object.fromEntries(Object.keys(cases).map(p => [p, undefined]))
    const { host } = usePluginHost(t, {
      ...unwired,
      deliverAgentReport: async () => { siblingCalls.push('deliverAgentReport') },
      updateConversation: async (id) => { siblingCalls.push('updateConversation'); return makeConversation(id) },
    })
    const api = await captureHostApi(host, 'p:unwired-ports')

    for (const [port, [call, details]] of Object.entries(cases)) {
      const err = throwsCode(call, 'not_supported', 501, `(host.${port})`)
      assert.deepEqual(err.details, details, port)
      assert.equal(host.activeTaskCount('p:unwired-ports'), 0)
    }
    assert.deepEqual(siblingCalls, [])
  })

  test('host ports preserve synchronous refusals, tracked promise rejections and the live closing flag', async (t) => {
    const { host, backend } = usePluginHost(t, { assetSources: undefined, listModels: undefined })
    const api = await captureHostApi(host, 'p:port-shape')
    throwsCode(() => api.listModels(), 'not_supported', 501, '(host.listModels)')
    throwsCode(() => api.assetSources.getStagingRoot(), 'not_supported', 501, '(host.assetSources.getStagingRoot)')
    await rejectsCode(api.assetSources.listTemplates(), 'not_supported', 501, '(host.assetSources.listTemplates)')
    assert.equal(host.activeTaskCount('p:port-shape'), 0)
    assert.equal(api.isClosing, false)
    backend.isClosing = () => true
    assert.equal(api.isClosing, true)
  })

  test('ctx.host.assetSources & optional late-bound ports: unwired 501, late resolution, bound this, liveTasks', async (t) => {
    // 1. assetSources unwired 501 -> late-installed resolution
    const { host, backend } = usePluginHost(t, { assetSources: undefined })
    const sources = (await captureHostApi(host, 'p:asset-sources')).assetSources
    const members: Array<readonly [string, () => unknown]> = [
      ['getHubDataDir', () => sources.getHubDataDir()], ['getStagingRoot', () => sources.getStagingRoot()],
      ['getInstalledPluginsDir', () => sources.getInstalledPluginsDir()],
      ['resolveLocalSkillDir', () => sources.resolveLocalSkillDir({ id: 's', name: 's', references: [] }, {})],
      ['listSkills', () => sources.listSkills({})], ['readRemoteSkillFile', () => sources.readRemoteSkillFile({ id: 's', name: 's', references: [] }, 'references/info.md', { nodeId: 'local' })],
      ['listTemplates', () => sources.listTemplates()], ['containsSecret', () => sources.containsSecret('x')],
      ['assertWritable', () => sources.assertWritable()], ['getRegisteredTiers', () => sources.getRegisteredTiers()],
      ['isModelDisabled', () => sources.isModelDisabled('faux', 'faux-1')], ['getManagedPluginRecord', () => sources.getManagedPluginRecord('ext')],
      ['resolvePluginSourceDir', () => sources.resolvePluginSourceDir('ext')], ['doctorPluginDir', () => sources.doctorPluginDir('/tmp/x')],
      ['buildPluginStandaloneBundle', () => sources.buildPluginStandaloneBundle({ pluginDir: '/tmp/x', outDir: '/tmp/y' })],
    ]
    for (const [name, call] of members) await rejectsCode(async () => call(), 'not_supported', 501, `(host.assetSources.${name})`)
    assert.equal(host.activeTaskCount('p:asset-sources'), 0)

    const seen: string[] = []
    backend.assetSources = {
      getHubDataDir: () => '/data', getStagingRoot: () => '/data/.staging', getInstalledPluginsDir: () => '/data/installed-plugins',
      resolveLocalSkillDir: () => '/data/skills/s', listSkills: async () => { seen.push('listSkills'); return [{ id: 's', name: 's', references: [] }] },
      readRemoteSkillFile: async () => '', listTemplates: async () => [], containsSecret: () => false, assertWritable: () => {},
      getRegisteredTiers: () => ({}), isModelDisabled: () => false, getManagedPluginRecord: () => undefined,
      resolvePluginSourceDir: async () => undefined, doctorPluginDir: async () => undefined, buildPluginStandaloneBundle: async () => undefined,
    }
    assert.equal(sources.getHubDataDir(), '/data')
    assert.equal(sources.resolveLocalSkillDir({ id: 's', name: 's', references: [] }, {}), '/data/skills/s')
    assert.equal((await sources.listSkills({})).length, 1)
    assert.deepEqual(seen, ['listSkills'])

    // 2. Late-bound optional ports preserve bound `this` and track liveTasks
    const resetGate = deferred<void>()
    t.onTestFinished(() => resetGate.resolve())
    class LatePortsBackend {
      readonly log: string[] = []
      async resetConversationGuarded(id: number) { this.log.push(`reset:${id}`); await resetGate.promise; return makeConversation(id) }
    }
    const recorder = new LatePortsBackend()
    const liveBackend: PluginHostBackend = Object.assign(recorder, createTestPluginHost().backend, makeBackendOverrides(), {
      setConversationRuntimeModel: undefined, resetConversationGuarded: undefined,
    })
    const { host: lateHost } = createTestPluginHost({ host: liveBackend })
    t.onTestFinished(() => lateHost.dispose().catch(() => {}))
    const api = await captureHostApi(lateHost, 'p:late-ports')

    for (const call of [() => api.setConversationRuntimeModel(1, { model: 'faux/faux-1' }), () => api.resetConversationGuarded(3)]) {
      await rejectsCode(async () => call(), 'not_supported', 501)
    }
    assert.equal(lateHost.activeTaskCount('p:late-ports'), 0)

    liveBackend.setConversationRuntimeModel = async (id, target) => ({ ...makeConversation(id), title: `model:${target?.model ?? 'default'}` })
    delete liveBackend.resetConversationGuarded
    assert.equal((await api.setConversationRuntimeModel(1, { model: 'faux/faux-1' })).title, 'model:faux/faux-1')

    const resetting = api.resetConversationGuarded(3)
    assert.deepEqual(recorder.log, ['reset:3'], 'backend method must receive backend as this')
    assert.equal(lateHost.activeTaskCount('p:late-ports'), 1)
    await rejectsCode(() => lateHost.disable('p:late-ports'), 'plugin_has_live_tasks', 409)
    resetGate.resolve()
    assert.equal((await resetting).id, 3)
    await lateHost.disable('p:late-ports')
    await rejectsCode(async () => api.setConversationRuntimeModel(1, { model: 'faux/faux-1' }), 'plugin_context_expired', 409)
  })

  test('withFileLock re-checks epoch in queue; openTunnel tracks liveTasks and disposes active/late Duplexes', async (t) => {
    const gate = deferred<void>()
    t.onTestFinished(() => gate.resolve())
    const { host: lockHost } = usePluginHost(t, {
      withFileLock: async (path, fn) => { if (path === '/tmp/hold') await gate.promise; return fn() },
    })
    const calls: Promise<unknown>[] = []
    await lockHost.register(makeTestPlugin('p:lock', ctx => {
      ctx.service({
        id: 's', stop() {},
        start() {
          for (const value of ['first', 'should-not-run']) calls.push(ctx.host.withFileLock('/tmp/hold', async () => value))
        },
      })
    }))
    assert.equal(lockHost.activeTaskCount('p:lock'), 2)
    const expired = (p: Promise<unknown>) => assert.rejects(p, (err: unknown) =>
      err instanceof HelmxError && (err.code === 'plugin_context_expired' || err.code === 'plugin_host_disposed'))
    await lockHost.dispose()
    gate.resolve()
    await Promise.all(calls.map(expired))

    const opening = deferred<PassThrough>()
    let opened = 0
    const { host, backend } = usePluginHost(t, { openTunnel: (nodeId, target) => {
      opened++
      assert.deepEqual([nodeId, target], ['remote-1', { host: 'db.internal', port: 5432 }])
      return opening.promise
    } })
    const api = await captureHostApi(host, 'p:tunnel')
    const pending = api.openTunnel('remote-1', { host: 'db.internal', port: 5432 })
    assert.equal(opened, 1)
    assert.equal(host.activeTaskCount('p:tunnel'), 1)
    await rejectsCode(host.disable('p:tunnel'), 'plugin_has_live_tasks', 409)
    opening.resolve(new PassThrough())
    const duplex = await pending
    await rejectsCode(host.disable('p:tunnel'), 'plugin_has_live_tasks', 409)
    const closed = once(duplex, 'close')
    duplex.destroy()
    await closed
    await host.disable('p:tunnel')

    backend.openTunnel = async () => { throw new HelmxError('node_tunnel_connect_failed', 'setup failed', 502) }
    const failing = await captureHostApi(host, 'p:tunnel2')
    await rejectsCode(failing.openTunnel('remote-1', { port: 5432 }), 'node_tunnel_connect_failed', 502)
    await host.disable('p:tunnel2')

    for (const late of [false, true]) {
      const connection = deferred<PassThrough>()
      const stream = new PassThrough()
      const { host: h } = usePluginHost(t, { openTunnel: () => connection.promise })
      const probe = await captureHostApi(h, `p:tunnel-dispose-${late}`)
      const request = probe.openTunnel('local', { port: 9000 })
      if (late) await h.dispose()
      connection.resolve(stream)
      if (late) await expired(request)
      else { assert.ok(await request === stream); await h.dispose() }
      assert.equal(stream.destroyed, true)
    }
  })

  test('onUpdate drops late partials after settle; prompt projection keeps active tools and expands guidelines', () => {
    const chunks: string[] = []
    let settled = false
    const output = (chunk: string) => { if (settled) throw new Error('Tool call has settled'); chunks.push(chunk) }
    const onUpdate = (partial: { output: string | Array<{ type: 'text'; text: string }> }) => {
      const text = typeof partial.output === 'string' ? partial.output : partial.output.map((b) => b.text).join('')
      try { output(text) } catch (err) { if (!(err instanceof Error && err.message.includes('has settled'))) throw err }
    }
    onUpdate({ output: 'part-1 ' })
    onUpdate({ output: [{ type: 'text', text: 'part-2' }] })
    assert.deepEqual(chunks, ['part-1 ', 'part-2'])
    settled = true
    onUpdate({ output: 'late' })
    assert.deepEqual(chunks, ['part-1 ', 'part-2'])

    const projected = projectToolPromptSections(
      [{ id: 'profile.system', text: 'SYS' }, { id: 'prompt.tools.update_memory', text: 'stale' }, { id: 'prompt.tools.ghost_tool', text: 'ghost' }],
      [{ name: 'update_memory', promptSnippet: 'use update_memory to save memory.' }, { name: 'load_skill', promptGuidelines: ['read SKILL.md first', 'read references on demand'] }],
    )
    assert.ok(!projected.some((s) => s.id === 'prompt.tools.ghost_tool'))
    assert.equal(projected.find((s) => s.id === 'prompt.tools.update_memory')?.text, 'use update_memory to save memory.')
    const guidelines = projected.find((s) => s.id === 'prompt.tools.guidelines')?.text ?? ''
    assert.ok(guidelines.includes('- load_skill: read SKILL.md first') && guidelines.includes('- load_skill: read references on demand'))
    assert.ok(!projectToolPromptSections(projected, []).some((s) => s.id.startsWith('prompt.tools.')))
  })

  test('ctx.host.forkConversation: stub liveTasks/expiry and real KernelRuntime wiring & boundary errors', async (t) => {
    const forkGate = deferred<ReturnType<typeof makeConversation>>()
    t.onTestFinished(() => forkGate.resolve(makeConversation(101)))
    const { host } = usePluginHost(t, { forkConversation: async () => forkGate.promise })
    const liveHost = await captureHostApi(host, 'p:fork-live')

    const pendingFork = liveHost.forkConversation(1, { entryId: 1, title: 'in-flight' })
    await rejectsCode(() => host.disable('p:fork-live'), 'plugin_has_live_tasks', 409)
    forkGate.resolve({ ...makeConversation(101), parentConversationId: 1, title: 'in-flight' })
    assert.deepEqual(await pendingFork, { ...makeConversation(101), parentConversationId: 1, title: 'in-flight' })
    await host.disable('p:fork-live')
    await rejectsCode(async () => liveHost.forkConversation(1, { entryId: 1 }), 'plugin_context_expired', 409)

    const { runtime, dir: rtDir, faux } = await openTestRuntimeCtx(t, { prefix: 'helmx-host-fork-rt-', buildProvider: createPluginBuildProvider() })
    faux.setResponses([fauxAssistantMessage('recorded passcode ALPHA-99')])
    const realHost = await captureHostApi(runtime.plugins, 'p:fork-real')
    await runtime.services.profiles.save({ id: 'reviewer', name: 'review', model: 'faux/faux-1' })
    const parent = await runtime.conversations.createConversation({ profileId: 'reviewer', cwd: rtDir, title: 'parent conversation' })
    await submitAndWait(runtime.conversations, parent.id, 'please remember passcode ALPHA-99')
    const lastEntryId = Number((await runtime.conversations.getConversationDetail(parent.id)).entries.at(-1)!.id)
    assert.ok(Number.isSafeInteger(lastEntryId) && lastEntryId > 0)

    for (const bad of [0, -1, 1.5]) await rejectsCode(() => realHost.forkConversation(parent.id, { entryId: bad }), 'validation_error', 400)
    await rejectsCode(() => realHost.forkConversation(999999, { entryId: lastEntryId }), 'not_found', 404)
    await rejectsCode(() => realHost.forkConversation(parent.id, { entryId: 999999 }), 'not_found', 404)

    const forked = await realHost.forkConversation(parent.id, { entryId: lastEntryId, title: 'custom fork title' })
    assert.deepEqual(
      { parent: forked.parentConversationId, title: forked.title, profileId: forked.profileId, cwd: forked.cwd, model: forked.model },
      { parent: undefined, title: 'custom fork title', profileId: 'reviewer', cwd: rtDir, model: 'faux/faux-1' },
    )
    assert.ok(JSON.stringify((await runtime.conversations.getConversationDetail(forked.id)).entries).includes('ALPHA-99'))

    const cleanForked = await realHost.forkConversation(parent.id)
    assert.deepEqual({ parent: cleanForked.parentConversationId, title: cleanForked.title }, { parent: undefined, title: 'parent conversation (fork)' })
    assert.ok(JSON.stringify((await runtime.conversations.getConversationDetail(cleanForked.id)).entries).includes('ALPHA-99'))

    const emptyParent = await runtime.conversations.createConversation({ profileId: 'reviewer', cwd: rtDir, title: 'empty parent' })
    await rejectsCode(() => realHost.forkConversation(emptyParent.id), 'fork_empty_history', 409)
    await runtime.plugins.disable('p:fork-real')
    await rejectsCode(async () => realHost.forkConversation(parent.id, { entryId: lastEntryId }), 'plugin_context_expired', 409)
  })

  test('quiet agent completions keep history and previous unread state, while ordinary reports still notify', async t => {
    const { runtime, faux } = await openTestRuntimeCtx(t)
    const host = await captureHostApi(runtime.plugins, 'test:quiet')
    const { id } = await host.createConversation({ ownedBy: 'human' })
    const { frames } = recordUpserts(runtime, id, t)
    const settled = await collectSettled(runtime)
    const notifications: unknown[] = []
    t.onTestFinished(runtime.events.subscribe(({ event }) => { if (event.type === 'turn.settled') notifications.push(event) }))
    const meta = { renderer: 'test:internal', quiet: true }
    const options = { requestId: 'quiet-1', quiet: true, meta }
    await rejectsCode(() => host.deliverAgentReport(id, 'invalid', { ...options, quiet: 'true' as never }), 'validation_error', 400)
    const turn = holdNextTurn(runtime, t)
    await host.deliverAgentReport(id, 'internal input', options)
    await turn.started
    assert.equal(host.getConversation(id).quiet, true)
    assert.equal(host.getConversation(id).touchedAt, host.getConversation(id).createdAt)
    const query = async () => (await runtime.queryConversationTrees({ rootsOnly: true, q: `#${id}` })).page?.rows[0]
    assert.equal((await query())?.bucket, 'running')
    turn.resolve('internal answer')
    await runtime.conversations.waitForIdle(id)
    assert.ok(frames.some(f => f.status === 'working' && f.quiet))
    assert.partialDeepStrictEqual(host.getConversation(id), { title: '', quiet: true, unread: false, status: 'idle', completionSeq: 1 })
    assert.partialDeepStrictEqual(settled[0], { quiet: true, outcome: 'completed', assistantText: 'internal answer' })
    assert.equal(notifications.length, 0)
    assert.equal(host.getConversation(id).touchedAt, host.getConversation(id).createdAt)
    assert.equal((await query())?.bucket, 'idle')
    const { entries } = await host.getConversationDetail(id)
    assert.partialDeepStrictEqual(entries.find(e => e.kind === 'helmx.input'), { quiet: true, data: { quiet: true, origin: 'agent', id: 'quiet-1' } })
    assert.ok(entries.some(e => e.kind === 'pi.assistant' && e.quiet && JSON.stringify(e.model).includes('internal answer')))
    const page = await host.getConversationDetail(id, { view: 'compact', limit: 1 })
    assert.partialDeepStrictEqual(page.entries[0], { kind: 'pi.assistant', quiet: true })
    assert.deepEqual((await host.getConversationDetail(id, { view: 'outline' })).outline, [])

    faux.setResponses([Object.assign(fauxAssistantMessage('visible'), { helmxQuiet: true })])
    await host.deliverAgentReport(id, 'ordinary', { requestId: 'ordinary', meta })
    await runtime.conversations.waitForIdle(id)
    assert.equal(settled[1]?.quiet, undefined)
    assert.equal((await host.getConversationDetail(id, { limit: 1 })).entries[0]?.quiet, undefined)
    assert.equal(host.getConversation(id).quiet, undefined)
    assert.equal(host.getConversation(id).unread, true)
    const review = holdNextTurn(runtime, t)
    await host.deliverAgentReport(id, 'internal again', { ...options, requestId: 'quiet-2' })
    await review.started
    const live = await query()
    assert.partialDeepStrictEqual(live, { bucket: 'running', root: { unread: true, quiet: true }, activeSourceId: id })
    assert.ok(live?.runningSince && live.runningSince === host.getConversation(id).runStartedAt)
    await rejectsCode(runtime.conversations.updateConversation(id, { unread: false }), 'conversation_result_not_ready', 409)
    review.resolve('another internal answer')
    await runtime.conversations.waitForIdle(id)
    assert.equal((await query())?.bucket, 'unread_done')
    assert.equal(host.getConversation(id).unread, true)
    assert.equal(notifications.length, 1)
    const outline = await host.getConversationDetail(id, { view: 'outline' })
    assert.deepEqual(outline.outline?.map(row => [row.question, row.answer]), [['ordinary', 'visible']])
    assert.deepEqual((await host.getConversationDetail(id, { view: 'outline', q: 'internal' })).outline, [])
    assert.doesNotMatch(JSON.stringify((await host.getConversationDetail(id, { view: 'dialogue' })).entries), /internal answer|internal input/)
    await runtime.plugins.register(makeTestPlugin('test:forge-quiet', ctx => {
      ctx.hook.onInput(p => ({ action: 'transform', value: { ...p, input: { ...p.input, quiet: true } } }))
    }))
    await rejectsCode(() => runtime.conversations.submitInput(id, 'forged', { origin: 'agent' }), 'invalid_hook_result', 500)
  })

  test('visible internal reports preserve unread, expose failures and suppress only their own successful completion', async t => {
    const { runtime, faux } = await openTestRuntimeCtx(t)
    const host = await captureHostApi(runtime.plugins, 'test:reports')
    const { id } = await host.createConversation({ ownedBy: 'human' })
    const { frames } = recordUpserts(runtime, id, t)
    const settled = await collectSettled(runtime)
    const notifications: unknown[] = []
    t.onTestFinished(runtime.events.subscribe(({ event }) => { if (event.type === 'turn.settled') notifications.push(event) }))
    const report = { meta: { renderer: 'test:task' }, requestId: 'task', quietCompletion: true }
    await rejectsCode(() => host.deliverAgentReport(id, 'invalid', { ...report, quietCompletion: 'true' as never }), 'validation_error', 400)
    const first = holdNextTurn(runtime, t)
    await host.deliverAgentReport(id, 'check', report)
    await first.started
    assert.partialDeepStrictEqual(host.getConversation(id), { status: 'working', doing: 'thinking...' })
    assert.equal(host.getConversation(id).quiet, undefined)
    first.resolve('checked')
    await runtime.conversations.waitForIdle(id)
    assert.partialDeepStrictEqual(frames.at(-1), { status: 'idle', quietCompletion: true, unread: false, touchedAt: host.getConversation(id).createdAt })
    assert.partialDeepStrictEqual(settled[0], { quiet: true, assistantText: 'checked', inputs: [{ quietCompletion: true }] })
    assert.equal(notifications.length, 0)

    const human = holdNextTurn(runtime, t)
    await runtime.conversations.submitInput(id, 'question')
    await human.started
    assert.equal(host.getConversation(id).quietCompletion, undefined)
    await host.deliverAgentReport(id, 'recheck', { ...report, requestId: 'queued', whenBusy: 'followUp' })
    const queued = await host.getConversationSubmission(id, 'queued')
    assert.ok(queued && queued.status === 'queued')
    assert.partialDeepStrictEqual(await runtime.conversations.readQueuedInput(id, queued.id), { mode: 'followUp', input: { quietCompletion: true } })
    const internalTime = Date.now() + 60_000
    faux.appendResponses([fauxAssistantMessage('rechecked', { timestamp: internalTime }), fauxAssistantMessage('failure', { stopReason: 'error', errorMessage: 'boom' }), fauxAssistantMessage('retried')])
    human.resolve('answer')
    await runtime.conversations.waitForIdle(id)
    assert.partialDeepStrictEqual(host.getConversation(id), { status: 'done', quietCompletion: true, unread: true, completionSeq: 3 })
    assert.equal(host.getConversation(id).touchedAt, settled[1]!.conversation.touchedAt)
    assert.ok(host.getConversation(id).touchedAt < internalTime)
    assert.equal(notifications.length, 1)
    await host.deliverAgentReport(id, 'another', { ...report, requestId: 'failure' })
    await runtime.conversations.waitForIdle(id)
    assert.partialDeepStrictEqual(host.getConversation(id), { status: 'error', unread: true })
    assert.equal(frames.at(-1)?.status, 'error')
    assert.equal(notifications.length, 2)
    await runtime.conversations.continueConversation(id)
    await runtime.conversations.waitForIdle(id)
    assert.partialDeepStrictEqual(host.getConversation(id), { status: 'done', unread: true, quietCompletion: true })
    assert.equal(notifications.length, 2)
    await runtime.plugins.register(makeTestPlugin('test:forge', ctx => {
      ctx.hook.onInput(p => ({ action: 'transform', value: { ...p, input: { ...p.input, quietCompletion: true } } }))
    }))
    await rejectsCode(() => runtime.conversations.submitInput(id, 'forged', { origin: 'agent' }), 'invalid_hook_result', 500)
  })

  test('human steering into a visible internal turn shares the run and restores normal completion', async t => {
    const { runtime, faux } = await openTestRuntimeCtx(t)
    const host = await captureHostApi(runtime.plugins, 'test:steering')
    const { id } = await host.createConversation({ ownedBy: 'human' })
    const settled = await collectSettled(runtime)
    const hold = await registerHoldTool(runtime, t, 'test:hold', 'hold_step')
    const replyAt = Date.now() + 60_000
    faux.setResponses([fauxToolMsg('hold_step', {}), fauxAssistantMessage('combined', { timestamp: replyAt })])
    await host.deliverAgentReport(id, 'check', { requestId: 'task', quietCompletion: true, meta: { renderer: 'test:task' } })
    await hold.started
    const steer = await runtime.conversations.submitInput(id, 'include the user question', { whenBusy: 'steer' })
    assert.equal(steer.status, 'accepted')
    assert.equal((await runtime.conversations.readQueuedInput(id, steer.submissionId))?.mode, 'steer')
    hold.release()
    await runtime.conversations.waitForIdle(id)
    assert.deepEqual(settled.map(turn => [turn.quiet, turn.inputs.map(i => i.origin)]), [[undefined, ['agent', 'human']]])
    const summary = host.getConversation(id)
    assert.ok(summary.unread && !summary.quiet && !summary.quietCompletion)
    // 交流时间取公开答复的结束时刻（时间戳 + 事件流实测时长）；实测时长随负载非确定，不固定等于回复时间戳。
    const { entries } = await host.getConversationDetail(id)
    const reply = entries.at(-1)!.model?.find(m => (m as { role?: string } | null)?.role === 'assistant') as { timestamp: number; durationMs?: number } | undefined
    assert.ok(reply)
    assert.equal(summary.touchedAt, replyAt + (reply.durationMs ?? 0))
  })

  test('a model action can publish only the current quiet turn’s final reply, even across tool handovers', async t => {
    const { runtime, faux } = await openTestRuntimeCtx(t)
    const host = await captureHostApi(runtime.plugins, 'test:delivery')
    const { id } = await host.createConversation({ title: 'owner' })
    const settled = await collectSettled(runtime)
    let publish: (() => void) | undefined
    await runtime.plugins.register(makeTestPlugin('test:owner', ctx => {
      ctx.action({ id: 'deliver', description: 'request a visible reply', inputSchema: { type: 'object' }, outputSchema: { type: 'string' },
        handler(_, context) {
          publish = context.publishTurnReply
          publish?.()
          publish?.()
          return 'ok'
        } })
    }))
    runtime.refreshPluginTools()
    const opts = { requestId: 'publish', quiet: true, meta: { renderer: 'test:wake' } }
    const replyAt = Date.now() + 60_000
    faux.setResponses([
      fauxToolMsg('run_action', { actionId: 'test:owner.deliver', input: {} }),
      fauxToolMsg('run_action', { discover: true }),
      fauxAssistantMessage('requested final', { timestamp: replyAt }),
    ])
    await host.deliverAgentReport(id, 'privateinstruction', opts)
    await runtime.conversations.waitForIdle(id)
    assert.ok(publish)
    assert.equal(settled[0]?.quiet, undefined)
    assert.equal(settled[0]?.assistantText, 'requested final')
    assert.equal(settled[0]?.inputs[0]?.quiet, true)
    assert.partialDeepStrictEqual(host.getConversation(id), { status: 'done', unread: true })
    const { entries } = await host.getConversationDetail(id)
    // 交流时间取公开答复的结束时刻（时间戳 + 事件流实测时长）；实测时长随负载非确定，不固定等于回复时间戳。
    const reply = entries.at(-1)!.model?.find(m => (m as { role?: string } | null)?.role === 'assistant') as { timestamp: number; durationMs?: number } | undefined
    assert.ok(reply)
    assert.equal(settled[0]?.conversation.touchedAt, replyAt + (reply.durationMs ?? 0))
    assert.deepEqual(entries.filter(e => e.kind === 'pi.assistant').map(e => e.quiet), [true, true, undefined])
    const answerId = entries.at(-1)!.id
    assert.deepEqual((await host.getConversationDetail(id, { view: 'dialogue' })).entries.map(e => [e.id, e.readingTurnId, e.replySource]), [
      [answerId, answerId, { label: '后台回复' }],
    ])
    const outline = (await host.getConversationDetail(id, { view: 'outline' })).outline!
    assert.deepEqual(outline.map(row => [row.entryId, row.answerEntryId, row.origin, row.answer]), [[answerId, answerId, 'agent', 'requested final']])
    for (const rebuild of [false, true]) {
      if (rebuild) await runtime.conversations.rebuildFts()
      assert.equal((await runtime.conversations.search('privateinstruction')).hits.length, 0)
      assert.deepEqual((await runtime.conversations.search('requested final')).hits.map(hit => hit.entryId), [answerId])
    }
    const fork = await runtime.conversations.forkConversation(id, { entryId: answerId })
    assert.equal(fork.touchedAt, fork.createdAt)
    assert.deepEqual((await host.getConversationDetail(fork.id, { view: 'outline' })).outline, outline)
    await runtime.conversations.updateConversation(id, { unread: false })
    const next = holdNextTurn(runtime, t)
    await host.deliverAgentReport(id, 'separate turn', { ...opts, requestId: 'later' })
    await next.started
    throwsCode(publish, 'turn_expired', 409)
    next.resolve('private again')
    await runtime.conversations.waitForIdle(id)
    assert.equal(settled[1]?.quiet, true)
    assert.equal(host.getConversation(id).unread, false)
  })

  test('a queued internal report cannot share a final SDK boundary with ordinary messages', async t => {
    const { runtime, faux } = await openTestRuntimeCtx(t)
    const host = await captureHostApi(runtime.plugins, 'test:separate')
    const { id } = await host.createConversation({ title: 'separate' })
    const settled = await collectSettled(runtime)
    const turn = holdNextTurn(runtime, t)
    await runtime.conversations.submitInput(id, 'first')
    await turn.started
    await host.deliverAgentReport(id, 'private', { requestId: 'private', quiet: true, meta: { renderer: 'test:private' } })
    await runtime.conversations.submitInput(id, 'second', { whenBusy: 'followUp' })
    await host.deliverAgentReport(id, 'withdrawn', { requestId: 'withdraw', quiet: true, meta: { renderer: 'test:private' } })
    const submissionId = (await host.getConversationSubmission(id, 'withdraw'))!.id
    await rejectsCode(() => runtime.conversations.promoteQueuedInput(id, { submissionId }), 'conversation_busy', 409)
    assert.equal((await runtime.conversations.withdrawQueuedInput(id, { submissionId })).status, 'withdrawn')
    faux.appendResponses([fauxAssistantMessage('public answer'), fauxAssistantMessage('internal answer')])
    turn.resolve('first answer')
    await runtime.conversations.waitForIdle(id)
    assert.deepEqual(settled.map(turn => [turn.quiet, turn.inputs.map(i => i.text)]), [
      [undefined, ['first']], [undefined, ['second']], [true, ['private']],
    ])
  })

  test('internal queue survives restart while a foreground failure is awaiting retry', async t => {
    const { runtime, dir, faux } = await openTestRuntimeCtx(t)
    const { id } = await runtime.conversations.createConversation({ title: 'recovery' })
    const host = await captureHostApi(runtime.plugins, 'test:pending')
    const requestId = 'internal-task'
    faux.setResponses([async () => {
      await host.deliverAgentReport(id, 'internal', { quiet: true, requestId, meta: { renderer: 'test:private' } })
      return fauxAssistantMessage('failed', { stopReason: 'error', errorMessage: 'boom' })
    }])
    await runtime.conversations.submitInput(id, 'first')
    await runtime.conversations.waitForIdle(id)
    const pending = await host.getConversationSubmission(id, requestId)
    assert.equal(pending?.status, 'queued')
    await runtime.close()
    const { runtime: restarted, faux: next } = await openTestRuntimeCtx(t, { dir })
    const settled = await collectSettled(restarted)
    assert.equal((await restarted.conversations.readQueuedInput(id, pending!.id))?.input.quiet, true)
    next.setResponses([fauxAssistantMessage('retried'), fauxAssistantMessage('private reply')])
    await restarted.conversations.continueConversation(id)
    await restarted.conversations.waitForIdle(id)
    assert.deepEqual(settled.map(turn => [turn.quiet, turn.inputs.map(i => i.text)]), [
      [undefined, ['first']], [true, ['internal']],
    ])
    assert.equal((await restarted.conversations.getConversationSubmission(id, requestId))?.status, 'done')
  })

  test('quiet reports survive the inbox and retries, but failures surface normally', async t => {
    const { runtime, faux } = await openTestRuntimeCtx(t)
    const host = await captureHostApi(runtime.plugins, 'test:quiet-queue')
    const { id } = await host.createConversation({ title: 'queue' })
    const settled = await collectSettled(runtime)
    const turn = holdNextTurn(runtime, t)
    await runtime.conversations.submitInput(id, 'human turn')
    await turn.started
    const options = { requestId: 'queued', quiet: true, meta: { renderer: 'test:internal' } }
    await host.deliverAgentReport(id, 'internal', options)
    const queued = await host.getConversationSubmission(id, options.requestId)
    assert.ok(queued && queued.status === 'queued')
    assert.equal((await runtime.conversations.readQueuedInput(id, queued.id))?.input.quiet, true)
    faux.appendResponses([fauxAssistantMessage('failure', { stopReason: 'error', errorMessage: 'boom' }), fauxAssistantMessage('recovered')])
    turn.resolve()
    await runtime.conversations.waitForIdle(id)
    assert.deepEqual(settled.map(t => [t.quiet, t.outcome]), [[undefined, 'completed'], [undefined, 'failed']])
    assert.equal(host.getConversation(id).status, 'error')
    assert.equal(host.getConversation(id).quiet, undefined)
    await runtime.conversations.continueConversation(id)
    await runtime.conversations.waitForIdle(id)
    assert.partialDeepStrictEqual(settled[2], { quiet: true, assistantText: 'recovered' })
  })

  test('agent reports to a human root use CAS and one durable submission across concurrent retries and restart', async (t) => {
    const { runtime, dir, faux } = await openTestRuntimeCtx(t)
    const host = await captureHostApi(runtime.plugins, 'test:reports')
    const target = await host.createConversation({ title: 'report recipient', ownedBy: 'human' })
    const { id, stateChangeSeq } = target
    assert.equal(target.parentConversationId, undefined)
    assert.equal(target.ownedBy, 'human')
    const options = {
      requestId: 'report-1', expectedStateSeq: stateChangeSeq, meta: { renderer: 'test:report' },
      whenPendingAsk: 'reject', whenBusy: 'reject',
    } as const
    const reportHook = await pauseInput(t, runtime, 'test:report-delay', ({ input }) => input.text === 'delayed')
    faux.setResponses([fauxAssistantMessage('received')])
    const concurrent = host.deliverAgentReport(id, 'delayed', options)
    await reportHook.entered
    await host.deliverAgentReport(id, 'original', options)
    await runtime.conversations.waitForIdle(id)
    const record = await host.getConversationSubmission(id, options.requestId)
    assert.ok(record && record.id > 0 && record.status === 'done')
    assert.equal(record.requestId, options.requestId)
    assert.equal(await host.getConversationSubmission(1, options.requestId), undefined)
    assert.ok(host.getConversation(id).stateChangeSeq > stateChangeSeq)
    reportHook.release()
    await concurrent
    await rejectsCode(() => host.deliverAgentReport(id, 'stale', { ...options, requestId: 'stale' }), 'state_seq_conflict', 409)
    assert.equal(await host.getConversationSubmission(id, 'stale'), undefined)
    await runtime.close()

    const { runtime: restarted } = await openTestRuntimeCtx(t, { dir })
    const restored = await captureHostApi(restarted.plugins, 'test:reports')
    const pending = restarted.asks.createAsk({ id: 'later-ask', conversationId: id, title: 'Proceed?', kind: 'approval', inputSchema: { type: 'object' } })
    await waitFor(() => restarted.asks.getAsk('later-ask')?.status === 'pending')
    await restored.deliverAgentReport(id, 'retry', options)
    assert.equal(restarted.asks.getAsk('later-ask')?.status, 'pending')
    await restarted.asks.cancelAsk('later-ask')
    await pending
    assert.deepEqual(await restored.getConversationSubmission(id, options.requestId), record)
    const inputs = (await restored.getConversationDetail(id)).entries.filter(e => e.kind === 'helmx.input')
    assert.equal(inputs.length, 1)
    assert.partialDeepStrictEqual(inputs[0]!.data, {
      id: options.requestId, text: 'original', origin: 'agent', meta: options.meta, whenBusy: 'reject', whenPendingAsk: 'reject',
    })
  })

  test('new report rechecks state and pending asks after hooks and leaves rejected requests unsubmitted', async (t) => {
    const { runtime } = await openTestRuntimeCtx(t)
    const host = await captureHostApi(runtime.plugins, 'test:report-checks')
    const { id, stateChangeSeq } = await host.createConversation({ title: 'before' })
    const meta = { renderer: 'test:report' }
    const askId = 'report-approval'
    let pending: ReturnType<typeof runtime.asks.createAsk> | undefined
    await runtime.plugins.register(makeTestPlugin('test:concurrent-change', (ctx) => {
    ctx.hook.onInput(async payload => {
      if (payload.input.id === 'ask-race') {
        pending = runtime.asks.createAsk({ id: askId, conversationId: id, title: 'Proceed?', kind: 'approval', inputSchema: { type: 'object' } })
        await waitFor(() => runtime.asks.getAsk(askId)?.status === 'pending')
        return { action: 'transform', value: { ...payload, input: { ...payload.input, whenPendingAsk: 'supersede' } } }
      }
    })
  }))
    // Advance the watermark after both locks have been acquired, before durable admission.
    const admission = runtime.asks.withInputAdmission.bind(runtime.asks)
    runtime.asks.withInputAdmission = (cid, operation) => admission(cid, async () => {
      await host.updateConversation(cid, { title: 'after' })
      return operation()
    })
    await rejectsCode(() => host.deliverAgentReport(id, 'obsolete', {
      requestId: 'changed', meta, expectedStateSeq: stateChangeSeq, whenPendingAsk: 'reject',
    }), 'state_seq_conflict', 409)
    runtime.asks.withInputAdmission = admission
    assert.equal(host.getConversation(id).title, 'after')
    assert.equal(await host.getConversationSubmission(id, 'changed'), undefined)
    for (const requestId of ['ask-race', 'already-pending']) {
      await rejectsCode(() => host.deliverAgentReport(id, 'wait', { requestId, meta, whenPendingAsk: 'reject' }), 'ask_pending', 409)
      assert.equal(await host.getConversationSubmission(id, requestId), undefined)
      assert.equal(runtime.asks.getAsk(askId)?.status, 'pending')
    }
    assert.equal((await host.getConversationDetail(id)).entries.some(e => e.kind === 'helmx.input'), false)
    await runtime.asks.cancelAsk(askId)
    await pending
  })

  test('busy reports steer by default, preserve explicit rejection and reuse the submission on retry', async (t) => {
    const { runtime, faux } = await openTestRuntimeCtx(t)
    const host = await captureHostApi(runtime.plugins, 'test:report-busy')
    const { id } = await host.createConversation({ title: 'busy' })
    const turn = holdNextTurn(runtime, t)
    await runtime.conversations.submitInput(id, 'hold')
    await turn.started
    const meta = { renderer: 'test:report' }
    const options = { requestId: 'report-busy', meta }
    await runtime.plugins.register(makeTestPlugin('test:report-transform', (ctx) => {
    ctx.hook.onInput(payload => ({ action: 'transform', value: { ...payload, input: { ...payload.input, whenBusy: 'followUp' } } }))
  }))
    await rejectsCode(() => host.deliverAgentReport(id, 'rejected', { ...options, whenBusy: 'reject' }), 'conversation_busy', 409)
    assert.equal(await host.getConversationSubmission(id, options.requestId), undefined)
    await runtime.plugins.disable('test:report-transform')
    await host.deliverAgentReport(id, 'queued', options)
    const queued = await host.getConversationSubmission(id, options.requestId)
    assert.ok(queued && queued.status === 'queued')
    const input = await runtime.conversations.readQueuedInput(id, queued.id)
    assert.deepEqual([input?.mode, input?.input.origin, input?.input.text], ['steer', 'agent', 'queued'])
    await host.deliverAgentReport(id, 'retry', { ...options, expectedStateSeq: 0, whenBusy: 'reject' })
    assert.deepEqual(await host.getConversationSubmission(id, options.requestId), queued)
    faux.appendResponses([fauxAssistantMessage('report received')])
    turn.resolve()
    await runtime.conversations.waitForIdle(id)
    assert.deepEqual(await host.getConversationSubmission(id, options.requestId), { ...queued, status: 'done' })
  })

  test('ctx.host.createArtifact / readArtifact / reset+compact / report / search: real runtime', async (t) => {
    const { runtime, dir: rtDir, faux } = await openTestRuntimeCtx(t, { prefix: 'helmx-host-attach-rt-', buildProvider: createPluginBuildProvider() })
    const convs = runtime.conversations
    faux.setResponses([
      (ctx) => fauxAssistantMessage(JSON.stringify(ctx.messages).includes('[Attached Files]') ? 'ATTACHMENT_MANIFEST_SEEN' : 'ATTACHMENT_MANIFEST_MISSING'),
      () => fauxAssistantMessage('SUBMISSION_PROBE_DONE'),
    ])

    let realHost!: HelmxHostApi
    let realChannel!: HumanChannelHandle
    await runtime.plugins.register({ id: 'p:attach-real', definePlugin(ctx) { realHost = ctx.host; realChannel = ctx.humanChannel({ label: 'Attach Test Channel' }) } }, { enabled: true })
    await runtime.services.profiles.save({ id: 'courier', name: 'courier', model: 'faux/faux-1' })
    const conv = await convs.createConversation({ profileId: 'courier', cwd: rtDir, title: 'attachment relay' })
    const other = await convs.createConversation({ profileId: 'courier', cwd: rtDir, title: 'sibling conversation' })

    const oneByte = new Uint8Array([1])
    for (const [fn, code, status] of [
      [() => realHost.createArtifact(0, { name: 'a.txt', bytes: oneByte }), 'validation_error', 400],
      [() => realHost.createArtifact(conv.id, { name: 'a.txt', bytes: 'x' as unknown as Uint8Array }), 'validation_error', 400],
      [() => realHost.createArtifact(conv.id, { name: '../escape.txt', bytes: oneByte }), 'validation_error', 400],
      [() => realHost.createArtifact(conv.id, { name: 'huge.bin', bytes: new Uint8Array(MAX_ARTIFACT_BYTES + 1) }), 'artifact_too_large', 413],
      [() => realHost.createArtifact(999_999, { name: 'missing.txt', bytes: oneByte }), 'not_found', 404],
    ] as const) {
      await rejectsCode(fn, code, status)
    }

    runtime.stash.addRedaction('sk-artifact-secret-42')
    const textMeta = await realHost.createArtifact(conv.id, { name: 'note.md', mimeType: 'text/markdown', bytes: enc('# relay note sk-artifact-secret-42') })
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    const imageMeta = await realHost.createArtifact(conv.id, { name: 'photo.png', mimeType: 'image/png', bytes: pngBytes })
    assert.equal(textMeta.kind, 'upload')
    assert.equal(textMeta.conversationId, conv.id)
    assert.deepEqual((await realHost.listArtifacts(conv.id)).map((m) => m.id).sort(), [textMeta.id, imageMeta.id].sort())

    const readText = await realHost.readArtifact(conv.id, textMeta.id)
    assert.equal(readText.metadata.id, textMeta.id)
    assert.ok(dec(readText.bytes).includes('# relay note') && !dec(readText.bytes).includes('sk-artifact-secret-42'))
    const readPng = await realHost.readArtifact(conv.id, imageMeta.id)
    assert.deepEqual([...readPng.bytes], [...pngBytes])
    assert.equal(readPng.bytes.byteOffset, 0)
    assert.equal(readPng.bytes.byteLength, readPng.bytes.buffer.byteLength)
    readPng.bytes[0] = 0x00
    assert.equal((await realHost.readArtifact(conv.id, imageMeta.id)).bytes[0], 0x89)

    const siblingMeta = await realHost.createArtifact(other.id, { name: 'private.txt', bytes: enc('sibling only') })
    assert.equal(dec((await realHost.readArtifact(conv.id, siblingMeta.id)).bytes), 'sibling only')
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
      await rejectsCode(fn, code, status)
    }

    // Bounded maxBytes + stale metadata vs actual disk size
    assert.equal((await realHost.readArtifact(conv.id, textMeta.id, { maxBytes: readText.bytes.byteLength })).bytes.byteLength, readText.bytes.byteLength)
    await rejectsCode(() => realHost.readArtifact(conv.id, textMeta.id, { maxBytes: readText.bytes.byteLength - 1 }), 'artifact_too_large', 413)
    await writeFile(join(rtDir, textMeta.path), Buffer.alloc(128, 0x7a))
    await rejectsCode(() => realHost.readArtifact(conv.id, textMeta.id, { maxBytes: 32 }), 'artifact_too_large', 413)
    await writeFile(join(rtDir, textMeta.path), readText.bytes)

    // Full relay with attachments -> model receives [Attached Files]
    await submitAndWait(convs, conv.id, 'please review the attached files', { origin: 'trigger', attachments: [textMeta.id, imageMeta.id] })
    const detail = await convs.getConversationDetail(conv.id)
    const inputEntry = detail.entries.find((e) => e.kind === 'user' || JSON.stringify(e).includes('please review the attached files'))
    assert.ok(inputEntry && JSON.stringify(inputEntry).includes('note.md') && JSON.stringify(inputEntry).includes('photo.png'))
    assert.ok(JSON.stringify(detail.entries).includes('ATTACHMENT_MANIFEST_SEEN'))

    // Fork-source lineage, missing file (404), symlink escape (500)
    const childConv = await realHost.forkConversation(conv.id, { title: 'child reader' })
    assert.deepEqual({ p: childConv.parentConversationId, o: childConv.ownedBy, f: childConv.forkedFrom?.conversationId }, { p: undefined, o: 'human', f: conv.id })
    assert.deepEqual([...(await realHost.readArtifact(childConv.id, imageMeta.id)).bytes], [...pngBytes])
    const peerOwnMeta = await realHost.createArtifact(childConv.id, { name: 'peer-only.txt', bytes: enc('peer secret') })
    assert.equal(dec((await realHost.readArtifact(conv.id, peerOwnMeta.id)).bytes), 'peer secret')
    await rejectsCode(() => convs.submitInput(conv.id, 'x', { attachments: [peerOwnMeta.id] }), 'artifact_forbidden', 403)

    const missingMeta = await realHost.createArtifact(conv.id, { name: 'vanish.txt', bytes: enc('bye') })
    const vanishPath = join(rtDir, missingMeta.path)
    await rm(vanishPath)
    await rejectsCode(() => realHost.readArtifact(conv.id, missingMeta.id), 'artifact_file_missing', 404)
    const outsideSecret = join(rtDir, 'outside-secret.txt')
    await writeFile(outsideSecret, 'TOP-SECRET')
    await symlink(outsideSecret, vanishPath)
    await rejectsCode(() => realHost.readArtifact(conv.id, missingMeta.id), 'artifact_path_illegal', 500)

    // Human-channel vs guarded reset/compact + CAS state_seq_conflict
    assert.equal(realHost.getConversationOwnership(conv.id), 'human')
    await rejectsCode(() => realHost.resetConversationGuarded(conv.id, { handoff: 'blocked' }), 'ownership_conflict', 409)
    await rejectsCode(() => realHost.compactConversationGuarded(conv.id, { instructions: 'blocked' }), 'ownership_conflict', 409)
    const seqBefore = realHost.getConversation(conv.id).stateChangeSeq
    const humanReset = await realChannel.resetConversation(conv.id, { handoff: 'human /clear' })
    assert.deepEqual({ o: humanReset.ownedBy, seq: humanReset.stateChangeSeq }, { o: 'human', seq: seqBefore + 1 })
    const humanCompact = await realChannel.compactConversation(conv.id, { instructions: 'human /compact' })
    assert.ok(Number.isSafeInteger(humanCompact.taskId) && humanCompact.taskId > 0)
    assert.deepEqual({ o: humanCompact.conversation.ownedBy, seq: humanCompact.conversation.stateChangeSeq }, { o: 'human', seq: seqBefore + 2 })

    assert.equal(realHost.getConversationOwnership(childConv.id), 'human')
    realHost.markConversationOwnership(childConv.id, 'helmx')
    assert.equal(realHost.getConversationOwnership(childConv.id), 'helmx')
    const childSeq = realHost.getConversation(childConv.id).stateChangeSeq
    await rejectsCode(() => realHost.resetConversationGuarded(childConv.id, undefined, { expectedStateSeq: childSeq + 10 }), 'state_seq_conflict', 409)
    assert.equal((await realHost.resetConversationGuarded(childConv.id, { handoff: 'auto reset' }, { expectedOwnership: 'helmx', expectedStateSeq: childSeq })).stateChangeSeq, childSeq + 1)
    const guardedCompact = await realHost.compactConversationGuarded(childConv.id, { instructions: 'auto compact' }, { expectedOwnership: 'helmx', expectedStateSeq: childSeq + 1 })
    assert.ok(Number.isSafeInteger(guardedCompact.taskId) && guardedCompact.taskId > 0)
    assert.equal(guardedCompact.conversation.stateChangeSeq, childSeq + 2)

    // Deleted conv + deliverAgentReport + durable submission lookup
    await convs.deleteConversation(other.id)
    await rejectsCode(() => realHost.createArtifact(other.id, { name: 'late.txt', bytes: enc('x') }), 'not_found', 404)

    const builtinHost = await captureHostApi(runtime.plugins, 'builtin:attach-report')
    faux.setResponses([() => fauxAssistantMessage('ext report ack'), () => fauxAssistantMessage('SUBMISSION_PROBE_DONE')])
    await realHost.deliverAgentReport(conv.id, 'external plugin report', { requestId: 'host-core-ports:non-builtin', meta: { renderer: 'test:probe' } })
    await convs.waitForIdle(conv.id)
    assert.equal((await realHost.getConversationSubmission(conv.id, 'host-core-ports:non-builtin'))?.status, 'done')

    for (const badOpts of [
      { requestId: '   ', meta: { renderer: 'test:probe' } }, { requestId: 'r-bad-busy', whenBusy: 'queue' as never, meta: { renderer: 'test:probe' } },
      { requestId: 'r-bad-ask', whenPendingAsk: 'supersede' as never, meta: { renderer: 'test:probe' } },
      ...[-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '0', null].map(expectedStateSeq => ({ requestId: 'bad-seq', expectedStateSeq, meta: { renderer: 'test:probe' } }) as never),
      { requestId: 'r-bad-meta', meta: {} as never }, { requestId: 'r-bad-rend', meta: { renderer: '   ' } },
      { requestId: 'r-att', meta: { renderer: 'test:probe' }, attachments: [''] },
      { requestId: 'r-ref', meta: { renderer: 'test:probe' }, references: [{ label: 'missing provider' }] } as never,
      { requestId: 'r-rpl', meta: { renderer: 'test:probe' }, replaceFromEntryId: 1 } as never,
      { requestId: 'r-org', meta: { renderer: 'test:probe' }, origin: 'human' } as never,
    ]) await rejectsCode(() => builtinHost.deliverAgentReport(conv.id, 'x', badOpts), 'validation_error', 400)
    for (const missingId of [other.id, 999_999]) {
      await rejectsCode(() => builtinHost.deliverAgentReport(missingId, 'missing', { requestId: `r-missing-${missingId}`, meta: { renderer: 'test:probe' } }), 'not_found', 404)
    }

    const reqId = 'host-core-ports:req-1'
    assert.equal(await realHost.getConversationSubmission(conv.id, reqId), undefined)
    await builtinHost.deliverAgentReport(conv.id, 'submission probe', { requestId: reqId, meta: { renderer: 'test:probe', tag: 'report' } })
    await convs.waitForIdle(conv.id)
    const subInfo = await realHost.getConversationSubmission(conv.id, reqId)
    assert.deepEqual({ reqId: subInfo?.requestId, status: subInfo?.status }, { reqId, status: 'done' })
    const afterReportJson = JSON.stringify((await convs.getConversationDetail(conv.id)).entries)
    assert.ok(afterReportJson.includes('"origin":"agent"') && afterReportJson.includes('"renderer":"test:probe"'))
    await rejectsCode(() => realHost.getConversationSubmission(conv.id, '   '), 'validation_error', 400)
    await rejectsCode(() => realHost.getConversationSubmission(other.id, reqId), 'not_found', 404)

    // searchConversations + tombstoned fork artifact auth
    const assistantConv = await convs.createConversation({ profileId: 'assistant', cwd: rtDir, title: 'assistant search target' })
    faux.setResponses([() => fauxAssistantMessage('ack 1'), () => fauxAssistantMessage('ack 2'), () => fauxAssistantMessage('ack 3')])
    for (const [id, text] of [
      [conv.id, 'shared_search_needle courier human top-level'],
      [childConv.id, 'shared_search_needle courier helmx child'],
      [assistantConv.id, 'shared_search_needle assistant human top-level'],
    ] as const) { await convs.submitInput(id, text); await convs.waitForIdle(id) }
    const allHits = await realHost.searchConversations('shared_search_needle')
    assert.equal(allHits.hasMore, false)
    assert.deepEqual(allHits.hits.map((h) => h.conversationId).sort((a, b) => a - b), [conv.id, childConv.id, assistantConv.id].sort((a, b) => a - b))
    const scoped = await realHost.searchConversations('shared_search_needle', { conversationIds: [conv.id, childConv.id, conv.id], ownedBy: 'human' })
    assert.deepEqual(scoped.hits.map(h => h.conversationId), [conv.id])
    assert.deepEqual(await realHost.searchConversations('shared_search_needle', { conversationIds: [] }), { hits: [], hasMore: false })
    const wide = [...Array.from({ length: 1001 }, (_, i) => i + 100_000), conv.id]
    assert.deepEqual((await realHost.searchConversations('shared_search_needle', { conversationIds: wide })).hits.map(h => h.conversationId), [conv.id])
    for (const conversationIds of [null, '1', [0], [-1], [1.5], [Number.NaN], [Number.MAX_SAFE_INTEGER + 1], ['2'], Array(1)]) {
      await rejectsCode(() => realHost.searchConversations('shared_search_needle', { conversationIds: conversationIds as number[] }), 'validation_error', 400)
    }
    await rejectsCode(() => realHost.searchConversations('shared_search_needle', { conversationId: conv.id, conversationIds: [] }), 'validation_error', 400)
    const courierTop = await realHost.searchConversations('shared_search_needle', { profileId: 'courier', ownedBy: 'human', topLevelOnly: true, limit: 5 })
    assert.deepEqual(courierTop.hits.map((h) => ({ id: h.conversationId, profileId: h.profileId, ownedBy: h.ownedBy })), [{ id: conv.id, profileId: 'courier', ownedBy: 'human' }])
    assert.equal(typeof courierTop.hits[0]?.updatedAt, 'number')
    assert.deepEqual((await realHost.searchConversations('shared_search_needle', { ownedBy: 'helmx' })).hits.map((h) => h.conversationId), [childConv.id])
    await rejectsCode(() => realHost.searchConversations('shared_search_needle', { limit: 101 }), 'validation_error', 400)

    const tombstoned = await realHost.createConversation({ profileId: 'courier', cwd: rtDir, title: 'tombstone-auth' })
    faux.setResponses([() => fauxAssistantMessage('tombstone-seed')])
    await submitAndWait(convs, tombstoned.id, 'seed')
    const tombArt = await realHost.createArtifact(tombstoned.id, { name: 'secret.txt', bytes: enc('cannot cross') })
    const tombFork = await realHost.forkConversation(tombstoned.id, { title: 'tomb-survivor' })
    await convs.deleteConversation(tombstoned.id)
    await rejectsCode(() => realHost.readArtifact(conv.id, tombArt.id, { maxBytes: 1 }), 'artifact_forbidden', 403)
    assert.equal(dec((await realHost.readArtifact(tombFork.id, tombArt.id, { maxBytes: 100 })).bytes), 'cannot cross')

    await runtime.plugins.disable('p:attach-real')
    for (const staleCall of [
      () => realHost.searchConversations('shared_search_needle'), () => realHost.listArtifacts(conv.id),
      () => realHost.createArtifact(conv.id, { name: 'late.txt', bytes: enc('x') }), () => realHost.readArtifact(conv.id, textMeta.id),
      () => realChannel.resetConversation(conv.id), () => realHost.resetConversationGuarded(conv.id),
      () => realChannel.compactConversation(conv.id), () => realHost.compactConversationGuarded(conv.id),
    ]) await rejectsCode(async () => staleCall(), 'plugin_context_expired', 409)
  })

  test('ctx.host.openTunnel({ host, port }) and nodeIpc.listNodes() + typed onEvent/emitEvent: real runtime', async (t) => {
    const { runtime, dir: rtDir } = await openTestRuntimeCtx(t, { prefix: 'helmx-host-tunnel-nodes-', buildProvider: createPluginBuildProvider() })
    const tcp = net.createServer((socket) => { socket.on('data', (chunk) => socket.end(chunk)) })
    await new Promise<void>((resolve) => tcp.listen(0, '127.0.0.1', resolve))
    t.onTestFinished(() => new Promise<void>((resolve) => tcp.close(() => resolve())))
    const port = (tcp.address() as net.AddressInfo).port
    const issued = await runtime.nodes.issueNodeToken('node-gpu')
    assert.ok(issued.token.length > 0)

    let realHost!: HelmxHostApi
    const deletedIds: number[] = []
    const notifications: string[] = []
    await runtime.plugins.register(makeTestPlugin('p:nodes-events', (ctx) => {
      realHost = ctx.host
      ctx.host.onEvent('conversation.deleted', (ev) => { deletedIds.push(ev.conversationId) })
      ctx.host.onEvent('notification', (ev) => { notifications.push(`${ev.level}:${ev.title}`) })
    }), { enabled: true })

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
    await waitFor(() => runtime.plugins.activeTaskCount('p:nodes-events') === 0)

    assert.equal(typeof realHost.nodeIpc.listNodes, 'function')
    const nodes = realHost.nodeIpc.listNodes!()
    assert.deepEqual(nodes.map((n) => ({ id: n.id, kind: n.kind, online: n.online })), [
      { id: 'local', kind: 'local', online: true }, { id: 'node-gpu', kind: 'byom', online: false },
    ])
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
    await rejectsCode(async () => realHost.openTunnel('local', { host: '127.0.0.1', port }), 'plugin_context_expired', 409)
  })
})
