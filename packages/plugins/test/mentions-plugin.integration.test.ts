/**
 * builtin:mentions end-to-end integration tests (`createHelmx` + real `startHub` + real `runCli`):
 * - 4 `@` composer.completer specs & public idempotent action manifests;
 * - HTTP & CLI `list_mentionable`, `list_workspace_files`, `list_conversations`, `list_artifacts`;
 * - Subagent delegation chain (`subagent({ agentType: 'reviewer' })` -> real child conv & catalog isolation);
 * - ContextResolver E2E for `artifact:*` (1 MiB hard cap, stale size inflation, missing file, cross-conv 404) & `profile:*`,
 *   plus plugin disable cleanup.
 */
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, test } from 'vitest'
import { fauxAssistantMessage, type FauxResponseStep } from '@earendil-works/pi-ai/providers/faux'
import { CORE_CONVERSATION_REF_PROVIDER, CORE_WORKSPACE_REF_PROVIDER, HelmxError, type ContextReference } from '@helmx/protocol'
import { startHub } from '@helmx/hub-http'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { disableMemoryDreamSchedule } from '@helmx/test-kit'
import { createHelmx } from '../../hub/src/app.js'
import { runCli } from '../../cli/src/index.js'
import { ARTIFACT_MAX_RESOLVE_READ_BYTES } from '../src/mentions.js'
import { cleanupDir, fauxToolMsg, makeFauxProvider, makeTempDir, type FauxProviderHandle } from './helpers/plugin-test-env.js'

const REVIEWER_SIGN = 'REVIEWER-SIGN-c6d9f2'
const TESTER_SIGN = 'TESTER-SIGN-a41f77'
const ORPHAN_SIGN = 'ORPHAN-SIGN-88ab03'

interface CapturedRequest { systemSections: string[]; userTexts: string[] }
interface MentionItem { id: string; label: string; insertText: string; hint?: unknown; icon?: unknown; reference?: ContextReference }

let env!: {
  dataDir: string; faux: FauxProviderHandle; app: Awaited<ReturnType<typeof createHelmx>>
  hub: Awaited<ReturnType<typeof startHub>>; token: string
  requests: CapturedRequest[]; rootId: number; secondConvId: number
  scriptedStep: (make: () => ReturnType<typeof fauxAssistantMessage>) => FauxResponseStep
  callAction: (actionId: string, body: unknown) => Promise<{ status: number; body: string }>
  runCli: (argv: string[], extraEnv?: NodeJS.ProcessEnv) => Promise<{ code: number; out: string; err: string }>
}

beforeAll(async () => {
  const dataDir = await makeTempDir('helmx-profile-collab-')
  const faux = makeFauxProvider()
  const app = await createHelmx({ buildProvider: createPluginBuildProvider(), dataDir, cwd: dataDir, model: 'faux/faux-1', providers: [faux.provider] })
  await disableMemoryDreamSchedule(app.kernel)
  await app.kernel.plugins.setConfig('builtin:title', { autoTitle: false })
  const { kernel } = app
  await kernel.profiles.save({ id: 'reviewer', name: '代码审查员', system: `# 代码审查员\n\n负责审查代码变更。${REVIEWER_SIGN}\n` })
  await kernel.profiles.save({ id: 'tester', name: '测试验证员', system: `# 测试验证员\n\n负责运行测试。${TESTER_SIGN}\n` })
  await kernel.profiles.save({ id: 'orphan-worker', name: '孤儿托管', managedByPlugin: 'community:reporter', system: `# 孤儿\n\n未启用插件托管。${ORPHAN_SIGN}\n` })
  const rootId = kernel.conversations.listConversations().find((c) => c.profileId === 'assistant' && c.parentConversationId === undefined)!.id
  const secondConvId = (await kernel.conversations.createConversation({ title: '冲突校验会话', profileId: 'assistant' })).id

  const hub = await startHub({ kernel: kernel as never, port: 0 })
  const setup = await fetch(`${hub.url}/api/auth/setup`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: '点名协作集成密码十位' }) })
  assert.equal(setup.status, 200)
  const token = (JSON.parse(await setup.text()) as { token: string }).token

  const requests: CapturedRequest[] = []
  const scriptedStep = (make: () => ReturnType<typeof fauxAssistantMessage>): FauxResponseStep => (ctx) => {
    const msgs = ctx.messages as unknown as Array<{ role: string; content: unknown; sections?: Record<string, string> }>
    requests.push({
      systemSections: msgs.filter((m) => m.role === 'system').flatMap((m) => Object.values(m.sections ?? {})),
      userTexts: msgs.filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))),
    })
    return make()
  }
  env = {
    dataDir, faux, app, hub, token, requests, rootId, secondConvId, scriptedStep,
    async callAction(actionId, body) {
      const res = await fetch(`${hub.url}/api/actions/${encodeURIComponent('builtin:mentions')}/${encodeURIComponent(actionId)}`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
      })
      return { status: res.status, body: await res.text() }
    },
    async runCli(argv, extraEnv = {}) {
      let out = ''; let err = ''
      const code = await runCli(argv, {
        env: { HELMX_HUB_URL: hub.url, HELMX_DATA_DIR: dataDir, HELMX_TOKEN: token, PATH: process.env.PATH, ...extraEnv },
        stdout: (t) => (out += t), stderr: (t) => (err += t),
      })
      return { code, out, err }
    },
  }
})

