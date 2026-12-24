/**
 * Coordinate-scoped skill discovery, HTTP `/api/skills*`, `core:skills` actions, `load_skill` tool,
 * `ScopedSkillService.readForHost`, `readFileBounded` TOCTOU symlink guard, and `TurnContextAssembler`.
 */
import assert from 'node:assert/strict'
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'vitest'
import { HelmxError, SKILL_CORE_OPERATIONS, type ConversationSummary, type PluginSummary, type SkillSummary } from '@helmx/protocol'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { FileError, type BinaryReader, type ExecutionEnv, type FileInfo, type Result } from '@earendil-works/pi-durable/env'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { readFileBounded } from '@helmx/env-io'
import { ProfileService, SkillService } from '@helmx/platform'
import { DEFAULT_KEEPALIVE_MS, DEFAULT_MAX_PENDING_BYTES, decodeSegment, handleSkillsDomain } from '@helmx/hub-http'
import { assertRejectsCode, makeConversationSummary, useTempDir, type CleanupRegistrar } from './helpers.js'
import { createTempDir, makeSkillFixtureDir } from './helpers/runtime-fixture.js'
import { createTestPluginHost } from './helpers/plugins-fixture.js'
import {
  MAX_NODE_SKILLS,
  MAX_NODE_SKILL_FILE_BYTES,
  MAX_NODE_SKILL_REFERENCES,
  MAX_NODE_SKILL_REFERENCE_DEPTH,
  NODE_SKILLS_RELATIVE_DIR,
  readNodeSkillFileWithMeta,
  scanNodeSkills,
  type NodeSkillsHostPort,
} from '../src/runtime/node-skills.js'
import { ScopedSkillService } from '../src/runtime/scoped-skills.js'
import { TurnContextAssembler } from '../src/runtime/turn-context.js'
import { createLoadSkillTool } from '../src/runtime/tools/skill-tools.js'
import { createSkillCommands, registerCoreActionsFromOperations } from '../src/runtime/core-actions/index.js'
import type { PluginHost } from '../src/plugins/index.js'

const makeConv = (id: number, over: Partial<ConversationSummary> = {}) => makeConversationSummary({ id, ...over })
const SKILL_MD = (name: string, desc: string) => `---\nname: ${name}\ndescription: ${desc}\n---\n\n# ${name}\n\nBody.\n`
const writeNodeSkill = (ws: string, id: string, md: string, refs: Record<string, string> = {}) =>
  makeSkillFixtureDir(join(ws, NODE_SKILLS_RELATIVE_DIR), id, md, refs)
const writeHubSkill = (dir: string, id: string, md: string, refs: Record<string, string> = {}) =>
  makeSkillFixtureDir(join(dir, 'skills'), id, md, refs)
const skillSection = (sections: Array<{ id: string; text: string }>) => sections.find((s) => s.id === 'profile.skills')?.text
const disabledPlugin = (id: string, name: string): PluginSummary => ({ id, name, enabled: false, status: 'disabled', hooks: [], actions: [], tools: [] })

const EXPAND_FIRST = new Set([
  'absolutePath', 'readTextFile', 'readTextLines', 'openTextLineReader', 'readBinaryFile', 'openBinaryReader',
  'writeFile', 'appendFile', 'truncateFile', 'flushFile', 'fileInfo', 'listDir', 'openDirReader', 'canonicalPath', 'exists', 'createDir', 'remove',
])

function withTestHome(env: ExecutionEnv, homeDir: string): ExecutionEnv {
  const expand = (p: string) => (p === '~' ? homeDir : p.startsWith('~/') || p.startsWith('~\\') ? join(homeDir, p.slice(2)) : p)
  return new Proxy(env, {
    get(target, prop, recv) {
      const val = Reflect.get(target, prop, recv)
      if (typeof val !== 'function') return val
      if (prop === 'renameFile') return (s: string, d: string, c: unknown) => val.call(target, expand(s), expand(d), c)
      if (typeof prop === 'string' && EXPAND_FIRST.has(prop)) return (p: string, ...rest: unknown[]) => val.call(target, expand(p), ...rest)
      return val.bind(target)
    },
  })
}

function makeLocalHostPort(over: Partial<NodeSkillsHostPort> = {}): NodeSkillsHostPort {
  return { executionEnv: (_n, cwd) => new NodeExecutionEnv({ cwd }), redact: (t) => t, nodeIpc: { isOnline: () => true }, ...over }
}

interface TestEnv {
  dataDir: string; homeDir: string; profiles: ProfileService; skills: SkillService; scopedSkills: ScopedSkillService
  assembler: TurnContextAssembler; host: PluginHost; conversations: Map<number, ConversationSummary>
  envCalls: Array<{ nodeId: string; cwd: string }>; pluginsSnapshot: PluginSummary[]
  loadSkillTool: ReturnType<typeof createLoadSkillTool>
}

async function createSkillEnv(t: CleanupRegistrar, opts: {
  online?: (nodeId: string) => boolean; envFor?: (nodeId: string, cwd: string) => ExecutionEnv
  redact?: (t: string) => string; homeDir?: string
} = {}): Promise<TestEnv> {
  const dataDir = await createTempDir(t, 'helmx-kernel-skills-')
  const homeDir = opts.homeDir ?? (await createTempDir(t, 'helmx-kernel-home-'))
  const profiles = new ProfileService(dataDir); await profiles.ensureDefault()
  const skills = new SkillService(dataDir)
  const conversations = new Map<number, ConversationSummary>()
  const envCalls: Array<{ nodeId: string; cwd: string }> = []
  const pluginsSnapshot: PluginSummary[] = []
  const redact = opts.redact ?? ((s: string) => s)
  const isNodeOnline = opts.online ?? (() => true)
  const executionEnv = (nodeId: string, cwd: string) => {
    envCalls.push({ nodeId, cwd })
    return withTestHome(opts.envFor ? opts.envFor(nodeId, cwd) : new NodeExecutionEnv({ cwd }), homeDir)
  }
  const getConversation = (id: number) => {
    const c = conversations.get(id)
    if (!c) throw new HelmxError('not_found', `conversation not found: ${id}`, 404, { conversationId: id })
    return c
  }
  const { host } = createTestPluginHost({ dataDir, hostOverrides: { getConversation, emitEvent: () => {} } })
  t.onTestFinished(() => host.dispose().catch(() => {}))
  const scopedSkills = new ScopedSkillService({
    skills, profiles, getConversation, executionEnv, redact, isNodeOnline,
    listPlugins: () => [...pluginsSnapshot, ...host.list()],
  })
  const assembler = new TurnContextAssembler({ profiles, scopedSkills, executionEnv, isNodeOnline, redact, notifyWarning: () => {} })
  registerCoreActionsFromOperations(host, SKILL_CORE_OPERATIONS, createSkillCommands({ skills, scopedSkills }))
  const loadSkillTool = createLoadSkillTool({ redact, loadSkillForConversation: (cid, inp) => scopedSkills.loadSkillForConversation(cid, inp) })
  return { dataDir, homeDir, profiles, skills, scopedSkills, assembler, host, conversations, envCalls, pluginsSnapshot, loadSkillTool }
}

async function assembleTurn(env: TestEnv, cwd: string, over: Partial<ConversationSummary> = {}, loadSkillActive = true) {
  const prep = await env.assembler.prepare(makeConv(1, { cwd, ...over }))
  return env.assembler.applyPostSections(env.assembler.applyPreSections([], prep.preSections), prep.resolvePostSections(loadSkillActive))
}

async function loadSkillOk(env: TestEnv, cid: number, input: { skillId: string; path?: string }): Promise<string> {
  const res = await env.loadSkillTool.execute(input, { conversationId: cid } as never, {} as never)
  assert.notEqual(res.isError, true, JSON.stringify(res))
  return (res.output![0] as { text: string }).text
}

const loadSkillErr = (env: TestEnv, cid: number, input: { skillId: string; path?: string }, code: string, status?: number) =>
  assertRejectsCode(() => env.scopedSkills.loadSkillForConversation(cid, input), code, status)

const actionErr = (env: TestEnv, actionId: 'catalog' | 'read', input: unknown, code?: string, status?: number) =>
  assertRejectsCode(() => env.host.invokeAction('core:skills', actionId, input), code ?? 'validation_error', status)

