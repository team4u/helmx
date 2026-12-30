/**
 * Coordinate-scoped skill discovery, HTTP `/api/skills*`, `core:skills` actions, `load_skill` tool,
 * `ScopedSkillService.readForHost`, `readFileBounded` TOCTOU symlink guard, and `TurnContextAssembler`.
 */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'vitest'
import { HelmxError, SKILL_CORE_OPERATIONS, type ConversationSummary, type PluginSummary, type SkillSummary } from '@helmx/protocol'
import { sameFileSystemPath } from '@helmx/test-kit/node'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { FileError, type BinaryReader, type ExecutionEnv, type FileInfo, type Result } from '@earendil-works/pi-durable/env'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { readFileBounded } from '@helmx/env-io'
import { ProfileService, SkillService } from '@helmx/platform'
import { DEFAULT_KEEPALIVE_MS, DEFAULT_MAX_PENDING_BYTES, decodeSegment, handleSkillsDomain } from '@helmx/hub-http'
import { assertRejectsCode, makeConversationSummary, useTempDir as allocTempDir, type CleanupRegistrar } from './helpers.js'
import { makeSkillFixtureDir } from './helpers/store-fixture.js'
import { openTestRuntime } from './helpers/runtime-fixture.js'
import { createTestPluginHost } from './helpers/plugin-fixture.js'
import {
  MAX_NODE_SKILLS,
  MAX_NODE_SKILL_FILE_BYTES,
  MAX_NODE_SKILL_REFERENCES,
  MAX_NODE_SKILL_REFERENCE_DEPTH,
  NODE_SKILLS_RELATIVE_DIR,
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
// Ancestor-directory roots and every path the node env hands to injected IO are canonical (`realpath`), which on
// Windows expands `os.tmpdir()`'s 8.3 short name; fixture paths built with `join(tmpdir(), ...)` keep the short spelling.
const assertSameFsPath = (actual: string | undefined, expected: string) =>
  assert.ok(actual !== undefined && sameFileSystemPath(actual, expected), `expected ${actual} to be ${expected}`)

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

interface TestEnv {
  dataDir: string; homeDir: string; profiles: ProfileService; skills: SkillService; scopedSkills: ScopedSkillService
  assembler: TurnContextAssembler; host: PluginHost; conversations: Map<number, ConversationSummary>
  envCalls: Array<{ nodeId: string; cwd: string }>; pluginsSnapshot: PluginSummary[]
  loadSkillTool: ReturnType<typeof createLoadSkillTool>
}

async function createSkillEnv(t: CleanupRegistrar, opts: {
  online?: (nodeId: string) => boolean; envFor?: (nodeId: string, cwd: string) => ExecutionEnv
  redact?: (t: string) => string; homeDir?: string; dataDir?: string; hubAgents?: string
} = {}): Promise<TestEnv> {
  const dataDir = opts.dataDir ?? allocTempDir(t, 'helmx-kernel-skills-')
  const homeDir = opts.homeDir ?? allocTempDir(t, 'helmx-kernel-home-')
  const profiles = new ProfileService(dataDir); await profiles.ensureDefault()
  const skills = new SkillService(dataDir, opts.hubAgents === undefined ? [] : [opts.hubAgents])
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
    skills, profiles, getConversation, executionEnv, redact, isNodeOnline, isNodeRegistered: (id) => id === 'remote-1',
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

test('Explicit skills remain readable and shadow lower-priority skills without entering the prompt', async (t) => {
  const env = await createSkillEnv(t)
  const cwd = allocTempDir(t, 'helmx-explicit-skills-')
  const explicit = '---\ndisable-model-invocation: true\n---\nExplicit instructions'
  writeHubSkill(env.dataDir, 'entry', explicit)
  writeHubSkill(env.dataDir, 'leaf', SKILL_MD('Hub leaf', 'shadowed'))
  writeNodeSkill(cwd, 'leaf', explicit, { 'references/guide.md': 'Leaf guide' })
  for (const nodeId of ['local', 'remote-1']) {
    env.conversations.set(1, makeConv(1, { cwd, nodeId }))
    const catalog = await env.scopedSkills.listCatalog({ conversationId: 1 })
    assert.deepEqual(catalog.skills.map(s => [s.id, s.disableModelInvocation]), [['entry', true], ['leaf', true]])
    assert.equal(skillSection(await assembleTurn(env, cwd, { nodeId })), undefined)
    assert.match(await loadSkillOk(env, 1, { skillId: 'leaf' }), /Explicit instructions/)
    assert.match(await loadSkillOk(env, 1, { skillId: 'leaf', path: 'references/guide.md' }), /Leaf guide/)
  }
  writeNodeSkill(cwd, 'visible', '---\ndisable-model-invocation: false\n---\nVisible')
  const section = skillSection(await assembleTurn(env, cwd))!
  assert.match(section, /- visible/)
  assert.doesNotMatch(section, /entry|leaf|shadowed/)
})

test('Skill catalog & TurnContextAssembler: empty/remote roots, filtering, managedByPlugin strip, project priority, isolation, online/offline, and profile dedup', async (t) => {
  // Local and remote both scan the declared machine roots without a workspace.
  const emptyWs = allocTempDir(t, 'helmx-node-skills-ws-')
  const empty = await createSkillEnv(t)
  assert.deepEqual((await empty.scopedSkills.listCatalog({ nodeId: 'local', cwd: emptyWs })).skills, [])
  assert.deepEqual((await empty.scopedSkills.listCatalog({ nodeId: 'local' })).skills, [])
  makeSkillFixtureDir(join(empty.homeDir, '.agents', 'skills'), 'remote-shared', SKILL_MD('Remote Shared', 'from ~/.agents'))
  const remoteScan = await empty.scopedSkills.listCatalog({ nodeId: 'remote-1' })
  assert.deepEqual(remoteScan.skills.map((s) => s.id), ['remote-shared'])

  // 2. Injection skips hidden/node_modules/bad-id/no-SKILL.md/broken-frontmatter & strips spoofed managedByPlugin
  const ws = allocTempDir(t, 'helmx-node-skills-ws-')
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

  const env = await createSkillEnv(t)
  const scan = await env.scopedSkills.listCatalog({ nodeId: 'local', cwd: ws })
  assert.match(scan.diagnostics?.join(' ') ?? '', /broken-frontmatter/)
  const fakeSkill = scan.skills.find((s) => s.id === 'fake-managed')!
  assert.equal(fakeSkill.managedByPlugin, undefined); assert.equal(fakeSkill.source, 'node')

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

  // 3. Project shadows Hub custom skills in this conversation
  writeNodeSkill(ws, 'shared-name', SKILL_MD('Node Variant', 'node desc'))
  writeHubSkill(env.dataDir, 'shared-name', SKILL_MD('Hub Variant', 'hub wins'))
  const catPri = skillSection(await assembleTurn(env, ws))!
  assert.ok(catPri.includes('- shared-name (Node Variant): node desc') && !catPri.includes('Hub Variant'))
  assert.ok((await loadSkillOk(env, 1, { skillId: 'shared-name' })).includes('Node Variant'))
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
  const ws = allocTempDir(t, 'helmx-node-skills-ws-')
  const dir = writeNodeSkill(ws, 'node-tool', SKILL_MD('Node Tool', 'v1 desc'), { 'references/guide.md': '# v1\n' })
  const other = writeNodeSkill(ws, 'node-other', SKILL_MD('Node Other', 'd'))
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
  await actionErr(permEnv, 'read', { id: 'hub-sample', nodeId: 'remote-1', cwd: ws }, 'node_skill_read_failed', 502)
  assert.ok(permSecs.find((s) => s.id === 'profile.node-skills-unavailable')!.text.includes('permission_denied') && skillSection(permSecs))

  // Oversized, MAX_NODE_SKILLS, canonical dedup and mid-read size change (502)
  const hugeWs = allocTempDir(t, 'helmx-node-huge-')
  writeNodeSkill(hugeWs, 'huge-skill', 'x'.repeat(MAX_NODE_SKILL_FILE_BYTES + 1))
  const hugeScan = await env.scopedSkills.listCatalog({ nodeId: 'local', cwd: hugeWs })
  assert.match(hugeScan.nodeUnavailable ?? '', /huge-skill/)

  const capWs = allocTempDir(t, 'helmx-node-cap-')
  for (let i = 0; i <= MAX_NODE_SKILLS; i++) writeNodeSkill(capWs, `s${String(i).padStart(4, '0')}`, SKILL_MD(`s${i}`, 'd'))
  const capScan = await env.scopedSkills.listCatalog({ nodeId: 'local', cwd: capWs })
  assert.ok(capScan.nodeUnavailable?.includes(String(MAX_NODE_SKILLS)))

  const symWs = allocTempDir(t, 'helmx-node-sym-')
  const realDir = writeNodeSkill(symWs, 'real-skill', SKILL_MD('Real', 'd'))
  symlinkSync(realDir, join(symWs, NODE_SKILLS_RELATIVE_DIR, 'z-linked-skill'), 'junction')
  const symIds = (await env.scopedSkills.listCatalog({ nodeId: 'local', cwd: symWs })).skills.map((s) => s.id)
  assert.ok(symIds.includes('real-skill') && !symIds.includes('z-linked-skill'))

  const raceFile = join(dir, 'SKILL.md')
  const raceEnv = await createSkillEnv(t, {
    envFor: () => controlledEnv(ws, {
      wrapReader: (p, reader): BinaryReader => {
        if (!sameFileSystemPath(p, raceFile)) return reader
        let n = 0
        return {
          info: async (ctx) => { if (++n === 2) writeFileSync(raceFile, SKILL_MD('Node Tool', 'changed mid-read')); return reader.info(ctx) },
          read: (o, l, c) => reader.read(o, l, c), scanLines: (o, c) => reader.scanLines(o, c), close: (c) => reader.close(c),
        }
      },
    }),
  })
  raceEnv.conversations.set(1, makeConv(1, { cwd: ws, nodeId: 'remote-1' }))
  await loadSkillErr(raceEnv, 1, { skillId: 'node-tool' }, 'node_skill_read_failed', 502)

  assert.equal(readFileSync(raceFile, 'utf8'), SKILL_MD('Node Tool', 'changed mid-read'))
  assert.equal(readFileSync(join(other, 'SKILL.md'), 'utf8'), SKILL_MD('Node Other', 'd'))

  // readFileBounded canonicalizes withinDir and traps post-open intermediate symlink swaps
  const base = allocTempDir(t, 'helmx-bounded-toctou-')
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
  const env = await createSkillEnv(t)
  const manifests = env.host.listActions().filter((m) => m.pluginId === 'core:skills')
  assert.equal(manifests.length, 5)
  for (const m of manifests) {
    assert.equal(m.exposeToPrompt, false); assert.equal(m.scope, undefined)
    assert.equal(m.idempotent, ['save', 'delete'].includes(m.id) ? undefined : true)
  }

  const wsA = allocTempDir(t, 'helmx-core-skills-a-'); const wsB = allocTempDir(t, 'helmx-core-skills-b-')
  writeNodeSkill(wsA, 'shared-name', SKILL_MD('Node Variant', 'shadowed'))
  writeNodeSkill(wsA, 'node-only', SKILL_MD('Node Only', 'node body'), { 'references/guide.md': '# node guide\n' })
  writeNodeSkill(wsB, 'ws-b-skill', SKILL_MD('WS B', 'from B'))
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
  assert.equal(catA.skills.find((s) => s.id === 'shared-name')?.name, 'Node Variant')
  assert.deepEqual(catA.shadowedNodeSkillIds, [])
  assert.ok(catA.skills.some((s) => s.id === 'node-only' && s.source === 'node'))

  assert.ok(((await env.host.invokeAction('core:skills', 'read', { id: 'shared-name', nodeId: 'local', cwd: wsA })) as { text: string }).text.includes('Node Variant'))
  assert.equal(((await env.host.invokeAction('core:skills', 'read', { id: 'node-only', path: 'references/guide.md', nodeId: 'local', cwd: wsA })) as { text: string }).text, '# node guide\n')
  assert.ok(((await env.host.invokeAction('core:skills', 'read', { id: 'ws-b-skill', nodeId: 'local', cwd: wsB })) as { text: string }).text.includes('WS B'))
  await actionErr(env, 'read', { id: 'missing-everywhere', nodeId: 'local', cwd: wsA }, 'not_found', 404)
  await actionErr(env, 'read', { id: 'node-only', path: '../escape.md', nodeId: 'local', cwd: wsA }, 'path_traversal')

  // HTTP routes
  const callHttp = (urlPath: string, segs: string[]) => handleSkillsDomain({
    request: new Request(`http://hub${urlPath}`), method: 'GET', segments: segs.map(decodeSegment),
    assertConversationAccess: env.host.assertConversationAccess.bind(env.host),
    guardConversationRead: () => assert.fail('unexpected conversation access'),
    sse: { maxPendingBytes: DEFAULT_MAX_PENDING_BYTES, keepaliveMs: DEFAULT_KEEPALIVE_MS }, url: new URL(`http://hub${urlPath}`),
  }, { skills: env.skills, scopedSkills: env.scopedSkills }, undefined)
  const hCat = await callHttp(`/api/skills/scoped/catalog?nodeId=local&cwd=${encodeURIComponent(wsA)}`, ['skills', 'scoped', 'catalog'])
  assert.equal(hCat.status, 200); assert.deepEqual(((await hCat.json()) as { shadowedHubSkillIds: string[] }).shadowedHubSkillIds, ['shared-name'])
  const hRead = await callHttp(`/api/skills/node-only?path=${encodeURIComponent('references/guide.md')}&nodeId=local&cwd=${encodeURIComponent(wsA)}`, ['skills', 'node-only'])
  assert.equal(hRead.status, 200); assert.equal(((await hRead.json()) as { text: string }).text, '# node guide\n')

  // Offline & TOCTOU races
  const offEnv = await createSkillEnv(t, { online: () => false })
  const gErr = await actionErr(offEnv, 'catalog', { nodeId: 'ghost-node', cwd: wsA }, 'validation_error')
  assert.ok(gErr instanceof Error && gErr.message.includes('not currently registered'))

  let n1 = 0
  const rCatEnv = await createSkillEnv(t, { online: () => { n1++; return false } })
  writeHubSkill(rCatEnv.dataDir, 'hub-skill', SKILL_MD('Hub Skill', 'listed'))
  const rCat = (await rCatEnv.host.invokeAction('core:skills', 'catalog', { nodeId: 'remote-1', cwd: wsA })) as { nodeUnavailable?: string; skills: SkillSummary[] }
  assert.equal(n1, 1); assert.ok(rCat.nodeUnavailable?.includes('remote-1') && rCat.skills.some((s) => s.id === 'hub-skill'))

  const rReadEnv = await createSkillEnv(t, { online: () => false })
  await actionErr(rReadEnv, 'read', { id: 'node-only', nodeId: 'remote-1', cwd: wsA }, 'node_offline', 409)

  // Remote root precedence (<cwd> > ~/.helmx/skills > ~/.agents/skills > Hub) + home==cwd dedup
  const mWs = allocTempDir(t, 'helmx-node-roots-'); const mEnv = await createSkillEnv(t)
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
  assert.deepEqual(nOnly.shadowedNodeSkillIds, ['node-override'])
  const byId = new Map(nOnly.skills.map((s) => [s.id, s]))
  assert.equal(byId.get('node-override')?.name, 'Node Helmx Override'); assert.equal(byId.has('ws-only'), false)
  assert.equal(((await mEnv.host.invokeAction('core:skills', 'read', { nodeId: 'remote-1', id: 'node-agents-only', path: 'references/guide.md' })) as { text: string }).text, '# agents guide\n')
  await actionErr(mEnv, 'read', { nodeId: 'remote-1', id: 'node-override', path: 'references/only-in-agents.md' }, 'not_found')
  const fullC = (await mEnv.host.invokeAction('core:skills', 'catalog', { nodeId: 'remote-1', cwd: mWs })) as { skills: SkillSummary[] }
  assert.equal(fullC.skills.find((s) => s.id === 'ws-only')?.source, 'node')
  assert.equal(fullC.skills.find((s) => s.id === 'ws-override')?.name, 'WS Lower')
  mEnv.conversations.set(99, makeConv(99, { nodeId: 'remote-1', cwd: mWs }))
  assert.equal(await loadSkillOk(mEnv, 99, { skillId: 'node-agents-only', path: 'references/guide.md' }), '# agents guide\n')
  const homeC = (await mEnv.host.invokeAction('core:skills', 'catalog', { nodeId: 'remote-1', cwd: mEnv.homeDir })) as { skills: SkillSummary[] }
  assert.equal(homeC.skills.filter((s) => s.id === 'node-helmx-only').length, 1)
})

test('node skills bound reference indexing and redact provenance, IDs, and errors', async (t) => {
  const ws = allocTempDir(t, 'helmx-node-skills-opt-')
  const shadowedDir = makeSkillFixtureDir(join(ws, '.agents', 'skills'), 'visible-skill', SKILL_MD('Shadowed', 'no'))
  const atCap = Array.from({ length: MAX_NODE_SKILL_REFERENCE_DEPTH }, (_, i) => `a${i}`).join('/') + '/guide.md'
  const overDepth = atCap.replace('/guide.md', '/beyond/guide.md')
  writeNodeSkill(ws, 'visible-skill', '---\nname: Visible sk-name-secret Skill\ndescription: safe\n---\nbody\n', { [atCap]: 'ok', [overDepth]: 'deep' })
  const baseEnv = new NodeExecutionEnv({ cwd: ws })
  let indexedShadowed = false
  const env = await createSkillEnv(t, {
    redact: (s) => s.replace(/sk-name-secret/g, '[REDACTED]'),
    envFor: () => Object.assign(Object.create(baseEnv) as ExecutionEnv, {
      listDir: async (path: string, context: typeof BACKGROUND_CONTEXT) => {
        if (path === shadowedDir) indexedShadowed = true
        return baseEnv.listDir(path, context)
      },
    }),
  })
  const first = await env.scopedSkills.listCatalog({ nodeId: 'local', cwd: ws })
  assert.equal(indexedShadowed, false)
  assert.deepEqual(first.shadowedNodeSkillIds, ['visible-skill'])
  assert.equal(first.skills[0]!.name, 'Visible [REDACTED] Skill')
  assert.ok(first.skills[0]!.references.includes(atCap) && !first.skills[0]!.references.includes(overDepth))

  // MAX_NODE_SKILL_REFERENCES early bailout
  const manyWs = allocTempDir(t, 'helmx-node-skills-cap-')
  const refs: Record<string, string> = {}
  for (let b = 0; b < 10; b++) for (let f = 0; f < 100; f++) refs[`b${String(b).padStart(2, '0')}/f${String(f).padStart(3, '0')}.md`] = 'x'
  writeNodeSkill(manyWs, 'too-many-refs', SKILL_MD('Many', 'cap'), refs)
  let bucketCalls = 0; const capBase = new NodeExecutionEnv({ cwd: manyWs })
  const capEnv = await createSkillEnv(t, {
    envFor: () => Object.assign(Object.create(capBase) as ExecutionEnv, {
      id: capBase.id, cwd: capBase.cwd,
      listDir: async (p: string, c: never) => { if (/\/b\d{2}$/.test(p.replaceAll('\\', '/'))) bucketCalls++; return capBase.listDir(p, c) },
    }),
  })
  const overCap = await capEnv.scopedSkills.listCatalog({ nodeId: 'local', cwd: manyWs })
  assert.equal(overCap.skills[0]?.references.length, MAX_NODE_SKILL_REFERENCES); assert.ok(bucketCalls <= 6)

  // Dynamic redaction across the catalog, collision details, diagnostics, and errors
  const sA = 'sk-id-secret-alpha'; const sB = 'sk-id-secret-beta'
  const rWs = allocTempDir(t, 'helmx-node-skills-redact-')
  writeNodeSkill(rWs, `tool-${sA}-${sB}`, '---\ndescription: safe\n---\n# body\n', { [`references/${sA}.md`]: 'ref' })
  const redactedId = `tool-${sA}-${sB}`
  makeSkillFixtureDir(join(rWs, '.agents', 'skills'), redactedId, SKILL_MD('Shadowed', 'd'))
  let active = [sA]
  const dynRedact = (txt: string) => active.reduce((acc, s) => acc.split(s).join('[REDACTED]'), txt)
  const cEnv = await createSkillEnv(t, { redact: dynRedact })
  const redactedScope = { nodeId: 'local', cwd: rWs }
  const fresh = await cEnv.scopedSkills.listCatalog(redactedScope)
  assert.equal(JSON.stringify(fresh).includes(sA), false)
  assert.equal(fresh.skills[0]!.id, `tool-[REDACTED]-${sB}`); assert.deepEqual(fresh.skills[0]!.references, ['references/[REDACTED].md']); assert.deepEqual(fresh.shadowedNodeSkillIds, [`tool-[REDACTED]-${sB}`])
  active = [sA, sB]
  const updated = await cEnv.scopedSkills.listCatalog(redactedScope)
  assert.equal(updated.skills[0]!.id, 'tool-[REDACTED]-[REDACTED]'); assert.equal(JSON.stringify(updated).includes(sB), false)
  const cCat = skillSection(await assembleTurn(cEnv, rWs))!
  assert.ok(cCat.includes('tool-[REDACTED]-[REDACTED]') && !cCat.includes(sA) && !cCat.includes(sB))

  const badWs = allocTempDir(t, 'helmx-node-skills-bad-')
  writeNodeSkill(badWs, `big-${sA}`, 'x'.repeat(MAX_NODE_SKILL_FILE_BYTES + 16))
  const unavail = await cEnv.scopedSkills.listCatalog({ nodeId: 'local', cwd: badWs })
  assert.ok(unavail.nodeUnavailable?.includes('[REDACTED]') && !unavail.nodeUnavailable.includes(sA))

  const offline = await createSkillEnv(t, { online: () => false, redact: dynRedact })
  for (const [fn, code] of [
    [() => cEnv.scopedSkills.readScoped({ nodeId: 'local', cwd: rWs, skillId: `../${sA}` }), 'validation_error'],
    [() => cEnv.scopedSkills.readScoped({ nodeId: 'local', cwd: rWs, skillId: 'valid-id', path: `../${sA}` }), 'validation_error'],
    [() => cEnv.scopedSkills.readScoped({ nodeId: 'local', cwd: rWs, skillId: `missing-${sA}` }), 'not_found'],
    [() => offline.scopedSkills.readScoped({ nodeId: 'remote-1', cwd: rWs, skillId: `remote-${sA}` }), 'node_offline'],
  ] as const) {
    const err = (await assertRejectsCode(fn, code)) as HelmxError
    assert.equal(err.message.includes(sA) || JSON.stringify(err.details ?? {}).includes(sA), false)
  }
})

test('ScopedSkillService.readForHost (conversation & standalone scopes) and load_skill progressive folding', async (t) => {
  // 1. readForHost conversation scope (3-tier priority, whitelist, disabled plugin, validation)
  const ws = allocTempDir(t, 'helmx-host-skill-ws-')
  const extAgents = allocTempDir(t, 'helmx-host-skill-agents-')
  const env = await createSkillEnv(t)
  const scoped = new ScopedSkillService({
    skills: new SkillService(env.dataDir, [extAgents]), profiles: env.profiles,
    getConversation: (id) => { const c = env.conversations.get(id); if (!c) throw new HelmxError('not_found', `${id}`, 404); return c },
    executionEnv: (_n, cwd) => withTestHome(new NodeExecutionEnv({ cwd }), env.homeDir),
    redact: (s) => s, isNodeOnline: () => true, isNodeRegistered: () => true, listPlugins: () => [...env.pluginsSnapshot, ...env.host.list()],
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

  const conv = { conversationId: 1 }
  const limited = { profileId: 'restricted' }
  const standalone = env.scopedSkills
  for (const [service, skill, file, scope, expected] of [
    [scoped, 'tier-hub', 'run', conv, 'hub'],
    [scoped, 'tier-agents', 'run', conv, 'ws-shad'],
    [scoped, 'tier-node', 'check', conv, 'node'],
    [standalone, 'tier-hub', 'run', undefined, 'hub'],
    [standalone, 'tier-node', 'check', { cwd: ws }, 'node'],
    [standalone, 'tier-hub', 'run', limited, 'hub'],
  ] as const) {
    assert.equal(await service.readForHost(skill, `workflows/${file}.js`, scope), `return "${expected}"`)
  }
  for (const [service, skill, path, scope, code, status] of [
    [scoped, 'tier-node', 'workflows/check.js', { conversationId: 2 }, 'skill_not_available', 403],
    [scoped, 'plugin-owned', 'workflows/task.js', conv, 'skill_not_available', 403],
    [scoped, 'tier-hub', 'workflows/missing.js', conv, 'not_found', 404],
    [scoped, 'tier-hub', 'workflows/run.js', { ...conv, nodeId: 'local' }, 'validation_error', 400],
    [scoped, '../bad', 'workflows/run.js', conv, 'validation_error', 400],
    [scoped, 'tier-hub', '../escape.js', conv, 'validation_error', 400],
    [standalone, 'tier-node', 'workflows/check.js', { ...limited, cwd: ws }, 'skill_not_available', 403],
    [standalone, 'tier-hub', 'workflows/run.js', { profileId: 'missing' }, 'profile_not_found', 404],
    [standalone, 'plugin-owned', 'workflows/task.js', undefined, 'skill_not_available', 403],
    [standalone, 'tier-node', 'workflows/check.js', { cwd: 'relative/ws' }, 'validation_error', 400],
  ] as const) {
    await assertRejectsCode(() => service.readForHost(skill, path, scope), code, status)
  }
  const offEnv = await createSkillEnv(t, { online: () => false })
  await assertRejectsCode(() => offEnv.scopedSkills.readForHost('tier-node', 'workflows/check.js', { nodeId: 'remote-1', cwd: ws }), 'node_offline', 409)

  // 2. load_skill progressive folding, *.gz filter, Hub/node parity, symlink/node_modules block, 403 guard
  const secretToken = 'sk-dir-secret-999'
  const kitWs = allocTempDir(t, 'helmx-skill-tree-ws-'); const outside = allocTempDir(t, 'helmx-skill-tree-outside-')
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

  const nScan = await kEnv.scopedSkills.listCatalog({ nodeId: 'remote-1', cwd: kitWs })
  assert.equal(nScan.nodeUnavailable, undefined)
  const rSum = nScan.skills.find((s) => s.id === 'remote-kit')!
  assert.equal(rSum.references.some((r) => r.endsWith('.gz')), false)
  for (const r of ['helmx/plugins/app/src/helper.ts', 'helmx/plugins/app/src/View.tsx', 'helmx/plugins/app/dist-client/client.mjs', 'helmx/plugins/app/dist-client/manifest.json']) assert.ok(rSum.references.includes(r))

  kEnv.conversations.set(10, makeConv(10, { nodeId: 'remote-1', cwd: kitWs }))
  const expectedRoot = [
    '<skill_files>', 'helmx/kit.json',
    'helmx/profiles/reviewer/SYSTEM.md', 'helmx/profiles/reviewer/profile.json', 'helmx/templates/templates.json',
    'references/guide.md', 'workflows/audit.js',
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
  const base = allocTempDir(t, 'helmx-project-skills-')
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
  assert.deepEqual(catalog.shadowedNodeSkillIds, ['review'])
  assertSameFsPath(catalog.skills.find(({ id }) => id === 'parent-agents')?.sourceRoot, join(repo, 'packages', '.agents', 'skills'))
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

  const plain = allocTempDir(t, 'helmx-plain-skills-')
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
  const base = allocTempDir(t, 'helmx-restricted-skills-')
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
  const machineTarget = makeSkillFixtureDir(join(repo, 'shared'), 'machine-escape', SKILL_MD('Machine Escape', 'unrestricted only'), {})
  symlinkSync(machineTarget, join(machineRoot, 'machine-escape'), 'junction')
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

  const kits = await scoped.listSkillSources({ conversationId: 3 })
  assert.equal(kits.find(({ summary }) => summary.id === 'contained')?.directory, await realpath(contained))
  const remoteKits = await scoped.listSkillSources({ conversationId: 1 })
  const remoteRead = remoteKits.find(({ summary }) => summary.id === 'contained')?.readRemoteFile
  assert.ok(remoteRead)
  assert.equal(await remoteRead('helmx/kit.json'), '{"schemaVersion":1}')
  symlinkSync(join(contained, 'helmx'), join(contained, 'linked-helmx'), 'junction')
  assert.equal(await scoped.readForHost('contained', 'linked-helmx/kit.json', { conversationId: 1 }), '{"schemaVersion":1}')
  await assertRejectsCode(() => remoteRead('linked-helmx/kit.json'), 'skill_path_escape')
  assert.equal((await scoped.listSkillSources({ conversationId: 1 })).find(({ summary }) => summary.id === 'machine-skill')?.directory, undefined)
  assert.equal((await scoped.readScoped({ skillId: 'machine-skill', conversationId: 1 })).text, SKILL_MD('Machine', 'machine scope'))

  await env.profiles.save({ id: 'locked-whitelist', restrictToCwd: true, skills: ['contained'] })
  env.conversations.set(4, makeConv(4, { nodeId: 'remote-1', cwd: cwdAlias, profileId: 'locked-whitelist' }))
  const coordinate = { nodeId: 'remote-1', cwd: cwdAlias }
  assert.deepEqual((await scoped.listCatalog(coordinate, 4)).skills.map(({ id }) => id), ['contained'])
  assert.deepEqual((await scoped.listSkillSources(coordinate, 4)).map(({ summary }) => summary.id), ['contained'])
  assert.deepEqual(await scoped.listSkillSources({}, 4), [])
  await assertRejectsCode(() => scoped.readScoped({ ...coordinate, skillId: 'workspace-skill' }, 4), 'skill_not_available')
  await assertRejectsCode(() => scoped.readHubForCaller('hub-skill', 'workflows/run.js', 4), 'skill_not_available')
})


test('a readable skill body remains available when its reference directory cannot be indexed', async (t) => {
  const cwd = allocTempDir(t, 'helmx-skill-reference-permissions-')
  const body = SKILL_MD('Entry', 'readable')
  const skillDir = writeNodeSkill(cwd, 'entry', body, { 'references/guide.md': 'guide' })
  const env = await createSkillEnv(t, {
    envFor: () => {
      const real = new NodeExecutionEnv({ cwd })
      return Object.assign(real, {
        listDir: async (path: string, context: typeof BACKGROUND_CONTEXT) => sameFileSystemPath(path, join(skillDir, 'references'))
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

test('a shared profile discovers skills in each conversation directory and switching profiles reapplies the allowlist in place', async t => {
  const kernel = await openTestRuntime(t)
  await kernel.profiles.save({ id: 'reviewer', restrictToCwd: true, skills: ['review'] })
  await kernel.profiles.save({ id: 'chat', skills: [] })
  const conversations = []
  for (const name of ['alpha', 'beta']) {
    const cwd = allocTempDir(t, `helmx-skills-${name}-`)
    const text = SKILL_MD('Review', name)
    writeNodeSkill(cwd, 'review', text)
    const conversation = await kernel.conversations.createConversation({ profileId: 'reviewer', cwd })
    conversations.push({ conversation, text })
  }
  for (const { conversation, text } of conversations) {
    const { id, cwd, nodeId } = conversation
    const load = () => kernel.scopedSkills.loadSkillForConversation(id, { skillId: 'review' })
    assert.equal((await load()).text, text)
    const updated = await kernel.conversations.updateConversation(id, { profileId: 'chat' })
    assert.deepEqual([updated.nodeId, updated.cwd], [nodeId, cwd])
    assert.deepEqual((await kernel.scopedSkills.listCatalog({ conversationId: id })).skills, [])
    await assertRejectsCode(load, 'skill_not_available', 403)
  }
})

test('managed registration and plugin lifecycle control visibility across scoped and Hub reads', async (t) => {
  const cwd = allocTempDir(t, 'helmx-managed-skill-project-')
  const kernel = await openTestRuntime(t, { cwd, autoResume: false })
  const pluginId = 'skill-state-probe'
  const id = 'lifecycle-guide'
  const project = `---\nname: Project guide\nmanagedByPlugin: ${pluginId}\n---\nproject body\n`
  const managed = `---\nname: Plugin guide\nmanagedByPlugin: ${pluginId}\n---\nmanaged body\n`
  writeNodeSkill(cwd, id, project, { 'references/project.md': 'project only' })
  writeNodeSkill(cwd, 'helmx-cli', SKILL_MD('Fake CLI', 'project copy'))
  writeHubSkill(kernel.dataDir, 'forged-core', '---\nname: forged\nmanagedByPlugin: core:host\n---\nnot registered\n')
  const managedDir = join(kernel.dataDir, 'skills', id)
  let declare = true
  await kernel.plugins.register({ id: pluginId, name: 'Skill state probe', definePlugin(ctx) {
    ctx.service({ id: 'skill-probe', async start() {
      if (declare) await ctx.host.skills.ensureSkill({ id, skillMd: managed, references: { 'managed.md': 'managed only' } })
    }, stop() {} })
  } })
  await kernel.start()
  symlinkSync(managedDir, join(cwd, NODE_SKILLS_RELATIVE_DIR, 'managed-alias'), 'junction')
  const conversation = await kernel.conversations.createConversation({ cwd })
  const scope = { conversationId: conversation.id }
  const scoped = kernel.scopedSkills
  const get = async (id: string) => (await scoped.listCatalog(scope)).skills.find((skill) => skill.id === id)
  assert.equal((await get('helmx-cli'))?.managedByPlugin, 'core:host')
  assert.equal(await get('forged-core'), undefined)
  assert.equal(await get('managed-alias'), undefined)
  assert.equal((await get(id))?.origin?.owner, pluginId)
  assert.equal((await scoped.loadSkillForConversation(conversation.id, { skillId: id })).text, managed)
  await assertRejectsCode(() => scoped.readScoped({ ...scope, skillId: id, path: 'references/project.md' }), 'not_found')

  const managedFile = join(managedDir, 'SKILL.md')
  const retiredFile = join(managedDir, 'retired.md')
  renameSync(managedFile, retiredFile)
  assert.equal(await get(id), undefined)
  await assertRejectsCode(() => scoped.readScoped({ ...scope, skillId: id }), 'skill_discovery_failed', 502)
  await assertRejectsCode(() => scoped.listSkillSources(scope), 'skill_discovery_failed', 502)
  renameSync(retiredFile, managedFile)

  await kernel.plugins.disable(pluginId)
  assert.equal((await get(id))?.managedByPlugin, undefined)
  assert.equal((await get(id))?.origin?.kind, 'project')
  assert.equal(await get('managed-alias'), undefined)
  assert.equal((await scoped.readScoped({ ...scope, skillId: id })).text, project)
  assert.equal((await scoped.listHub()).some((skill) => skill.id === id), false)
  await assertRejectsCode(() => scoped.readHubForCaller(id, undefined), 'skill_not_available', 403)

  declare = false
  await kernel.plugins.enable(pluginId)
  assert.equal((await scoped.readScoped({ ...scope, skillId: id })).text, project)
  await kernel.plugins.disable(pluginId)
  declare = true
  await kernel.plugins.enable(pluginId)
  assert.equal((await scoped.readScoped({ ...scope, skillId: id })).text, managed)
})

test('canonical claims are ranked globally and companion reads stay inside the winning bundle', async (t) => {
  const root = allocTempDir(t, 'helmx-skill-global-rank-')
  const cwd = join(root, 'repo', 'app')
  const hubAgents = join(root, 'hub-home', '.agents', 'skills')
  const env = await createSkillEnv(t, { hubAgents, redact: (s) => s.replaceAll('private-pack', '[REDACTED]') })
  const machineRoot = join(env.homeDir, '.helmx', 'skills')
  const files = (label: string) => ({ 'workflows/run.js': label, 'helmx/kit.json': label })
  const project = writeNodeSkill(cwd, 'shared', SKILL_MD('Project', 'first'), files('project'))
  const machine = makeSkillFixtureDir(machineRoot, 'shared', SKILL_MD('Machine', 'second'), { ...files('machine'), 'workflows/machine-only.js': 'lower' })
  const hub = writeHubSkill(env.dataDir, 'shared', SKILL_MD('Hub', 'third'), files('hub'))
  makeSkillFixtureDir(hubAgents, 'shared', SKILL_MD('Hub agents', 'last'), files('hub-agents'))
  env.conversations.set(1, makeConv(1, { nodeId: 'remote-1', cwd }))
  const scoped = env.scopedSkills
  const projectScope = { conversationId: 1 }
  const nodeScope = { nodeId: 'remote-1' }
  const selection = async (scope: { conversationId: number } | { nodeId: string }, expected: string, origins: string[]) => {
    const catalog = await scoped.listCatalog(scope)
    const winner = catalog.skills.find(({ id }) => id === 'shared')!
    assert.deepEqual(winner.shadowed?.map(({ kind }) => kind), origins)
    assert.equal(await scoped.readForHost('shared', 'workflows/run.js', scope), expected)
    const kit = (await scoped.listSkillSources(scope)).find(({ summary }) => summary.id === 'shared')!
    assert.equal(await kit.readRemoteFile?.('helmx/kit.json'), expected)
  }
  await selection(projectScope, 'project', ['machine', 'hub-custom', 'hub-agents'])
  await selection(nodeScope, 'machine', ['hub-custom', 'hub-agents'])
  assert.equal(await scoped.readForHost('shared', 'workflows/run.js'), 'hub')
  assert.equal((await scoped.listSkillSources({})).find(({ summary }) => summary.id === 'shared')?.directory, await realpath(hub))
  await assertRejectsCode(() => scoped.readScoped({ ...projectScope, skillId: 'shared', path: 'workflows/machine-only.js' }), 'not_found')

  const localScope = { nodeId: 'local', cwd }
  const repo = join(root, 'repo')
  const parentSkills = join(repo, '.helmx', 'skills')
  const agentProject = join(cwd, '.agents', 'skills')
  writeFileSync(join(repo, '.git'), 'gitdir: ../metadata\n')
  mkdirSync(parentSkills, { recursive: true })
  mkdirSync(agentProject, { recursive: true })
  symlinkSync(project, join(agentProject, 'shared'), 'junction')
  symlinkSync(machine, join(parentSkills, 'shared'), 'junction')
  symlinkSync(machine, join(parentSkills, 'z-machine-alias'), 'junction')
  const packaged = makeSkillFixtureDir(join(root, 'private-pack'), 'backing', SKILL_MD('Packaged', 'linked'), files('package'))
  symlinkSync(packaged, join(cwd, NODE_SKILLS_RELATIVE_DIR, 'a-packaged'), 'junction')
  symlinkSync(packaged, join(cwd, NODE_SKILLS_RELATIVE_DIR, 'recover'), 'junction')
  writeHubSkill(env.dataDir, 'recover', SKILL_MD('Alternative', 'different directory'), files('alternative'))
  const local = await scoped.listCatalog(localScope)
  const packed = local.skills.find(({ id }) => id === 'a-packaged')!
  assert.equal(packed.origin?.resolvedDirectory, (await realpath(packaged)).replace('private-pack', '[REDACTED]'))
  assert.match(packed.origin?.path ?? '', /a-packaged$/)
  const shadowed = local.skills.find(({ id }) => id === 'shared')?.shadowed
  assert.deepEqual(shadowed?.map(({ kind }) => kind), ['project', 'hub-custom', 'hub-agents'])
  assertSameFsPath(shadowed?.[0]?.path, join(parentSkills, 'shared'))
  assert.equal(await scoped.readForHost('recover', 'workflows/run.js', localScope), 'alternative')
  assert.equal(await scoped.readForHost('z-machine-alias', 'workflows/run.js', localScope), 'machine')
  assert.equal(local.skills.find(({ id }) => id === 'recover')?.name, 'Alternative')

  // A disconnected execution node cannot establish that the Hub copy is the winner.
  const offline = await createSkillEnv(t, { dataDir: env.dataDir, hubAgents, online: () => false })
  assert.equal((await offline.scopedSkills.listCatalog(nodeScope)).skills.find(({ id }) => id === 'shared')?.origin?.path, hub)
  await assertRejectsCode(() => offline.scopedSkills.readScoped({ ...nodeScope, skillId: 'shared' }), 'node_offline', 409)
  await assertRejectsCode(() => offline.scopedSkills.listSkillSources(nodeScope), 'node_offline', 409)
})

test('Hub scopes use the Hub libraries without a separate local machine scan', async (t) => {
  const homeDir = allocTempDir(t, 'helmx-shared-skill-home-')
  const dataDir = join(homeDir, '.helmx')
  const hubAgents = join(homeDir, '.agents', 'skills')
  const cwd = join(homeDir, 'repo')
  writeNodeSkill(cwd, 'same', SKILL_MD('Project', 'preferred'))
  writeHubSkill(dataDir, 'same', SKILL_MD('Machine Helmx', 'same data root'))
  makeSkillFixtureDir(hubAgents, 'same', SKILL_MD('Machine Agents', 'same shared root'), {})
  const localScans: string[] = []
  const env = await createSkillEnv(t, { dataDir, homeDir, hubAgents, envFor: () => {
    const base = new NodeExecutionEnv({ cwd })
    return Object.assign(Object.create(base) as ExecutionEnv, {
      listDir: async (path: string, ctx: typeof BACKGROUND_CONTEXT) => { localScans.push(path); return base.listDir(path, ctx) },
    })
  } })
  const list = await env.scopedSkills.listCatalog({ nodeId: 'local', cwd })
  const skill = list.skills.find(({ id }) => id === 'same')!
  assert.deepEqual(skill.shadowed?.map(({ kind, path }) => [kind, path]), [['hub-custom', join(dataDir, 'skills', 'same')], ['hub-agents', join(hubAgents, 'same')]])
  assert.equal(localScans.includes(hubAgents), false)
  assert.equal(localScans.includes(join(dataDir, 'skills')), false)
})


test('a failed higher-priority alias claim cannot silently select a different skill bundle', async (t) => {
  const repo = allocTempDir(t, 'helmx-skill-alias-read-')
  const cwd = join(repo, 'app')
  const projectAgents = join(cwd, '.agents', 'skills')
  const high = writeNodeSkill(cwd, 'a', SKILL_MD('High', 'first'))
  const linked = join(repo, 'linked')
  makeSkillFixtureDir(repo, 'linked', SKILL_MD('Linked', 'middle'), { 'workflows/run.js': 'linked body' })
  const low = writeNodeSkill(repo, 'b', SKILL_MD('Low', 'last'), { 'workflows/run.js': 'low body' })
  mkdirSync(projectAgents, { recursive: true })
  symlinkSync(linked, join(projectAgents, 'a'), 'junction')
  symlinkSync(linked, join(projectAgents, 'b'), 'junction')
  writeFileSync(join(repo, '.git'), 'gitdir: ../metadata\n')
  let deny = true
  const env = await createSkillEnv(t, { envFor: () => {
    const base = new NodeExecutionEnv({ cwd })
    return Object.assign(Object.create(base) as ExecutionEnv, {
      openBinaryReader: async (path: string, options: { noFollow?: boolean } | undefined, context: typeof BACKGROUND_CONTEXT) =>
        deny && sameFileSystemPath(path, join(high, 'SKILL.md'))
          ? { ok: false as const, error: new FileError('permission_denied', 'EACCES', path) }
          : base.openBinaryReader(path, options, context),
    })
  } })
  const scope = { nodeId: 'local', cwd }
  const partial = await env.scopedSkills.listCatalog(scope)
  const b = partial.skills.find(({ id }) => id === 'b')
  assertSameFsPath(b?.origin?.path, low)
  assert.equal(b?.shadowed, undefined)
  assert.match(partial.nodeUnavailable ?? '', /permission_denied/)
  await assertRejectsCode(() => env.scopedSkills.readForHost('b', 'workflows/run.js', scope), 'node_skill_read_failed')
  deny = false
  assert.equal(await env.scopedSkills.readForHost('b', 'workflows/run.js', scope), 'linked body')
})