afterAll(async () => {
  await env?.hub.close().catch(() => {})
  await env?.app.close().catch(() => {})
  if (env?.dataDir) await cleanupDir(env.dataDir)
})

function parseItems(raw: string): MentionItem[] {
  const items = (JSON.parse(raw) as { items: MentionItem[] }).items
  assert.ok(Array.isArray(items))
  return items
}

test('协作1-3: completer specs, HTTP & CLI list_mentionable (filter, readonly, context precedence, standby, validation)', async () => {
  const { kernel } = env.app
  const host = kernel.plugins!
  const completers = host.listUi().filter((u) => u.pluginId === 'builtin:mentions' && u.surface === 'composer.completer')
  assert.equal(completers.length, 4)
  const byId = new Map(completers.map((c) => [String((c.spec as { id?: unknown }).id), c.spec as Record<string, unknown>]))
  for (const [id, actionId, priority] of [['role-mentions', 'list_mentionable', 100], ['workspace-files', 'list_workspace_files', 60], ['artifact-mentions', 'list_artifacts', 50], ['conversation-at-mentions', 'list_conversations', 40]] as const) {
    assert.deepEqual({ trigger: byId.get(id)?.['trigger'], priority: byId.get(id)?.['priority'], actionId: (byId.get(id)?.['source'] as { actionId?: string })?.actionId }, { trigger: '@', priority, actionId })
    const m = host.listActions().find((a) => a.pluginId === 'builtin:mentions' && a.id === actionId)!
    assert.ok(m.idempotent && m.visibility === 'public')
  }

  // HTTP list_mentionable
  const convBefore = kernel.conversations.listConversations().length
  const callsBefore = env.faux.state.callCount
  const rev = await env.callAction('list_mentionable', { input: { query: 'review', conversationId: env.rootId } })
  assert.equal(rev.status, 200)
  const revItems = parseItems(rev.body)
  assert.ok(revItems.length === 1 && revItems[0]!.id === 'reviewer' && revItems[0]!.insertText === '' && revItems[0]!.reference?.target === 'agent:reviewer')
  assert.equal(parseItems((await env.callAction('list_mentionable', { input: { query: 'test', conversationId: env.rootId } })).body)[0]!.id, 'tester')
  assert.equal(kernel.conversations.listConversations().length, convBefore)
  assert.equal(env.faux.state.callCount, callsBefore)

  assert.equal((await env.callAction('list_mentionable', { input: { query: 'review', conversationId: 999999 } })).status, 404)
  assert.equal((await env.callAction('list_mentionable', { input: { query: 'review', conversationId: env.rootId }, conversationId: env.secondConvId })).status, 200)
  assert.equal((await env.callAction('list_mentionable', { input: { query: 42, conversationId: env.rootId } })).status, 400)
  assert.deepEqual(parseItems((await env.callAction('list_mentionable', { input: { query: 'review', profileId: 'assistant' } })).body).map((i) => i.id), ['reviewer'])
  assert.equal((await env.callAction('list_mentionable', { input: { query: '', profileId: 'ghost' } })).status, 404)

  // CLI list_mentionable
  const cliCur = await env.runCli(['mentions', 'list_mentionable', '--query', 'review', '--current', '--json'], { HELMX_CONVERSATION_ID: String(env.rootId) })
  assert.ok(cliCur.code === 0 && parseItems(cliCur.out)[0]!.id === 'reviewer')
  const cliBroad = await env.runCli(['mentions', 'list_mentionable', '--json', '--input', JSON.stringify({ query: '', conversationId: env.rootId })])
  assert.deepEqual(parseItems(cliBroad.out).map((i) => i.id).sort(), ['notes', 'reviewer', 'tester'])
  assert.notEqual((await env.runCli(['mentions', 'list_mentionable', '--query', 'review', '--json'])).code, 0)
  const cliCtxWins = await env.runCli(['mentions', 'list_mentionable', '--current', '--json', '--input', JSON.stringify({ query: 'review', conversationId: env.secondConvId })], { HELMX_CONVERSATION_ID: String(env.rootId) })
  assert.ok(cliCtxWins.code === 0 && parseItems(cliCtxWins.out)[0]!.id === 'reviewer')
})