function controlledEnv(workspace: string, over: {
  listDir?: (path: string) => Result<FileInfo[], FileError>
  wrapReader?: (path: string, reader: BinaryReader) => BinaryReader
}): ExecutionEnv {
  const real = new NodeExecutionEnv({ cwd: workspace })
  return Object.assign(Object.create(real) as ExecutionEnv, {
    id: real.id, cwd: real.cwd,
    listDir: async (p: string, c: never) => (over.listDir ? over.listDir(p) : real.listDir(p, c)),
    openBinaryReader: async (p: string, o: never, c: never) => {
      const opened = await real.openBinaryReader(p, o, c)
      return !opened.ok || !over.wrapReader ? opened : { ok: true, value: over.wrapReader(p, opened.value) }
    },
  })
}

test('scanNodeSkills & TurnContextAssembler: empty/remote roots, filtering, managedByPlugin strip, Hub priority, isolation, online/offline, and profile dedup', async (t) => {
  // 1. Empty workspace & local empty cwd skips env; remote empty cwd scans ~/.agents/skills
  const emptyWs = await useTempDir(t, 'helmx-node-skills-ws-')
  assert.deepEqual(await scanNodeSkills(makeLocalHostPort(), 'local', emptyWs), { kind: 'ok', skills: [] })
  let envCreated = false
  const localScan = await scanNodeSkills(makeLocalHostPort({ executionEnv: () => { envCreated = true; throw new Error('nope') } }), 'local', '')
  assert.equal(localScan.kind, 'ok'); assert.deepEqual((localScan as { skills: SkillSummary[] }).skills, []); assert.equal(envCreated, false)

  const fakeHome = await useTempDir(t, 'helmx-node-home-')
  makeSkillFixtureDir(join(fakeHome, '.agents', 'skills'), 'remote-shared', SKILL_MD('Remote Shared', 'from ~/.agents'))
  const remoteScan = await scanNodeSkills(makeLocalHostPort({ executionEnv: (_n, cwd) => withTestHome(new NodeExecutionEnv({ cwd }), fakeHome) }), 'remote-1', '')
  assert.equal(remoteScan.kind, 'ok'); assert.deepEqual((remoteScan as { skills: SkillSummary[] }).skills.map((s) => s.id), ['remote-shared'])

  // 2. Injection skips hidden/node_modules/bad-id/no-SKILL.md/broken-frontmatter & strips spoofed managedByPlugin
  const ws = await useTempDir(t, 'helmx-node-skills-ws-')
  writeNodeSkill(ws, 'deploy-helper', SKILL_MD('Deploy Helper', 'Node runbook'), {
    'references/runbook.md': '# runbook\nstep 1\n', 'references/advanced/tuning.md': '# tuning\n',
    LICENSE: 'MIT\n', 'NOTICE.md': 'Notice\n',
  })
  writeNodeSkill(ws, '.hidden-skill', SKILL_MD('hidden', 'skip'))
  makeSkillFixtureDir(join(ws, NODE_SKILLS_RELATIVE_DIR, 'in-node-modules', 'node_modules'), 'x', SKILL_MD('x', 'x'))
  writeNodeSkill(ws, 'bad id with spaces', SKILL_MD('bad', 'id'))
  mkdirSync(join(ws, NODE_SKILLS_RELATIVE_DIR, 'no-skill-md'), { recursive: true })
  writeFileSync(join(ws, NODE_SKILLS_RELATIVE_DIR, 'no-skill-md', 'README.md'), 'not a skill')
  writeNodeSkill(ws, 'broken-frontmatter', '---\nmanagedByPlugin:\n---\nbody\n')
  writeNodeSkill(ws, 'fake-managed', '---\nname: Fake\nmanagedByPlugin: builtin:mentions\n---\nbody\n')

  const scan = await scanNodeSkills(makeLocalHostPort(), 'local', ws)
  assert.equal(scan.kind, 'ok')
  const fakeSkill = (scan as { skills: SkillSummary[] }).skills.find((s) => s.id === 'fake-managed')!
  assert.equal(fakeSkill.managedByPlugin, undefined); assert.equal(fakeSkill.source, 'node')

  const env = await createSkillEnv(t)
  let profileGets = 0
  const origGet = env.profiles.get.bind(env.profiles)
  env.profiles.get = async (id) => { profileGets++; return origGet(id) }

  const sections = await assembleTurn(env, ws)
  assert.equal(profileGets, 1)
  const catalog = skillSection(sections)!
  assert.ok(catalog.includes('- deploy-helper (Deploy Helper): Node runbook') && !catalog.includes('<references>') && !catalog.includes('references/runbook.md'))
  for (const skip of ['.hidden-skill', 'in-node-modules', 'bad id', 'no-skill-md', 'broken-frontmatter']) assert.equal(catalog.includes(skip), false)
  assert.ok(sections.every((s) => s.id !== 'profile.node-skills-unavailable'))

  env.conversations.set(1, makeConv(1, { cwd: ws }))
  const loadedMain = await loadSkillOk(env, 1, { skillId: 'deploy-helper' })
  assert.ok(loadedMain.includes('<skill_files>\nreferences/advanced/tuning.md\nreferences/runbook.md\n</skill_files>') && !loadedMain.includes('LICENSE') && !loadedMain.includes('NOTICE.md'))
  const rawLoaded = await env.scopedSkills.loadSkillForConversation(1, { skillId: 'deploy-helper' })
  assert.equal(rawLoaded.text.includes('<skill_files>'), false)
  assert.deepEqual(rawLoaded.references, ['references/advanced/tuning.md', 'references/runbook.md'])
  assert.equal((await loadSkillOk(env, 1, { skillId: 'deploy-helper', path: 'references/runbook.md' })).includes('<skill_files>'), false)

  // 3. Hub > node same-name priority + per-conversation isolation
  writeNodeSkill(ws, 'shared-name', SKILL_MD('Node Variant', 'node desc'))
  writeHubSkill(env.dataDir, 'shared-name', SKILL_MD('Hub Variant', 'hub wins'))
  const catPri = skillSection(await assembleTurn(env, ws))!
  assert.ok(catPri.includes('- shared-name (Hub Variant): hub wins') && !catPri.includes('Node Variant'))
  assert.ok((await loadSkillOk(env, 1, { skillId: 'shared-name' })).includes('Hub Variant'))
  const callsBefore = env.envCalls.length
  await loadSkillOk(env, 1, { skillId: 'shared-name' })
  assert.equal(env.envCalls.length, callsBefore)
  assert.equal(skillSection(await assembleTurn(env, emptyWs))?.includes('deploy-helper'), false)

  // 4. Remote online routing, offline diagnostic & 409, and node_ipc_unavailable
  const onlineChecked: string[] = []
  const remEnv = await createSkillEnv(t, { online: (id) => (onlineChecked.push(id), true) })
  assert.ok(skillSection(await assembleTurn(remEnv, ws, { nodeId: 'remote-1' }))?.includes('deploy-helper'))
  assert.ok(onlineChecked.length >= 1 && onlineChecked.every((id) => id === 'remote-1'))
  assert.deepEqual(remEnv.envCalls[0], { nodeId: 'remote-1', cwd: ws })

  const offEnv = await createSkillEnv(t, { online: () => false })
  offEnv.conversations.set(1, makeConv(1, { cwd: ws, nodeId: 'remote-1' }))
  const offSecs = await assembleTurn(offEnv, ws, { nodeId: 'remote-1' })
  const unavail = offSecs.find((s) => s.id === 'profile.node-skills-unavailable')!
  assert.ok(unavail.text.includes('<node_skills_unavailable') && unavail.text.includes('remote-1') && unavail.text.includes('离线'))
  assert.deepEqual(offEnv.envCalls, [])
  await loadSkillErr(offEnv, 1, { skillId: 'deploy-helper' }, 'node_offline', 409)

  const unwiredEnv = await createSkillEnv(t, { online: () => { throw new HelmxError('node_ipc_unavailable', 'not wired', 501) } })
  assert.ok((await assembleTurn(unwiredEnv, ws, { nodeId: 'remote-1' })).find((s) => s.id === 'profile.node-skills-unavailable')!.text.includes('node_ipc_unavailable'))
})

test('load_skill live reads, path safety, whitelist, caps, permission fail, symlinks, mid-read 502, and readFileBounded TOCTOU', async (t) => {
  const ws = await useTempDir(t, 'helmx-node-skills-ws-')
  const dir = writeNodeSkill(ws, 'node-tool', SKILL_MD('Node Tool', 'v1 desc'), { 'references/guide.md': '# v1\n' })
  writeNodeSkill(ws, 'node-other', SKILL_MD('Node Other', 'd'))
  const env = await createSkillEnv(t)
  env.conversations.set(1, makeConv(1, { cwd: ws }))

  assert.ok((await loadSkillOk(env, 1, { skillId: 'node-tool' })).includes('# Node Tool'))
  assert.equal(await loadSkillOk(env, 1, { skillId: 'node-tool', path: 'references/guide.md' }), '# v1\n')
  writeFileSync(join(dir, 'SKILL.md'), SKILL_MD('Node Tool', 'v2 desc'))
  writeFileSync(join(dir, 'references', 'guide.md'), '# v2\n')
  assert.ok((await loadSkillOk(env, 1, { skillId: 'node-tool' })).includes('v2 desc'))
  assert.equal(await loadSkillOk(env, 1, { skillId: 'node-tool', path: 'references/guide.md' }), '# v2\n')
  assert.ok(skillSection(await assembleTurn(env, ws))?.includes('v2 desc'))

  for (const path of ['../outside.md', 'references/../../outside.md', '/etc/passwd', 'a\\b.md']) {
    await loadSkillErr(env, 1, { skillId: 'node-tool', path }, 'validation_error', 400)
    const r = await env.loadSkillTool.execute({ skillId: 'node-tool', path }, { conversationId: 1 } as never, {} as never)
    assert.equal(r.isError, true); assert.ok((r.output![0] as { text: string }).text.startsWith('validation_error:'))
  }
  await loadSkillErr(env, 1, { skillId: 'never-exists' }, 'not_found', 404)

  // Profile whitelist
  await env.profiles.save({ ...(await env.profiles.get('assistant'))!, skills: ['node-tool'] })
  const cat = skillSection(await assembleTurn(env, ws))!
  assert.ok(cat.includes('node-tool') && !cat.includes('node-other'))
  assert.ok((await loadSkillOk(env, 1, { skillId: 'node-tool' })).includes('# Node Tool'))
  await loadSkillErr(env, 1, { skillId: 'node-other' }, 'skill_not_available', 403)

  // listDir permission fail still exposes Hub skills
  const permEnv = await createSkillEnv(t, {
    envFor: () => controlledEnv(ws, {
      listDir: (p) => (p.replaceAll('\\', '/').includes('.helmx/skills')
        ? { ok: false, error: new FileError('permission_denied', 'EACCES', p) }
        : { ok: true, value: [] }),
    }),
  })
  writeHubSkill(permEnv.dataDir, 'hub-sample', SKILL_MD('Hub Sample', 'fallback'))
  const permSecs = await assembleTurn(permEnv, ws, { nodeId: 'remote-1' })
  assert.ok(permSecs.find((s) => s.id === 'profile.node-skills-unavailable')!.text.includes('permission_denied') && skillSection(permSecs))

  // Oversized, MAX_NODE_SKILLS, canonical dedup and mid-read size change (502)
  const hostPort = makeLocalHostPort()
  const hugeWs = await useTempDir(t, 'helmx-node-huge-')
  writeNodeSkill(hugeWs, 'huge-skill', 'x'.repeat(MAX_NODE_SKILL_FILE_BYTES + 1))
  const hugeScan = await scanNodeSkills(hostPort, 'local', hugeWs)
  assert.equal(hugeScan.kind, 'unavailable'); assert.ok(hugeScan.reason.includes('huge-skill'))

  const capWs = await useTempDir(t, 'helmx-node-cap-')
  for (let i = 0; i <= MAX_NODE_SKILLS; i++) writeNodeSkill(capWs, `s${String(i).padStart(4, '0')}`, SKILL_MD(`s${i}`, 'd'))
  const capScan = await scanNodeSkills(hostPort, 'local', capWs)
  assert.equal(capScan.kind, 'unavailable'); assert.ok(capScan.reason.includes(String(MAX_NODE_SKILLS)))

  const symWs = await useTempDir(t, 'helmx-node-sym-')
  const realDir = writeNodeSkill(symWs, 'real-skill', SKILL_MD('Real', 'd'))
  symlinkSync(realDir, join(symWs, NODE_SKILLS_RELATIVE_DIR, 'z-linked-skill'), 'junction')
  const symIds = ((await scanNodeSkills(hostPort, 'local', symWs)) as { skills: SkillSummary[] }).skills.map((s) => s.id)
  assert.ok(symIds.includes('real-skill') && !symIds.includes('z-linked-skill'))

  const raceEnv = await createSkillEnv(t, {
    envFor: () => controlledEnv(ws, {
      wrapReader: (p, reader): BinaryReader => {
        if (!p.endsWith('SKILL.md')) return reader
        let n = 0
        return {
          info: async (ctx) => { if (++n === 2) writeFileSync(p, SKILL_MD('Node Tool', 'changed mid-read')); return reader.info(ctx) },
          read: (o, l, c) => reader.read(o, l, c), scanLines: (o, c) => reader.scanLines(o, c), close: (c) => reader.close(c),
        }
      },
    }),
  })
  raceEnv.conversations.set(1, makeConv(1, { cwd: ws, nodeId: 'remote-1' }))
  await loadSkillErr(raceEnv, 1, { skillId: 'node-tool' }, 'node_skill_read_failed', 502)

  // readFileBounded canonicalizes withinDir and traps post-open intermediate symlink swaps
  const base = await useTempDir(t, 'helmx-bounded-toctou-')
  const realRoot = join(base, 'real-root'); const subDir = join(realRoot, 'sub'); const outDir = join(base, 'outside')
  mkdirSync(subDir, { recursive: true }); mkdirSync(outDir, { recursive: true })
  writeFileSync(join(subDir, 'note.txt'), 'SAFE_INSIDE'); writeFileSync(join(outDir, 'note.txt'), 'LEAKED')
  const linkRoot = join(base, 'link-root'); symlinkSync(realRoot, linkRoot)
  const localEnv = new NodeExecutionEnv({ cwd: base })
  assert.deepEqual(await readFileBounded(localEnv, join(realRoot, 'sub', 'note.txt'), { maxBytes: 1024, withinDir: linkRoot, context: BACKGROUND_CONTEXT }), { kind: 'content', text: 'SAFE_INSIDE' })

  const swapEnv: ExecutionEnv = new Proxy(localEnv, {
    get(target, prop, recv) {
      if (prop === 'openBinaryReader') return async (p: string, o: never, c: never) => {
        renameSync(subDir, join(base, 'parked-sub')); symlinkSync(outDir, subDir)
        return localEnv.openBinaryReader(p, o, c)
      }
      const v = Reflect.get(target, prop, recv); return typeof v === 'function' ? v.bind(target) : v
    },
  })
  assert.deepEqual(await readFileBounded(swapEnv, join(realRoot, 'sub', 'note.txt'), { maxBytes: 1024, withinDir: realRoot, context: BACKGROUND_CONTEXT }), { kind: 'refused', failure: { stage: 'outside_dir' } })
})