test('协作4 & 9: subagent delegation chain + profile:<id> ContextReference injection', async () => {
  const { kernel } = env.app
  env.requests.length = 0
  env.faux.setResponses([
    env.scriptedStep(() => fauxToolMsg('subagent', { agentType: 'reviewer', prompt: '审查', background: false })),
    env.scriptedStep(() => fauxAssistantMessage('审查完成：REVIEWER-OK')),
    env.scriptedStep(() => fauxAssistantMessage('主会话总结完成')),
  ])
  await kernel.conversations.submitInput(env.rootId, '让 @reviewer 审查')
  await kernel.conversations.waitForIdle(env.rootId)

  const children = kernel.conversations.listConversations().filter((c) => c.parentConversationId === env.rootId)
  assert.ok(children.length === 1 && children[0]!.profileId === 'reviewer' && !!children[0]!.parentToolCallId)
  assert.equal(env.requests.length, 3)
  const childReq = env.requests.find((r) => r.systemSections.some((s) => s.startsWith('# 代码审查员')))!
  assert.ok(childReq.systemSections.every((s) => !s.includes('<available_profiles>') && !s.includes('@reviewer')))
  const parentCat = env.requests.at(-1)!.systemSections.find((s) => s.includes('<available_profiles>'))!
  assert.ok(parentCat.includes('@reviewer') && parentCat.includes(REVIEWER_SIGN) && !parentCat.includes(ORPHAN_SIGN) && !parentCat.includes('@assistant'))

  const linked = { provider: 'builtin:mentions', id: 'profile:reviewer', label: '@reviewer', icon: 'bot', target: 'agent:reviewer' }
  await kernel.plugins.invokeAction('core:profiles', 'create', { id: 'resource-reader', resources: [
    { id: 'review', name: 'Review', kind: 'reference', reference: linked },
  ] })
  const page = await kernel.plugins.invokeAction('core:profiles', 'read_resource', { id: 'resource-reader', resourceId: 'review' },
    { conversationId: env.rootId }) as { content: string }
  assert.match(page.content, /Linked role: @reviewer/)
  assert.doesNotMatch(page.content, /Explicitly Mentioned|explicitly selected|Directive|collaboration_dispatch|agentType/)
  await kernel.plugins.invokeAction('core:profiles', 'delete', { id: 'resource-reader' })

  // Explicit profile:<id> ContextReference injection + missing profile 404
  env.faux.setResponses([env.scriptedStep(() => fauxAssistantMessage('已按显式点名处理'))])
  await kernel.conversations.submitInput(env.rootId, '帮我审查并发安全', {
    references: [linked],
  })
  await kernel.conversations.waitForIdle(env.rootId)
  const prompt = env.requests.at(-1)!.userTexts.at(-1) ?? ''
  assert.ok(prompt.includes('provider="builtin:mentions" id="profile:reviewer"') && prompt.includes('Explicitly Mentioned Role: @reviewer') && prompt.includes('agentType="reviewer"'))
  await assert.rejects(() => kernel.conversations.submitInput(env.rootId, '缺失', { references: [{ provider: 'builtin:mentions', id: 'profile:nonexistent', label: '@x' }] }), (e: unknown) => e instanceof HelmxError && e.code === 'not_found' && e.status === 404)
})