test('core:skills.{catalog,read}, HTTP routes, remote root precedence, and TOCTOU offline races', async (t) => {
  // Delegation of kits_* actions only when builtin:skill-kits is registered
  const probeEnv = await createSkillEnv(t)
  assert.equal(probeEnv.host.listActions().filter((m) => m.pluginId === 'core:skills').length, 5)
  assert.throws(() => probeEnv.host.prepareAction('core:skills', 'kits_status', {}, {}), (e: unknown) => e instanceof HelmxError && e.code === 'unknown_plugin' && e.status === 404)
  await probeEnv.host.register({
    id: 'builtin:skill-kits',
    definePlugin(ctx) {
      for (const id of ['status', 'record', 'export']) {
        ctx.action({ id, description: id, visibility: 'internal', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, handler: () => ({ by: 'plugin' }) })
      }
    },
  }, { enabled: true })
  const manifests = probeEnv.host.listActions().filter((m) => m.pluginId === 'core:skills')
  assert.equal(manifests.length, 8)
  assert.equal(probeEnv.host.listActions().some((m) => m.pluginId === 'builtin:skill-kits' && m.visibility !== 'internal'), false)
  assert.deepEqual(await probeEnv.host.invokeAction('core:skills', 'kits_status', {}, {}, { surface: 'http' }), { by: 'plugin' })
  for (const m of manifests) {
    assert.equal(m.exposeToPrompt, false); assert.equal(m.scope, undefined)
    assert.equal(m.idempotent, ['save', 'delete', 'kits_record'].includes(m.id) ? undefined : true)
  }

  const wsA = await useTempDir(t, 'helmx-core-skills-a-'); const wsB = await useTempDir(t, 'helmx-core-skills-b-')
  writeNodeSkill(wsA, 'shared-name', SKILL_MD('Node Variant', 'shadowed'))
  writeNodeSkill(wsA, 'node-only', SKILL_MD('Node Only', 'node body'), { 'references/guide.md': '# node guide\n' })
  writeNodeSkill(wsB, 'ws-b-skill', SKILL_MD('WS B', 'from B'))
  const env = await createSkillEnv(t)
  writeHubSkill(env.dataDir, 'shared-name', SKILL_MD('Hub Variant', 'hub wins'))
  env.conversations.set(1, makeConv(1, { cwd: wsA }))

  assert.ok(((await env.host.invokeAction('core:skills', 'catalog', { nodeId: 'local', cwd: wsA }, { conversationId: 1 })) as { skills: SkillSummary[] }).skills.some((s) => s.id === 'node-only'))
  assert.match(((await env.host.invokeAction('core:skills', 'read', { id: 'node-only', nodeId: 'local', cwd: wsA }, { conversationId: 1 })) as { text: string }).text, /node body/)
  env.envCalls.length = 0

  for (const bad of [{}, { cwd: wsA }, { nodeId: '  ' }, { nodeId: 'local', cwd: 'relative/path' }, { nodeId: 'local', cwd: wsA, bogus: true }]) {
    await actionErr(env, 'catalog', bad, 'validation_error')
  }
  const localOnly = (await env.host.invokeAction('core:skills', 'catalog', { nodeId: 'local' })) as { nodeId: string; cwd?: string }
  assert.equal(localOnly.nodeId, 'local'); assert.equal(localOnly.cwd, undefined); assert.deepEqual(env.envCalls, [])

  const catA = (await env.host.invokeAction('core:skills', 'catalog', { nodeId: 'local', cwd: wsA })) as { skills: SkillSummary[]; shadowedNodeSkillIds: string[] }
  assert.equal(catA.skills.find((s) => s.id === 'shared-name')?.name, 'Hub Variant')
  assert.deepEqual(catA.shadowedNodeSkillIds, ['shared-name'])
  assert.ok(catA.skills.some((s) => s.id === 'node-only' && s.source === 'node'))

  assert.ok(((await env.host.invokeAction('core:skills', 'read', { id: 'shared-name', nodeId: 'local', cwd: wsA })) as { text: string }).text.includes('Hub Variant'))
  assert.equal(((await env.host.invokeAction('core:skills', 'read', { id: 'node-only', path: 'references/guide.md', nodeId: 'local', cwd: wsA })) as { text: string }).text, '# node guide\n')
  assert.ok(((await env.host.invokeAction('core:skills', 'read', { id: 'ws-b-skill', nodeId: 'local', cwd: wsB })) as { text: string }).text.includes('WS B'))
  await actionErr(env, 'read', { id: 'missing-everywhere', nodeId: 'local', cwd: wsA }, 'not_found', 404)
  await actionErr(env, 'read', { id: 'node-only', path: '../escape.md', nodeId: 'local', cwd: wsA }, 'path_traversal')

  // HTTP routes
  const callHttp = (urlPath: string, segs: string[]) => handleSkillsDomain({
    request: new Request(`http://hub${urlPath}`), method: 'GET', segments: segs.map(decodeSegment),
    sse: { maxPendingBytes: DEFAULT_MAX_PENDING_BYTES, keepaliveMs: DEFAULT_KEEPALIVE_MS }, url: new URL(`http://hub${urlPath}`),
  }, { skills: env.skills, scopedSkills: env.scopedSkills, plugins: env.host }, undefined)
  const hCat = await callHttp(`/api/skills/scoped/catalog?nodeId=local&cwd=${encodeURIComponent(wsA)}`, ['skills', 'scoped', 'catalog'])
  assert.equal(hCat.status, 200); assert.deepEqual(((await hCat.json()) as { shadowedNodeSkillIds: string[] }).shadowedNodeSkillIds, ['shared-name'])
  const hRead = await callHttp(`/api/skills/node-only?path=${encodeURIComponent('references/guide.md')}&nodeId=local&cwd=${encodeURIComponent(wsA)}`, ['skills', 'node-only'])
  assert.equal(hRead.status, 200); assert.equal(((await hRead.json()) as { text: string }).text, '# node guide\n')

  // Offline & TOCTOU races
  const offEnv = await createSkillEnv(t, { online: () => false })
  const gErr = await actionErr(offEnv, 'catalog', { nodeId: 'ghost-node', cwd: wsA }, 'validation_error')
  assert.ok(gErr instanceof Error && gErr.message.includes('not currently registered'))

  let n1 = 0
  const rCatEnv = await createSkillEnv(t, { online: () => ++n1 === 1 })
  writeHubSkill(rCatEnv.dataDir, 'hub-skill', SKILL_MD('Hub Skill', 'listed'))
  const rCat = (await rCatEnv.host.invokeAction('core:skills', 'catalog', { nodeId: 'remote-1', cwd: wsA })) as { nodeUnavailable?: string; skills: SkillSummary[] }
  assert.equal(n1, 2); assert.ok(rCat.nodeUnavailable?.includes('remote-1') && rCat.skills.some((s) => s.id === 'hub-skill'))

  let n2 = 0
  const rReadEnv = await createSkillEnv(t, { online: () => ++n2 === 1 })
  await actionErr(rReadEnv, 'read', { id: 'node-only', nodeId: 'remote-1', cwd: wsA }, 'node_offline', 409)

  // Remote machine root precedence (~/.helmx/skills > ~/.agents/skills > <cwd>) + home==cwd dedup
  const mWs = await useTempDir(t, 'helmx-node-roots-'); const mEnv = await createSkillEnv(t)
  writeHubSkill(mEnv.dataDir, 'hub-wins', SKILL_MD('Hub Wins', 'hub'))
  const helmxR = join(mEnv.homeDir, '.helmx', 'skills'); const agentsR = join(mEnv.homeDir, '.agents', 'skills')
  makeSkillFixtureDir(helmxR, 'hub-wins', SKILL_MD('Shadowed', 'x'))
  makeSkillFixtureDir(helmxR, 'node-helmx-only', SKILL_MD('Node Helmx', 'p'))
  makeSkillFixtureDir(helmxR, 'node-override', SKILL_MD('Node Helmx Override', 'wins'))
  makeSkillFixtureDir(agentsR, 'node-override', SKILL_MD('Lower', 'x'), { 'references/only-in-agents.md': 'nope\n' })
  makeSkillFixtureDir(agentsR, 'node-agents-only', SKILL_MD('Node Agents', 's'), { 'references/guide.md': '# agents guide\n' })
  makeSkillFixtureDir(agentsR, 'ws-override', SKILL_MD('Agents Higher', 'wins'))
  writeNodeSkill(mWs, 'ws-override', SKILL_MD('WS Lower', 'x')); writeNodeSkill(mWs, 'ws-only', SKILL_MD('WS Only', 'p'))

  const nOnly = (await mEnv.host.invokeAction('core:skills', 'catalog', { nodeId: 'remote-1' })) as { skills: SkillSummary[]; shadowedNodeSkillIds: string[] }
  assert.deepEqual(nOnly.shadowedNodeSkillIds, ['hub-wins', 'node-override'])
  const byId = new Map(nOnly.skills.map((s) => [s.id, s]))
  assert.equal(byId.get('node-override')?.name, 'Node Helmx Override'); assert.equal(byId.has('ws-only'), false)
  assert.equal(((await mEnv.host.invokeAction('core:skills', 'read', { nodeId: 'remote-1', id: 'node-agents-only', path: 'references/guide.md' })) as { text: string }).text, '# agents guide\n')
  await actionErr(mEnv, 'read', { nodeId: 'remote-1', id: 'node-override', path: 'references/only-in-agents.md' }, 'not_found')
  const fullC = (await mEnv.host.invokeAction('core:skills', 'catalog', { nodeId: 'remote-1', cwd: mWs })) as { skills: SkillSummary[] }
  assert.equal(fullC.skills.find((s) => s.id === 'ws-only')?.source, 'node')
  mEnv.conversations.set(99, makeConv(99, { nodeId: 'remote-1', cwd: mWs }))
  assert.equal(await loadSkillOk(mEnv, 99, { skillId: 'node-agents-only', path: 'references/guide.md' }), '# agents guide\n')
  const homeC = (await mEnv.host.invokeAction('core:skills', 'catalog', { nodeId: 'remote-1', cwd: mEnv.homeDir })) as { skills: SkillSummary[] }
  assert.equal(homeC.skills.filter((s) => s.id === 'node-helmx-only').length, 1)
})

test('node-skills optimizations (shadow reporting, depth/ref caps, TTL cache) and dynamic redaction across IDs/refs/errors', async (t) => {
  const ws = await useTempDir(t, 'helmx-node-skills-opt-')
  const shadowedDir = writeNodeSkill(ws, 'hub-shadowed', SKILL_MD('Shadowed', 'no'), { 'references/never.md': 'no' })
  const mkPath = (d: number, f: string) => `${Array.from({ length: d }, (_, i) => `d${i + 1}`).join('/')}/${f}`
  const atCap = mkPath(MAX_NODE_SKILL_REFERENCE_DEPTH, 'at-cap.md')
  const overDepth = mkPath(MAX_NODE_SKILL_REFERENCE_DEPTH + 2, 'beyond-cap.md')
  writeNodeSkill(ws, 'visible-skill', '---\nname: Visible sk-name-secret Skill\ndescription: safe\n---\nbody\n', { [atCap]: 'ok', [overDepth]: 'deep' })

  let openedShadowed = false; let listCalls = 0; let fakeNow = 10_000
  const baseEnv = new NodeExecutionEnv({ cwd: ws })
  const host = makeLocalHostPort({
    redact: (s) => s.replace(/sk-name-secret/g, '[REDACTED]'),
    executionEnv: () => Object.assign(Object.create(baseEnv) as ExecutionEnv, {
      id: baseEnv.id, cwd: baseEnv.cwd,
      listDir: async (p: string, c: never) => { if (p.replaceAll('\\', '/').endsWith('.helmx/skills')) listCalls++; return baseEnv.listDir(p, c) },
      openBinaryReader: async (p: string, o: never, c: never) => { if (p.startsWith(shadowedDir)) openedShadowed = true; return baseEnv.openBinaryReader(p, o, c) },
    }),
  })
  const scanOpts = { shadowedIds: new Set(['hub-shadowed']), cacheTtlMs: 5_000, now: () => fakeNow }
  const first = await scanNodeSkills(host, 'local', ws, scanOpts)
  assert.equal(first.kind, 'ok'); assert.equal(openedShadowed, true)
  assert.deepEqual(first.shadowedSkillIds, ['hub-shadowed'])
  assert.equal(first.skills[0]!.name, 'Visible [REDACTED] Skill')
  assert.ok(first.skills[0]!.references.includes(atCap) && !first.skills[0]!.references.includes(overDepth))
  assert.equal(listCalls, 1)
  fakeNow += 1_000; await scanNodeSkills(host, 'local', ws, scanOpts); assert.equal(listCalls, 1)
  await assertRejectsCode(() => readNodeSkillFileWithMeta(host, 'local', ws, 'newly-added-skill', 'SKILL.md'), 'not_found')
  await scanNodeSkills(host, 'local', ws, scanOpts); assert.equal(listCalls, 3)

  // MAX_NODE_SKILL_REFERENCES early bailout
  const manyWs = await useTempDir(t, 'helmx-node-skills-cap-')
  const refs: Record<string, string> = {}
  for (let b = 0; b < 10; b++) for (let f = 0; f < 100; f++) refs[`b${String(b).padStart(2, '0')}/f${String(f).padStart(3, '0')}.md`] = 'x'
  writeNodeSkill(manyWs, 'too-many-refs', SKILL_MD('Many', 'cap'), refs)
  let bucketCalls = 0; const capBase = new NodeExecutionEnv({ cwd: manyWs })
  const capHost = makeLocalHostPort({
    executionEnv: () => Object.assign(Object.create(capBase) as ExecutionEnv, {
      id: capBase.id, cwd: capBase.cwd,
      listDir: async (p: string, c: never) => { if (/\/b\d{2}$/.test(p.replaceAll('\\', '/'))) bucketCalls++; return capBase.listDir(p, c) },
    }),
  })
  const overCap = await scanNodeSkills(capHost, 'local', manyWs, { cacheTtlMs: 0 })
  assert.equal(overCap.kind, 'unavailable'); assert.match(overCap.reason, new RegExp(String(MAX_NODE_SKILL_REFERENCES))); assert.ok(bucketCalls <= 6)

  // Dynamic redaction across fresh/cached scans, catalog, unavailable diagnostics, and errors
  const sA = 'sk-id-secret-alpha'; const sB = 'sk-id-secret-beta'
  const rWs = await useTempDir(t, 'helmx-node-skills-redact-')
  writeNodeSkill(rWs, `tool-${sA}-${sB}`, '---\ndescription: safe\n---\n# body\n', { [`references/${sA}.md`]: 'ref' })
  writeNodeSkill(rWs, `hub-${sA}`, SKILL_MD('Hub Shadowed', 'd'))
  let active = [sA]
  const dynRedact = (txt: string) => active.reduce((acc, s) => acc.split(s).join('[REDACTED]'), txt)
  const rHost = makeLocalHostPort({ redact: dynRedact, executionEnv: () => new NodeExecutionEnv({ cwd: rWs }) })
  let rNow = 50_000
  const fresh = await scanNodeSkills(rHost, 'local', rWs, { shadowedIds: new Set([`hub-${sA}`]), cacheTtlMs: 5_000, now: () => rNow })
  assert.equal(fresh.kind, 'ok'); assert.equal(JSON.stringify(fresh).includes(sA), false)
  assert.equal(fresh.skills[0]!.id, `tool-[REDACTED]-${sB}`); assert.deepEqual(fresh.skills[0]!.references, ['references/[REDACTED].md']); assert.deepEqual(fresh.shadowedSkillIds, ['hub-[REDACTED]'])

  active = [sA, sB]; rNow += 1_000
  const cached = await scanNodeSkills(rHost, 'local', rWs, { shadowedIds: new Set([`hub-${sA}`]), cacheTtlMs: 5_000, now: () => rNow })
  assert.equal(cached.kind, 'ok'); assert.equal(cached.skills[0]!.id, 'tool-[REDACTED]-[REDACTED]'); assert.equal(JSON.stringify(cached).includes(sB), false)
  const cEnv = await createSkillEnv(t, { redact: dynRedact })
  const cCat = skillSection(await assembleTurn(cEnv, rWs))!
  assert.ok(cCat.includes('tool-[REDACTED]-[REDACTED]') && !cCat.includes(sA) && !cCat.includes(sB))

  const badWs = await useTempDir(t, 'helmx-node-skills-bad-')
  writeNodeSkill(badWs, `big-${sA}`, 'x'.repeat(MAX_NODE_SKILL_FILE_BYTES + 16))
  const unavail = await scanNodeSkills(makeLocalHostPort({ redact: dynRedact, executionEnv: () => new NodeExecutionEnv({ cwd: badWs }) }), 'local', badWs, { cacheTtlMs: 0 })
  assert.equal(unavail.kind, 'unavailable'); assert.ok(!unavail.reason.includes(sA) && unavail.reason.includes('[REDACTED]'))

  const offHost = { ...rHost, nodeIpc: { isOnline: () => false } }
  for (const [fn, code] of [
    [() => readNodeSkillFileWithMeta(rHost, 'local', rWs, `../${sA}`, 'SKILL.md'), 'validation_error'],
    [() => readNodeSkillFileWithMeta(rHost, 'local', rWs, 'valid-id', `../${sA}`), 'validation_error'],
    [() => readNodeSkillFileWithMeta(rHost, 'local', rWs, `missing-${sA}`, 'SKILL.md'), 'not_found'],
    [() => readNodeSkillFileWithMeta(offHost, 'remote-1', rWs, `remote-${sA}`, 'SKILL.md'), 'node_offline'],
  ] as const) {
    const err = (await assertRejectsCode(fn, code)) as HelmxError
    assert.equal(err.message.includes(sA) || JSON.stringify(err.details ?? {}).includes(sA), false)
  }
})