test('协作5-7: list_workspace_files, list_conversations, list_artifacts, 1 MiB ContextResolver hard cap, and disable cleanup', async (t) => {
  const { kernel } = env.app
  const wsDir = await makeTempDir('helmx-mentions-int-ws-')
  t.onTestFinished(() => cleanupDir(wsDir))
  for (const d of ['src/mentions', 'docs', 'node_modules/dep', '.git', 'dist']) mkdirSync(join(wsDir, d), { recursive: true })
  writeFileSync(join(wsDir, 'README.md'), '# W\n'); writeFileSync(join(wsDir, 'src/mentions.ts'), 'export {}\n')
  writeFileSync(join(wsDir, 'src/mentions/catalog.ts'), 'export {}\n'); writeFileSync(join(wsDir, 'docs/notes.txt'), 'n\n')
  writeFileSync(join(wsDir, 'node_modules/dep/i.js'), ''); writeFileSync(join(wsDir, '.git/HEAD'), '')

  const wsConv = await kernel.conversations.createConversation({ title: '工作区补全', profileId: 'assistant', cwd: wsDir })
  await kernel.profiles.save({ id: 'ws-empty', name: 'Empty' })
  await kernel.profiles.save({ id: 'ws-bound', name: 'Bound', cwd: wsDir })
  await kernel.profiles.save({ id: 'ws-offline', name: 'Offline', nodeId: 'remote-offline', cwd: '/srv' })

  const listedWs = await env.callAction('list_workspace_files', { input: { query: '' }, conversationId: wsConv.id })
  assert.deepEqual(parseItems(listedWs.body).map((i) => i.id), ['README.md', 'docs/notes.txt', 'src/mentions.ts', 'src/mentions/catalog.ts'])
  assert.equal(parseItems(listedWs.body)[0]!.reference?.provider, CORE_WORKSPACE_REF_PROVIDER)
  assert.deepEqual(parseItems((await env.callAction('list_workspace_files', { input: { profileId: 'ws-empty' } })).body), [])
  assert.deepEqual(parseItems((await env.callAction('list_workspace_files', { input: { profileId: 'ws-bound', query: 'readme' } })).body).map((i) => i.id), ['README.md'])
  assert.equal((await env.callAction('list_workspace_files', { input: { profileId: 'ws-offline' } })).status, 409)
  assert.equal((await env.callAction('list_workspace_files', { input: {} })).status, 400)
  const cliWs = await env.runCli(['mentions', 'list_workspace_files', '--current', '--query', 'mentions', '--json'], { HELMX_CONVERSATION_ID: String(wsConv.id) })
  assert.deepEqual(parseItems(cliWs.out).map((i) => i.id), ['src/mentions.ts', 'src/mentions/catalog.ts'])

  // list_conversations & list_artifacts + secret redaction + ContextResolver E2E + 1 MiB hard cap
  const secret = 'INTEGRATION-SECRET-5501'
  kernel.stash.addRedaction(secret)
  const txtArt = await kernel.conversations.createArtifact(env.rootId, { name: `summary-${secret}.md`, mimeType: 'text/markdown', bytes: Buffer.from(`# Sum\nsecret=${secret}\n`, 'utf8') })
  const pngArt = await kernel.conversations.createArtifact(env.rootId, { name: 'chart.png', mimeType: 'image/png', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) })
  const exactArt = await kernel.conversations.createArtifact(env.rootId, { name: 'exact-1mib.txt', mimeType: 'text/plain', bytes: Buffer.alloc(ARTIFACT_MAX_RESOLVE_READ_BYTES, 0x78) })
  const staleTxt = await kernel.conversations.createArtifact(env.rootId, { name: 'stale.log', mimeType: 'text/plain', bytes: Buffer.from('small') })
  const staleBin = await kernel.conversations.createArtifact(env.rootId, { name: 'stale.bin', mimeType: 'application/octet-stream', bytes: Buffer.from('bin') })
  const vanished = await kernel.conversations.createArtifact(env.rootId, { name: 'vanished.txt', mimeType: 'text/plain', bytes: Buffer.from('bye') })
  const otherArt = await kernel.conversations.createArtifact(env.secondConvId, { name: 'other.txt', mimeType: 'text/plain', bytes: Buffer.from('other') })

  const inflated = ARTIFACT_MAX_RESOLVE_READ_BYTES + 64
  writeFileSync(join(env.dataDir, staleTxt.path), Buffer.alloc(inflated, 0x79))
  writeFileSync(join(env.dataDir, staleBin.path), Buffer.alloc(inflated, 0x7a))
  rmSync(join(env.dataDir, vanished.path))

  const atConv = parseItems((await env.callAction('list_conversations', { input: { query: `@${env.secondConvId}` }, conversationId: env.rootId })).body)
  const hitConv = atConv.find((i) => i.id === String(env.secondConvId))
  assert.ok(hitConv && hitConv.reference?.provider === CORE_CONVERSATION_REF_PROVIDER)

  const artItems = parseItems((await env.callAction('list_artifacts', { input: { query: '', conversationId: env.secondConvId }, conversationId: env.rootId })).body)
  assert.ok(!artItems.some((i) => i.id === otherArt.id) && artItems.find((i) => i.id === txtArt.id)!.label === 'summary-[REDACTED].md')
  const cliArts = await env.runCli(['mentions', 'list_artifacts', '--current', '--query', 'chart', '--json'], { HELMX_CONVERSATION_ID: String(env.rootId) })
  assert.deepEqual(parseItems(cliArts.out).map((i) => i.id), [pngArt.id])

  const observed: Array<{ id: string; maxBytes?: number; returned?: number }> = []
  const origRead = kernel.artifacts.readBufferForMetadata.bind(kernel.artifacts)
  kernel.artifacts.readBufferForMetadata = async (meta, opts) => {
    const e: { id: string; maxBytes?: number; returned?: number } = { id: meta.id, ...(opts?.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}) }
    observed.push(e)
    const b = await origRead(meta, opts)
    e.returned = b.byteLength
    return b
  }
  try {
    env.faux.setResponses([env.scriptedStep(() => fauxAssistantMessage('ok'))])
    await kernel.conversations.submitInput(env.rootId, '核对产物', {
      references: [txtArt, pngArt, exactArt, staleTxt, staleBin].map((a) => ({ provider: 'builtin:mentions', id: `artifact:${a.id}`, label: a.name, target: `artifact:${a.id}` })),
    })
    await kernel.conversations.waitForIdle(env.rootId)
    const up = env.requests.at(-1)!.userTexts.at(-1) ?? ''
    assert.ok(up.includes('secret=[REDACTED]') && !up.includes(secret) && up.includes('Binary Artifact: chart.png') && up.includes(`Truncated from ${ARTIFACT_MAX_RESOLVE_READ_BYTES} bytes`) && up.includes('Oversized Text Artifact: stale.log') && up.includes('Oversized Artifact: stale.bin'))
    assert.equal(observed.find((o) => o.id === exactArt.id)?.returned, ARTIFACT_MAX_RESOLVE_READ_BYTES)
    assert.equal(observed.find((o) => o.id === staleTxt.id)?.returned, undefined)

    await assert.rejects(() => kernel.conversations.submitInput(env.rootId, '缺失', { references: [{ provider: 'builtin:mentions', id: `artifact:${vanished.id}`, label: vanished.name }] }), (e: unknown) => e instanceof HelmxError && e.code === 'artifact_file_missing' && e.status === 404)
    const beforeCross = observed.length
    await assert.rejects(() => kernel.conversations.submitInput(env.rootId, '越界', { references: [{ provider: 'builtin:mentions', id: `artifact:${otherArt.id}`, label: otherArt.name }] }), (e: unknown) => e instanceof HelmxError && e.code === 'not_found' && e.status === 404)
    assert.equal(observed.length, beforeCross)
  } finally {
    kernel.artifacts.readBufferForMetadata = origRead
  }

  // Disable builtin:mentions cleans UI/actions/resolver immediately
  await kernel.plugins!.disable('builtin:mentions')
  assert.deepEqual(kernel.plugins!.listUi().filter((u) => u.pluginId === 'builtin:mentions'), [])
  assert.deepEqual(kernel.plugins!.listActions().filter((a) => a.pluginId === 'builtin:mentions'), [])
  await assert.rejects(() => kernel.conversations.submitInput(env.rootId, '停用后', { references: [{ provider: 'builtin:mentions', id: 'profile:reviewer', label: '@reviewer' }] }), (e: unknown) => e instanceof HelmxError && e.code === 'reference_provider_unavailable' && e.status === 404)
  await kernel.plugins!.enable('builtin:mentions')
})