test('ScopedSkillService.readForHost (conversation & standalone scopes) and load_skill progressive folding', async (t) => {
  // 1. readForHost conversation scope (3-tier priority, whitelist, disabled plugin, validation)
  const ws = await useTempDir(t, 'helmx-host-skill-ws-')
  const extAgents = await useTempDir(t, 'helmx-host-skill-agents-')
  const env = await createSkillEnv(t)
  const scoped = new ScopedSkillService({
    skills: new SkillService(env.dataDir, [extAgents]), profiles: env.profiles,
    getConversation: (id) => { const c = env.conversations.get(id); if (!c) throw new HelmxError('not_found', `${id}`, 404); return c },
    executionEnv: (_n, cwd) => withTestHome(new NodeExecutionEnv({ cwd }), env.homeDir),
    redact: (s) => s, isNodeOnline: () => true, listPlugins: () => [...env.pluginsSnapshot, ...env.host.list()],
  })
  writeHubSkill(env.dataDir, 'tier-hub', SKILL_MD('Hub', 'h'), { 'workflows/run.js': 'return "hub"' })
  makeSkillFixtureDir(extAgents, 'tier-hub', SKILL_MD('Shad', 'x'), { 'workflows/run.js': 'return "shad"' })
  makeSkillFixtureDir(extAgents, 'tier-agents', SKILL_MD('Agents', 'a'), { 'workflows/run.js': 'return "agents"' })
  writeNodeSkill(ws, 'tier-agents', SKILL_MD('Shad', 'x'), { 'workflows/run.js': 'return "ws-shad"' })
  writeNodeSkill(ws, 'tier-node', SKILL_MD('Node', 'n'), { 'workflows/check.js': 'return "node"' })
  writeHubSkill(env.dataDir, 'plugin-owned', '---\nname: P\ndescription: m\nmanagedByPlugin: builtin:disabled-mod\n---\nb\n', { 'workflows/task.js': 'return "s"' })
  env.pluginsSnapshot.push(disabledPlugin('builtin:disabled-mod', 'Disabled'))
  await env.profiles.save({ ...(await env.profiles.get('assistant'))!, skills: ['tier-hub', 'tier-agents', 'tier-node', 'plugin-owned'] })
  await env.profiles.save({ id: 'restricted', name: 'Restricted', skills: ['tier-hub'] })
  env.conversations.set(1, makeConv(1, { cwd: ws, profileId: 'assistant' }))
  env.conversations.set(2, makeConv(2, { cwd: ws, profileId: 'restricted' }))

  assert.equal(await scoped.readForHost('tier-hub', 'workflows/run.js', { conversationId: 1 }), 'return "hub"')
  assert.equal(await scoped.readForHost('tier-agents', 'workflows/run.js', { conversationId: 1 }), 'return "agents"')
  assert.equal(await scoped.readForHost('tier-node', 'workflows/check.js', { conversationId: 1 }), 'return "node"')
  await assertRejectsCode(() => scoped.readForHost('tier-node', 'workflows/check.js', { conversationId: 2 }), 'skill_not_available', 403)
  await assertRejectsCode(() => scoped.readForHost('plugin-owned', 'workflows/task.js', { conversationId: 1 }), 'skill_not_available', 403)
  await assertRejectsCode(() => scoped.readForHost('tier-hub', 'workflows/missing.js', { conversationId: 1 }), 'not_found', 404)
  for (const [id, p, sc] of [['tier-hub', 'workflows/run.js', { conversationId: 1, nodeId: 'local' }], ['../bad', 'workflows/run.js', { conversationId: 1 }], ['tier-hub', '../escape.js', { conversationId: 1 }]] as const) {
    await assertRejectsCode(() => scoped.readForHost(id, p, sc), 'validation_error', 400)
  }

  // Standalone scope
  assert.equal(await env.scopedSkills.readForHost('tier-hub', 'workflows/run.js'), 'return "hub"')
  assert.equal(await env.scopedSkills.readForHost('tier-node', 'workflows/check.js', { cwd: ws }), 'return "node"')
  assert.equal(await env.scopedSkills.readForHost('tier-hub', 'workflows/run.js', { profileId: 'restricted' }), 'return "hub"')
  await assertRejectsCode(() => env.scopedSkills.readForHost('tier-node', 'workflows/check.js', { cwd: ws, profileId: 'restricted' }), 'skill_not_available', 403)
  await assertRejectsCode(() => env.scopedSkills.readForHost('tier-hub', 'workflows/run.js', { profileId: 'missing' }), 'profile_not_found', 404)
  await assertRejectsCode(() => env.scopedSkills.readForHost('plugin-owned', 'workflows/task.js'), 'skill_not_available', 403)
  await assertRejectsCode(() => env.scopedSkills.readForHost('tier-node', 'workflows/check.js', { cwd: 'relative/ws' }), 'validation_error', 400)
  const offEnv = await createSkillEnv(t, { online: () => false })
  await assertRejectsCode(() => offEnv.scopedSkills.readForHost('tier-node', 'workflows/check.js', { nodeId: 'remote-1', cwd: ws }), 'node_offline', 409)

  // 2. load_skill progressive folding, *.gz filter, Hub/node parity, symlink/node_modules block, 403 guard
  const secretToken = 'sk-dir-secret-999'
  const kitWs = await useTempDir(t, 'helmx-skill-tree-ws-'); const outside = await useTempDir(t, 'helmx-skill-tree-outside-')
  writeFileSync(join(outside, 'leak.txt'), 'secret outside')
  const kEnv = await createSkillEnv(t, { redact: (s) => s.split(secretToken).join('[REDACTED]') })
  const kitFiles: Record<string, string> = {
    'references/guide.md': '# Guide\n', 'workflows/audit.js': 'return "audit"\n', 'helmx/kit.json': '{"schemaVersion":1}\n',
    'helmx/profiles/reviewer/profile.json': '{"name":"Reviewer"}\n', 'helmx/profiles/reviewer/SYSTEM.md': '# Reviewer\n',
    'helmx/templates/templates.json': '{"templates":[]}\n', 'helmx/plugins/app/plugin.json': '{"id":"app"}\n',
    'helmx/plugins/app/index.mjs': 'export default {}\n', 'helmx/plugins/app/src/helper.ts': 'export const helper = 1\n',
    'helmx/plugins/app/src/View.tsx': 'export const View = () => null\n', [`helmx/plugins/app/src/${secretToken}.ts`]: 'export const r = true\n',
    'helmx/plugins/app/dist-client/manifest.json': '{}\n', 'helmx/plugins/app/dist-client/client.mjs': 'export {}\n',
    'helmx/plugins/app/dist-client/client.mjs.gz': 'gz',
  }
  for (let i = 1; i <= 18; i++) kitFiles[`helmx/plugins/app/dist-client/chunk-${String(i).padStart(2, '0')}.mjs`] = `export const c = ${i}\n`
  const seedBlocked = (d: string) => {
    symlinkSync(outside, join(d, 'helmx', 'plugins', 'evil-link'))
    mkdirSync(join(d, 'node_modules', 'pkg'), { recursive: true }); writeFileSync(join(d, 'node_modules', 'pkg', 'index.js'), 'x')
  }
  seedBlocked(writeHubSkill(kEnv.dataDir, 'hub-kit', SKILL_MD('Hub Kit', 'h'), kitFiles))
  seedBlocked(writeNodeSkill(kitWs, 'remote-kit', SKILL_MD('Remote Kit', 'r'), kitFiles))

  const nScan = await scanNodeSkills(kEnv.scopedSkills.nodeSkillsHost, 'remote-1', kitWs, { cacheTtlMs: 0 })
  assert.equal(nScan.kind, 'ok')
  const rSum = nScan.skills.find((s) => s.id === 'remote-kit')!
  assert.equal(rSum.references.some((r) => r.endsWith('.gz')), false)
  for (const r of ['helmx/plugins/app/src/helper.ts', 'helmx/plugins/app/src/View.tsx', 'helmx/plugins/app/dist-client/client.mjs', 'helmx/plugins/app/dist-client/manifest.json']) assert.ok(rSum.references.includes(r))

  kEnv.conversations.set(10, makeConv(10, { nodeId: 'remote-1', cwd: kitWs }))
  const expectedRoot = [
    '<skill_files>', 'references/guide.md', 'workflows/audit.js', 'helmx/kit.json',
    'helmx/profiles/reviewer/SYSTEM.md', 'helmx/profiles/reviewer/profile.json', 'helmx/templates/templates.json',
    'helmx/plugins/app/ (25 files: index.mjs, plugin.json, dist-client/... — pass path to load_skill to list)', '</skill_files>',
  ].join('\n')
  for (const id of ['hub-kit', 'remote-kit']) {
    const out = await loadSkillOk(kEnv, 10, { skillId: id })
    assert.ok(out.includes(expectedRoot) && !out.includes('client.mjs.gz'))
  }
  const expectedApp = [
    '<skill_files prefix="helmx/plugins/app/">', 'helmx/plugins/app/index.mjs', 'helmx/plugins/app/plugin.json',
    'helmx/plugins/app/dist-client/ (20 files: chunk-01.mjs, chunk-02.mjs, chunk-03.mjs — pass path to load_skill to list)',
    'helmx/plugins/app/src/ (3 files: View.tsx, helper.ts, [REDACTED].ts)', '</skill_files>',
  ].join('\n')
  for (const id of ['hub-kit', 'remote-kit']) {
    for (const p of ['helmx/plugins/app', 'helmx/plugins/app/']) assert.equal(await loadSkillOk(kEnv, 10, { skillId: id, path: p }), expectedApp)
  }
  const hDist = await loadSkillOk(kEnv, 10, { skillId: 'hub-kit', path: 'helmx/plugins/app/dist-client' })
  assert.equal(hDist, await loadSkillOk(kEnv, 10, { skillId: 'remote-kit', path: 'helmx/plugins/app/dist-client/' }))
  assert.ok(hDist.includes('chunk-18.mjs') && hDist.includes('client.mjs') && !hDist.includes('.gz'))
  const hSrc = await loadSkillOk(kEnv, 10, { skillId: 'hub-kit', path: 'helmx/plugins/app/src' })
  assert.equal(hSrc, await loadSkillOk(kEnv, 10, { skillId: 'remote-kit', path: 'helmx/plugins/app/src' }))
  assert.ok(!hSrc.includes(secretToken) && hSrc.includes('helmx/plugins/app/src/[REDACTED].ts'))
  assert.equal(await loadSkillOk(kEnv, 10, { skillId: 'remote-kit', path: 'helmx/plugins/app/src/View.tsx' }), 'export const View = () => null\n')

  for (const id of ['hub-kit', 'remote-kit']) {
    for (const bad of ['helmx/plugins/evil-link', 'helmx/plugins/evil-link/', 'node_modules', 'node_modules/']) {
      const r = await kEnv.loadSkillTool.execute({ skillId: id, path: bad }, { conversationId: 10 } as never, {} as never)
      assert.equal(r.isError, true); assert.equal((r.output![0] as { text: string }).text.includes('leak.txt'), false)
    }
  }
  await kEnv.profiles.save({ id: 'locked', name: 'Locked', skills: [] })
  kEnv.conversations.set(11, makeConv(11, { profileId: 'locked', nodeId: 'remote-1', cwd: kitWs }))
  for (const id of ['hub-kit', 'remote-kit']) for (const p of ['helmx/plugins/app', 'helmx/plugins/app/']) await loadSkillErr(kEnv, 11, { skillId: id, path: p }, 'skill_not_available', 403)
  writeHubSkill(kEnv.dataDir, 'disabled-kit', '---\nname: D\ndescription: m\nmanagedByPlugin: builtin:disabled-kit-owner\n---\nb\n', { 'helmx/plugins/app/index.mjs': 'export default {}\n' })
  await loadSkillErr(kEnv, 10, { skillId: 'disabled-kit', path: 'helmx/plugins/app' }, 'skill_not_available', 403)
})

test('project skills use the nearest Git boundary, root order, and a single canonical winner', async (t) => {
  const base = await useTempDir(t, 'helmx-project-skills-')
  const repo = join(base, 'repo')
  const cwd = join(repo, 'packages', 'app')
  const env = await createSkillEnv(t)
  mkdirSync(join(base, '.git'))
  mkdirSync(cwd, { recursive: true })
  writeFileSync(join(repo, '.git'), 'gitdir: ../git-metadata\n')
  const agents = (dir: string, id: string, name: string, refs?: Record<string, string>) =>
    makeSkillFixtureDir(join(dir, '.agents', 'skills'), id, SKILL_MD(name, name), refs)

  const primary = writeNodeSkill(cwd, 'review', SKILL_MD('Local Helmx', 'winning scope'), { 'workflows/review.js': 'return "winning scope"' })
  agents(cwd, 'review', 'Local Agents', { 'references/only-lower.md': 'hidden' })
  agents(join(repo, 'packages'), 'parent-agents', 'Parent Agents')
  writeNodeSkill(repo, 'repo-helmx', SKILL_MD('Repo Helmx', 'boundary'))
  writeNodeSkill(base, 'above-repo', SKILL_MD('Outside Repo', 'do not discover'))
  writeNodeSkill(join(cwd, 'nested'), 'below-cwd', SKILL_MD('Below Cwd', 'do not discover'))
  makeSkillFixtureDir(join(cwd, '.claude', 'skills'), 'other-agent', SKILL_MD('Other Agent', 'do not discover'), {})
  writeNodeSkill(cwd, 'fallback', '---\nmanagedByPlugin:\n---')
  agents(cwd, 'fallback', 'Valid Lower Candidate')
  symlinkSync(primary, join(repo, NODE_SKILLS_RELATIVE_DIR, 'review-alias'), 'junction')
  symlinkSync(join(cwd, 'missing'), join(cwd, NODE_SKILLS_RELATIVE_DIR, 'dangling'), 'junction')
  const loop = join(cwd, NODE_SKILLS_RELATIVE_DIR, 'loop')
  symlinkSync(loop, loop, 'junction')
  const outside = agents(base, 'external-skill', 'External Skill', { 'references/guide.md': 'guide' })
  symlinkSync(outside, join(cwd, '.agents', 'skills', 'external-entry'), 'junction')
  symlinkSync(join(outside, 'references'), join(outside, 'guides'), 'junction')
  symlinkSync(join(primary, 'workflows'), join(outside, 'escape'), 'junction')
  symlinkSync(outside, join(outside, 'recursive'), 'junction')

  const scoped = env.scopedSkills
  env.conversations.set(1, makeConv(1, { cwd }))
  const catalog = await scoped.listCatalog({ conversationId: 1 })
  assert.deepEqual(catalog.skills.map(({ id }) => id), ['external-entry', 'fallback', 'parent-agents', 'repo-helmx', 'review'])
  assert.deepEqual(catalog.shadowedNodeSkillIds, ['review', 'review-alias'])
  assert.equal(catalog.skills.find(({ id }) => id === 'parent-agents')?.sourceRoot, join(repo, 'packages', '.agents', 'skills'))
  assert.equal(catalog.skills.find(({ id }) => id === 'review')?.name, 'Local Helmx')
  assert.equal(catalog.skills.find(({ id }) => id === 'fallback')?.name, 'Valid Lower Candidate')
  assert.deepEqual(catalog.skills.find(({ id }) => id === 'external-entry')?.references, ['guides/guide.md', 'references/guide.md'])
  assert.match(skillSection(await assembleTurn(env, cwd))!, /winning scope/)
  assert.equal(await scoped.readForHost('review', 'workflows/review.js', { conversationId: 1 }), 'return "winning scope"')
  assert.equal((await scoped.readScoped({ skillId: 'external-entry', path: 'guides/guide.md', conversationId: 1 })).text, 'guide')
  await assertRejectsCode(() => scoped.readScoped({ skillId: 'external-entry', path: 'escape/review.js', conversationId: 1 }), 'node_skill_read_failed')
  await assertRejectsCode(() => scoped.readScoped({ skillId: 'review-alias', conversationId: 1 }), 'not_found')
  await assertRejectsCode(() => scoped.readScoped({ skillId: 'review', path: 'references/only-lower.md', conversationId: 1 }), 'not_found')

  const alias = join(base, 'workspace-alias')
  symlinkSync(cwd, alias, 'junction')
  const aliasedScope = { nodeId: 'local', cwd: alias }
  assert.deepEqual((await scoped.listCatalog(aliasedScope)).skills.map(({ id }) => id), catalog.skills.map(({ id }) => id))
  assert.match((await scoped.readScoped({ ...aliasedScope, skillId: 'repo-helmx' })).text, /Repo Helmx/)

  const plain = await useTempDir(t, 'helmx-plain-skills-')
  writeNodeSkill(plain, 'outside-plain-cwd', SKILL_MD('Parent', 'ignored'))
  const plainCwd = join(plain, 'nested')
  agents(plainCwd, 'plain-cwd', 'Plain Cwd')
  mkdirSync(join(plainCwd, '.helmx'))
  symlinkSync(join(repo, NODE_SKILLS_RELATIVE_DIR), join(plainCwd, NODE_SKILLS_RELATIVE_DIR), 'junction')
  assert.deepEqual((await scoped.listCatalog({ nodeId: 'local', cwd: plainCwd })).skills.map(({ id }) => id), ['plain-cwd', 'repo-helmx', 'review-alias'])
  await env.profiles.save({ id: 'plain-locked', restrictToCwd: true })
  env.conversations.set(2, makeConv(2, { cwd: plainCwd, profileId: 'plain-locked' }))
  assert.deepEqual((await scoped.listCatalog({ conversationId: 2 })).skills.map(({ id }) => id), ['plain-cwd'])
})

test('restricted skill catalogs, reads, and kit resolution share canonical cwd and machine boundaries', async (t) => {
  const base = await useTempDir(t, 'helmx-restricted-skills-')
  const repo = join(base, 'repo')
  const cwd = join(repo, 'inside')
  const env = await createSkillEnv(t)
  const scoped = env.scopedSkills
  mkdirSync(join(repo, '.git'), { recursive: true })
  const parent = writeNodeSkill(repo, 'parent-skill', SKILL_MD('Repo Root', 'outside restricted cwd'), { 'workflows/run.js': 'PARENT' })
  writeNodeSkill(cwd, 'workspace-skill', SKILL_MD('Workspace', 'within cwd'))
  const contained = makeSkillFixtureDir(join(cwd, 'vendor'), 'local-kit', SKILL_MD('Contained Kit', 'within cwd'), {
    'helmx/kit.json': '{"schemaVersion":1}', 'workflows/run.js': 'CONTAINED',
  })
  mkdirSync(join(cwd, '.agents', 'skills'), { recursive: true })
  symlinkSync(contained, join(cwd, '.agents', 'skills', 'contained'), 'junction')
  symlinkSync(parent, join(cwd, '.agents', 'skills', 'entry-escape'), 'junction')
  const cwdAlias = join(base, 'alias')
  symlinkSync(cwd, cwdAlias, 'junction')

  const machineRoot = join(env.homeDir, '.helmx', 'skills')
  makeSkillFixtureDir(machineRoot, 'machine-skill', SKILL_MD('Machine', 'machine scope'), {})
  symlinkSync(parent, join(machineRoot, 'machine-escape'), 'junction')
  mkdirSync(join(env.homeDir, '.agents'))
  symlinkSync(join(repo, NODE_SKILLS_RELATIVE_DIR), join(env.homeDir, '.agents', 'skills'), 'junction')
  writeHubSkill(env.dataDir, 'hub-skill', SKILL_MD('Hub', 'intentional catalog access'), { 'workflows/run.js': 'HUB' })
  await env.profiles.save({ id: 'locked-workspace', restrictToCwd: true })
  env.conversations.set(1, makeConv(1, { nodeId: 'remote-1', cwd: cwdAlias, profileId: 'locked-workspace' }))
  env.conversations.set(2, makeConv(2, { nodeId: 'remote-1', cwd }))
  env.conversations.set(3, makeConv(3, { cwd: cwdAlias, profileId: 'locked-workspace' }))
  const permissive = await scoped.listCatalog({ nodeId: 'remote-1', cwd: cwdAlias })
  assert.ok(permissive.skills.some(({ id }) => id === 'machine-escape'))
  const restricted = await scoped.listCatalog({ conversationId: 1 })
  assert.deepEqual(restricted.skills.map(({ id }) => id), ['contained', 'hub-skill', 'machine-skill', 'workspace-skill'])
  assert.equal(restricted.skills.find(({ id }) => id === 'machine-skill')?.sourceRoot, '~/.helmx/skills')
  assert.match(skillSection(await assembleTurn(env, cwdAlias, { nodeId: 'remote-1', profileId: 'locked-workspace' }))!, /within cwd/)
  for (const skillId of ['parent-skill', 'entry-escape', 'machine-escape']) {
    await assertRejectsCode(() => scoped.readForHost(skillId, 'workflows/run.js', { conversationId: 1 }), 'not_found')
    await assertRejectsCode(() => scoped.readScoped({ skillId, conversationId: 1 }), 'not_found')
  }
  await assertRejectsCode(() => scoped.listCatalog({ conversationId: 2 }, 1), 'path_outside_workspace')
  await assertRejectsCode(() => scoped.readScoped({ nodeId: 'remote-1', cwd: repo, skillId: 'parent-skill' }, 1), 'path_outside_workspace')
  assert.equal(await scoped.readForHost('hub-skill', 'workflows/run.js', { conversationId: 1 }), 'HUB')
  assert.equal(await scoped.readForHost('contained', 'workflows/run.js', { nodeId: 'remote-1', cwd: cwdAlias, profileId: 'locked-workspace' }), 'CONTAINED')

  const kits = await scoped.listKitSkills({ conversationId: 3 })
  assert.equal(kits.find(({ summary }) => summary.id === 'contained')?.directory, await realpath(contained))
  const remoteKits = await scoped.listKitSkills({ conversationId: 1 })
  const remoteRead = remoteKits.find(({ summary }) => summary.id === 'contained')?.readRemoteFile
  assert.ok(remoteRead)
  assert.equal(await remoteRead('helmx/kit.json'), '{"schemaVersion":1}')
  symlinkSync(join(contained, 'helmx'), join(contained, 'linked-helmx'), 'junction')
  assert.equal(await scoped.readForHost('contained', 'linked-helmx/kit.json', { conversationId: 1 }), '{"schemaVersion":1}')
  await assertRejectsCode(() => remoteRead('linked-helmx/kit.json'), 'skill_path_escape')
  assert.equal((await scoped.listKitSkills({ conversationId: 1 })).find(({ summary }) => summary.id === 'machine-skill')?.directory, undefined)
  assert.equal((await scoped.readScoped({ skillId: 'machine-skill', conversationId: 1 })).text, SKILL_MD('Machine', 'machine scope'))

  await env.profiles.save({ id: 'locked-whitelist', restrictToCwd: true, skills: ['contained'] })
  env.conversations.set(4, makeConv(4, { nodeId: 'remote-1', cwd: cwdAlias, profileId: 'locked-whitelist' }))
  const coordinate = { nodeId: 'remote-1', cwd: cwdAlias }
  assert.deepEqual((await scoped.listCatalog(coordinate, 4)).skills.map(({ id }) => id), ['contained'])
  assert.deepEqual((await scoped.listKitSkills(coordinate, 4)).map(({ summary }) => summary.id), ['contained'])
  assert.deepEqual(await scoped.listKitSkills({}, 4), [])
  await assertRejectsCode(() => scoped.readScoped({ ...coordinate, skillId: 'workspace-skill' }, 4), 'skill_not_available')
  await assertRejectsCode(() => scoped.readHubForCaller('hub-skill', 'workflows/run.js', 4), 'skill_not_available')
})


test('a readable skill body remains available when its reference directory cannot be indexed', async (t) => {
  const cwd = await useTempDir(t, 'helmx-skill-reference-permissions-')
  const body = SKILL_MD('Entry', 'readable')
  const skillDir = writeNodeSkill(cwd, 'entry', body, { 'references/guide.md': 'guide' })
  const env = await createSkillEnv(t, {
    envFor: () => {
      const real = new NodeExecutionEnv({ cwd })
      return Object.assign(real, {
        listDir: async (path: string, context: typeof BACKGROUND_CONTEXT) => path === join(skillDir, 'references')
          ? { ok: false as const, error: new FileError('permission_denied', 'EACCES', path) }
          : NodeExecutionEnv.prototype.listDir.call(real, path, context),
      })
    },
  })
  env.conversations.set(1, makeConv(1, { cwd }))
  const catalog = await env.scopedSkills.listCatalog({ conversationId: 1 })
  assert.deepEqual(catalog.skills.map(({ id }) => id), ['entry'])
  assert.match(catalog.nodeUnavailable ?? '', /permission_denied/)
  assert.deepEqual(await env.scopedSkills.loadSkillForConversation(1, { skillId: 'entry' }), { text: body })
})
