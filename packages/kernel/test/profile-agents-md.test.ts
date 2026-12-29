/**
 * Workspace `AGENTS.md` injection & `TurnContextAssembler` tests: local/remote POSIX & Win32
 * bounded `openBinaryReader({ noFollow: true })` handle discipline, redaction, truncation,
 * offline/unwired diagnostics, HookBridge `load_skill` stripping, and `<runtime_environment>`.
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { HelmxError, type ConversationSummary } from '@helmx/protocol'
import { FileError, type BinaryReader, type ExecutionEnv, type FileErrorCode, type FileInfo, type Result } from '@earendil-works/pi-durable/env'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { ProfileService, SkillService } from '@helmx/platform'
import { AGENTS_MD_FILENAME, MAX_AGENTS_MD_BYTES, MAX_AGENTS_MD_CHARS, computeAgentsMdSection, type AgentsMdHostPort } from '../src/runtime/agents-md.js'
import { ScopedSkillService } from '../src/runtime/scoped-skills.js'
import { PRE_HOOK_PROFILE_SECTION_IDS, TurnContextAssembler } from '../src/runtime/turn-context.js'
import { HookBridge, prepareToolResultWith } from '../src/runtime/hook-bridge.js'
import { makeConversationSummary, type CleanupRegistrar } from './helpers.js'

const makeConv = (id: number, over: Partial<ConversationSummary> = {}) => makeConversationSummary({ id, ...over })
const freshWs = () => mkdtempSync(join(tmpdir(), 'helmx-kernel-agents-ws-'))
const fileInfoOf = (path: string, over: Partial<FileInfo> = {}): FileInfo => ({ name: AGENTS_MD_FILENAME, path, kind: 'file', size: 128, mtimeMs: 0, ...over })

async function makeEnv(t: CleanupRegistrar, workspace: string, opts: {
  online?: (nodeId: string) => boolean; envFor?: (nodeId: string, cwd: string) => ExecutionEnv; redact?: (s: string) => string
} = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'helmx-kernel-agents-'))
  t.onTestFinished(() => { rmSync(dataDir, { recursive: true, force: true }); rmSync(workspace, { recursive: true, force: true }) })
  const profiles = new ProfileService(dataDir); await profiles.ensureDefault()
  const skills = new SkillService(dataDir, [])
  const envCalls: Array<{ nodeId: string; cwd: string }> = []
  const notifications: Array<{ title: string; body: string }> = []
  const executionEnv = (nodeId: string, cwd: string) => { envCalls.push({ nodeId, cwd }); return opts.envFor ? opts.envFor(nodeId, cwd) : new NodeExecutionEnv({ cwd }) }
  const isNodeOnline = opts.online ?? (() => true)
  const redact = opts.redact ?? ((s: string) => s)
  const scopedSkills = new ScopedSkillService({ skills, profiles, getConversation: (id) => makeConv(id, { cwd: workspace }), executionEnv, redact, isNodeOnline, isNodeRegistered: () => true, listPlugins: () => [] })
  const assembler = new TurnContextAssembler({ profiles, scopedSkills, executionEnv, isNodeOnline, redact, notifyWarning: (n) => { notifications.push(n) } })
  return { dataDir, workspace, profiles, assembler, envCalls, notifications }
}

async function assembleTurn(env: Awaited<ReturnType<typeof makeEnv>>, cwd: string, over: Partial<ConversationSummary> = {}, loadSkillActive = true) {
  const prep = await env.assembler.prepare(makeConv(1, { cwd, ...over }))
  return env.assembler.applyPostSections(env.assembler.applyPreSections([], prep.preSections), prep.resolvePostSections(loadSkillActive))
}

interface FakeHandle {
  infos?: Array<Result<FileInfo, FileError>>; read?: (o: number, l: number) => Result<Uint8Array, FileError>
  bytes?: Uint8Array; text?: string; kind?: FileInfo['kind']; size?: number; mtimeMs?: number; closeError?: unknown
}
type FakeEnv = ExecutionEnv & { calls: Array<{ op: string; path?: string; noFollow?: boolean }>; readLengths: number[] }

const isSkillsRoot = (p: string) => /(?:^|[\\/])\.(?:helmx|agents)[\\/]skills$/.test(p)

function fakeEnv(stages: { canonicalPath?: (p: string) => Result<string, FileError>; openBinaryReader?: (p: string) => Result<FakeHandle, FileError> } = {}): FakeEnv {
  const calls: Array<{ op: string; path?: string; noFollow?: boolean }> = []
  const readLengths: number[] = []
  const enc = new TextEncoder()
  const env = {
    calls, readLengths,
    async canonicalPath(p: string) {
      if (isSkillsRoot(p)) return { ok: false as const, error: new FileError('not_found', 'ENOENT', p) }
      if (!p.endsWith(AGENTS_MD_FILENAME)) return { ok: true as const, value: p }
      calls.push({ op: 'canonicalPath', path: p })
      return stages.canonicalPath ? stages.canonicalPath(p) : { ok: true as const, value: p }
    },
    async listDir(p: string) {
      if (isSkillsRoot(p)) return { ok: false as const, error: new FileError('not_found', 'ENOENT', p) }
      throw new Error(`unexpected listDir: ${p}`)
    },
    async openBinaryReader(p: string, opts?: { noFollow?: boolean }): Promise<Result<BinaryReader, FileError>> {
      calls.push({ op: 'openBinaryReader', path: p, noFollow: opts?.noFollow === true })
      const opened = stages.openBinaryReader ? stages.openBinaryReader(p) : { ok: true as const, value: { text: '# default\n' } }
      if (!opened.ok) return opened
      const s = opened.value
      const bytes = s.bytes ?? enc.encode(s.text ?? '')
      const infos = [...(s.infos ?? [])]
      let closed = false
      return {
        ok: true,
        value: {
          async info() {
            calls.push({ op: 'info' })
            if (closed) return { ok: false, error: new FileError('invalid', 'closed', p) }
            if (infos.length > 1) return infos.shift()!
            if (infos.length === 1) return infos[0]!
            return { ok: true, value: { name: AGENTS_MD_FILENAME, path: p, kind: s.kind ?? 'file', size: s.size ?? bytes.byteLength, mtimeMs: s.mtimeMs ?? 1_000 } }
          },
          async read(off, len) {
            calls.push({ op: 'read' }); readLengths.push(len)
            if (len > MAX_AGENTS_MD_BYTES + 1) throw new Error(`oversized read ${len}`)
            if (closed) return { ok: false, error: new FileError('invalid', 'closed', p) }
            return s.read ? s.read(off, len) : { ok: true, value: bytes.subarray(off, Math.min(off + len, bytes.byteLength)) }
          },
          async scanLines() { throw new Error('unexpected scanLines') },
          async close() { calls.push({ op: 'close' }); closed = true; if (s.closeError !== undefined) throw s.closeError },
        },
      }
    },
    async readTextFile(p: string) { calls.push({ op: 'readTextFile', path: p }); throw new Error(`unexpected readTextFile: ${p}`) },
    async fileInfo(p: string) {
      if (/(?:^|[\\/])\.git$/.test(p)) return { ok: false as const, error: new FileError('not_found', 'ENOENT', p) }
      calls.push({ op: 'fileInfo', path: p })
      throw new Error(`unexpected fileInfo: ${p}`)
    },
  }
  return env as unknown as FakeEnv
}

const hostOf = (env: ExecutionEnv, over: Partial<AgentsMdHostPort> = {}): AgentsMdHostPort => ({
  executionEnv: () => env, redact: (s) => s, nodeIpc: { isOnline: () => true }, ...over,
})

test('TurnContextAssembler local AGENTS.md: ordering, live reload, omission, redaction, truncation, oversized, unwired, and runtime-env', async (t) => {
  // Ordering + live reload
  const ws = freshWs()
  writeFileSync(join(ws, AGENTS_MD_FILENAME), '# 项目约定\n\n所有提交使用中文 Conventional Commits。\n')
  const env = await makeEnv(t, ws)
  mkdirSync(join(env.dataDir, 'skills', 'hub-sample'), { recursive: true })
  writeFileSync(join(env.dataDir, 'skills', 'hub-sample', 'SKILL.md'), '---\nname: Hub Sample\ndescription: d\n---\n# H\n')

  const s1 = await assembleTurn(env, ws)
  const ids = s1.map((s) => s.id)
  assert.ok(ids.indexOf('profile.system') < ids.indexOf('profile.agents') && ids.indexOf('profile.agents') < ids.indexOf('profile.skills'))
  const a1 = s1.find((s) => s.id === 'profile.agents')!
  assert.ok(a1.text.startsWith(`<project_instructions path="${join(ws, AGENTS_MD_FILENAME)}">\n`) && a1.text.endsWith('</project_instructions>') && a1.text.includes('Conventional Commits'))
  assert.equal(s1.some((s) => s.id === 'profile.agents-unavailable'), false)

  writeFileSync(join(ws, AGENTS_MD_FILENAME), '# 新约定\n\n禁止 force push。\n')
  const a2 = (await assembleTurn(env, ws)).find((s) => s.id === 'profile.agents')!
  assert.ok(a2.text.includes('禁止 force push。') && !a2.text.includes('Conventional Commits'))

  // Missing / blank / directory omitted
  for (const setup of [() => {}, (w: string) => writeFileSync(join(w, AGENTS_MD_FILENAME), '   \n\t\n'), (w: string) => mkdirSync(join(w, AGENTS_MD_FILENAME))]) {
    const w = freshWs(); setup(w)
    const e = await makeEnv(t, w)
    const sec = await assembleTurn(e, w)
    assert.equal(sec.some((s) => s.id === 'profile.agents' || s.id === 'profile.agents-unavailable'), false)
  }

  // Secret redaction
  const secWs = freshWs()
  writeFileSync(join(secWs, AGENTS_MD_FILENAME), '部署令牌：FAKE_SECRET_TOKEN_42\n')
  const secEnv = await makeEnv(t, secWs, { redact: (s) => s.replaceAll('FAKE_SECRET_TOKEN_42', 'REDACTED_MARKER') })
  const secAgents = (await assembleTurn(secEnv, secWs)).find((s) => s.id === 'profile.agents')!
  assert.ok(secAgents.text.includes('REDACTED_MARKER') && !secAgents.text.includes('FAKE_SECRET_TOKEN_42'))

  // Char truncation over MAX_AGENTS_MD_CHARS
  const longWs = freshWs()
  const long = `${'约'.repeat(500)}\n`.repeat(MAX_AGENTS_MD_CHARS / 500 + 2)
  writeFileSync(join(longWs, AGENTS_MD_FILENAME), long)
  const longText = (await assembleTurn(await makeEnv(t, longWs), longWs)).find((s) => s.id === 'profile.agents')!.text
  const note = `[helmx notice: AGENTS.md exceeded the ${MAX_AGENTS_MD_CHARS}-character limit; showing the first ${MAX_AGENTS_MD_CHARS} characters above]`
  assert.ok(longText.includes(note))
  const body = longText.slice(`<project_instructions path="${join(longWs, AGENTS_MD_FILENAME)}">\n`.length, longText.length - `\n${note}\n</project_instructions>`.length)
  assert.equal(body, long.slice(0, MAX_AGENTS_MD_CHARS))

  // Oversized local file (> MAX_AGENTS_MD_BYTES) + unwired executionEnv
  const bigWs = freshWs()
  writeFileSync(join(bigWs, AGENTS_MD_FILENAME), Buffer.alloc(MAX_AGENTS_MD_BYTES + 1, 0x61))
  const bigSecs = await assembleTurn(await makeEnv(t, bigWs), bigWs)
  const bigUnavail = bigSecs.find((s) => s.id === 'profile.agents-unavailable')!
  assert.ok(bigUnavail.text.includes(`${MAX_AGENTS_MD_BYTES + 1} bytes`) && bigUnavail.text.includes(`exceeding the ${MAX_AGENTS_MD_BYTES}-byte read limit`) && !bigSecs.some((s) => s.id === 'profile.agents'))

  const unwiredEnv = await makeEnv(t, ws, { envFor: () => { throw new HelmxError('unsupported', 'host.executionEnv missing', 501) } })
  const uwSecs = await assembleTurn(unwiredEnv, ws)
  assert.ok(uwSecs.find((s) => s.id === 'profile.agents-unavailable')!.text.includes('(unsupported)') && !uwSecs.some((s) => s.id === 'profile.agents'))

  // profile.runtime-env is byte-constant and XML-escaped
  assert.equal(PRE_HOOK_PROFILE_SECTION_IDS.has('profile.runtime-env'), true)
  const rtEnv = await makeEnv(t, ws, { online: () => false })
  const c1 = makeConv(1, { cwd: ws, nodeId: 'local', ownedBy: 'human' })
  const rt1 = (await rtEnv.assembler.prepare(c1)).preSections.find((s) => s.id === 'profile.runtime-env')!
  const rt2 = (await rtEnv.assembler.prepare(c1)).preSections.find((s) => s.id === 'profile.runtime-env')!
  assert.equal(rt1.text, rt2.text)
  assert.equal(rt1.text, `<runtime_environment node="local" cwd="${ws}" ownedBy="human" />`)
  const rtSp = (await rtEnv.assembler.prepare(makeConv(2, { nodeId: 'gpu&"1"', cwd: '/srv/a&b/<repo>"x"', ownedBy: 'helmx' }))).preSections.find((s) => s.id === 'profile.runtime-env')
  assert.equal(rtSp?.text, '<runtime_environment node="gpu&amp;&quot;1&quot;" cwd="/srv/a&amp;b/&lt;repo&gt;&quot;x&quot;" ownedBy="helmx" />')
})

test('remote node AGENTS.md & computeAgentsMdSection: Win32/POSIX joins, offline, bounded handle invariants, and error redaction', async (t) => {
  // Win32 & POSIX remote paths with noFollow
  for (const [workspace, nodeId, expectedPath] of [['C:\\repo', 'remote-1', 'C:\\repo\\AGENTS.md'], ['/srv/app', 'remote-2', '/srv/app/AGENTS.md']] as const) {
    const fe = fakeEnv({ openBinaryReader: () => ({ ok: true, value: { text: '# 远端约定\n' } }) })
    const env = await makeEnv(t, freshWs(), { envFor: () => fe })
    const secs = await assembleTurn(env, workspace, { nodeId })
    assert.ok(secs.find((s) => s.id === 'profile.agents')!.text.includes(`<project_instructions path="${expectedPath}">`))
    const opens = fe.calls.filter((c) => c.op === 'openBinaryReader')
    assert.deepEqual(opens.map((c) => [c.path, c.noFollow]), [[expectedPath, true]])
    assert.equal(fe.calls.some((c) => c.op === 'readTextFile'), false)
  }

  // Offline & isOnline throwing node_ipc_unavailable
  const offEnv = await makeEnv(t, freshWs(), { online: (id) => id !== 'remote-1', envFor: () => { throw new Error('must not call') } })
  const offSecs = await assembleTurn(offEnv, '/srv/app', { nodeId: 'remote-1' })
  assert.ok(offSecs.find((s) => s.id === 'profile.agents-unavailable')!.text.includes('Target node remote-1 is currently offline') && offEnv.envCalls.length === 0)

  const ipcEnv = await makeEnv(t, freshWs(), { online: () => { throw new HelmxError('node_ipc_unavailable', 'EnvFabric IPC unavailable', 501) }, envFor: () => { throw new Error('must not call') } })
  assert.ok((await assembleTurn(ipcEnv, '/srv/app', { nodeId: 'remote-1' })).find((s) => s.id === 'profile.agents-unavailable')!.text.includes('node_ipc_unavailable') && ipcEnv.envCalls.length === 0)

  // Table-driven bounded handle & error invariants
  const opsOf = (fe: FakeEnv) => fe.calls.map((c) => c.op)
  const cases: Array<[string, Parameters<typeof fakeEnv>[0], string, string[]?, ((fe: FakeEnv, txt: string) => void)?]> = [
    ['permission_denied', { openBinaryReader: (p) => ({ ok: true, value: { read: () => ({ ok: false, error: new FileError('permission_denied', `EACCES ${p}`, p) }) } }) }, '(permission_denied)'],
    ['throw node_offline', { openBinaryReader: () => ({ ok: true, value: { read: () => { throw new HelmxError('node_offline', 'disconnected', 409) } } }) }, '(node_offline)', ['canonicalPath', 'openBinaryReader', 'info', 'read', 'close']],
    ['close error redacted', { openBinaryReader: () => ({ ok: true, value: { text: '# x\n', closeError: new Error('close 失败 SECRET_c1') } }) }, '[REDACTED]', ['canonicalPath', 'openBinaryReader', 'info', 'read', 'info', 'close'], (_fe, txt) => assert.equal(txt.includes('SECRET_c1'), false)],
    ['oversized info skips read', { openBinaryReader: () => ({ ok: true, value: { size: MAX_AGENTS_MD_BYTES + 1, mtimeMs: 5 } }) }, `${MAX_AGENTS_MD_BYTES + 1} bytes`, ['canonicalPath', 'openBinaryReader', 'info', 'close']],
    ['growth during read', { openBinaryReader: () => ({ ok: true, value: { infos: [{ ok: true, value: fileInfoOf('/srv/app/AGENTS.md', { size: 1, mtimeMs: 1 }) }], read: () => ({ ok: true, value: new Uint8Array(MAX_AGENTS_MD_BYTES + 1) }) } }) }, `read ${MAX_AGENTS_MD_BYTES + 1} bytes, exceeding`, undefined, (fe) => assert.deepEqual(fe.readLengths, [MAX_AGENTS_MD_BYTES + 1])],
    ['invalid FIFO', { openBinaryReader: (p) => ({ ok: false, error: new FileError('invalid', 'Not a regular file', p) }) }, '(invalid)', ['canonicalPath', 'openBinaryReader']],
    ['directory kind', { openBinaryReader: () => ({ ok: true, value: { kind: 'directory' } }) }, 'not a regular file (kind=directory)', ['canonicalPath', 'openBinaryReader', 'info', 'close']],
    ['ELOOP symlink', { canonicalPath: () => ({ ok: true, value: '/srv/shared/AGENTS.md' }), openBinaryReader: (p) => ({ ok: false, error: new FileError('invalid', 'ELOOP', p) }) }, 'ELOOP'],
    ['mtime shift', { openBinaryReader: () => ({ ok: true, value: { text: 'stable!', infos: [{ ok: true, value: fileInfoOf('/srv/app/AGENTS.md', { size: 7, mtimeMs: 1 }) }, { ok: true, value: fileInfoOf('/srv/app/AGENTS.md', { size: 7, mtimeMs: 2 }) }] } }) }, 'mtime 1 -> 2'],
    ['short read', { openBinaryReader: () => ({ ok: true, value: { text: '0123456789', read: (o, l) => ({ ok: true, value: new TextEncoder().encode('0123456789').subarray(o, Math.min(o + l, 7)) }) } }) }, 'read 7 bytes, mismatching stable size 10'],
  ]
  for (const [label, stages, needle, expectedOps, extra] of cases) {
    const fe = fakeEnv(stages)
    const env = await makeEnv(t, freshWs(), { redact: (s) => s.replaceAll('SECRET_c1', '[REDACTED]'), envFor: () => fe })
    const txt = (await assembleTurn(env, '/srv/app', { nodeId: 'remote-1' })).find((s) => s.id === 'profile.agents-unavailable')!.text
    assert.ok(txt.includes(needle), `${label}: ${txt}`)
    if (expectedOps) assert.deepEqual(opsOf(fe), expectedOps, label)
    extra?.(fe, txt)
  }

  // Symlink canonicalization & UTF-8 emoji preservation
  const linkFe = fakeEnv({ canonicalPath: () => ({ ok: true, value: '/srv/shared/AGENTS.md' }), openBinaryReader: () => ({ ok: true, value: { text: '# 约定 𠮷 🚀 конец\n' } }) })
  const linkSecs = await assembleTurn(await makeEnv(t, freshWs(), { envFor: () => linkFe }), '/repo', { nodeId: 'remote-1' })
  assert.ok(linkSecs.find((s) => s.id === 'profile.agents')!.text.includes('<project_instructions path="/repo/AGENTS.md">\n# 约定 𠮷 🚀 конец\n\n</project_instructions>'))
  assert.deepEqual(linkFe.calls.filter((c) => c.op === 'openBinaryReader').map((c) => c.path), ['/srv/shared/AGENTS.md'])

  // Pure computeAgentsMdSection: empty cwd, open errors, dangling symlink, canonical EACCES, blank, isOnline error redaction
  const noTouchHost: AgentsMdHostPort = { executionEnv: () => { throw new Error('no') }, redact: (s) => s, nodeIpc: { isOnline: () => { throw new Error('no') } } }
  assert.deepEqual(await computeAgentsMdSection(noTouchHost, 'remote-1', ''), { kind: 'none' })
  assert.deepEqual(await computeAgentsMdSection(noTouchHost, undefined, ''), { kind: 'none' })
  for (const [code, msg] of [['not_found', 'ENOENT'], ['is_directory', 'EISDIR'], ['unknown', 'EISDIR: read']] as Array<[FileErrorCode, string]>) {
    assert.deepEqual(await computeAgentsMdSection(hostOf(fakeEnv({ openBinaryReader: (p) => ({ ok: false, error: new FileError(code, msg, p) }) })), 'remote-1', '/srv/app'), { kind: 'none' })
  }
  const dangFe = fakeEnv({ canonicalPath: (p) => ({ ok: false, error: new FileError('not_found', 'ENOENT', p) }) })
  assert.deepEqual(await computeAgentsMdSection(hostOf(dangFe), 'remote-1', '/srv/app'), { kind: 'none' })
  assert.deepEqual(opsOf(dangFe), ['canonicalPath'])
  const accRes = await computeAgentsMdSection(hostOf(fakeEnv({ canonicalPath: (p) => ({ ok: false, error: new FileError('permission_denied', 'EACCES', p) }) })), 'remote-1', '/srv/app')
  assert.ok(accRes.kind === 'section' && accRes.id === 'profile.agents-unavailable' && accRes.text.includes('(permission_denied)'))
  const blankFe = fakeEnv({ openBinaryReader: () => ({ ok: true, value: { text: '   \n\t\n' } }) })
  assert.deepEqual(await computeAgentsMdSection(hostOf(blankFe), 'remote-1', '/srv/app'), { kind: 'none' })
  assert.deepEqual(opsOf(blankFe), ['canonicalPath', 'openBinaryReader', 'info', 'read', 'info', 'close'])

  const onlineErr = await computeAgentsMdSection({
    executionEnv: () => { throw new Error('no') }, redact: (s) => s.replaceAll('SECRET_probe', '[REDACTED]'),
    nodeIpc: { isOnline: () => { throw new Error('探测失败 SECRET_probe') } },
  }, 'remote-1', '/srv/app')
  assert.ok(onlineErr.kind === 'section' && onlineErr.text.includes('online status of target node remote-1 (unknown)') && onlineErr.text.includes('[REDACTED]') && !onlineErr.text.includes('SECRET_probe'))
})

test('TurnContextAssembler + HookBridge: restrictToCwd, missing SYSTEM.md warning dedupe, and load_skill stripping', async (t) => {
  const ws = freshWs()
  writeFileSync(join(ws, AGENTS_MD_FILENAME), '# 约定\n')
  const env = await makeEnv(t, ws)
  mkdirSync(join(env.dataDir, 'skills', 'demo-skill'), { recursive: true })
  writeFileSync(join(env.dataDir, 'skills', 'demo-skill', 'SKILL.md'), '---\nname: Demo\ndescription: Demo skill\n---\n# Demo\n')
  await env.profiles.save({ ...(await env.profiles.get('assistant'))!, restrictToCwd: true, system: '' })
  unlinkSync(join(env.dataDir, 'profiles', 'assistant', 'SYSTEM.md'))

  let stripLoadSkill = false
  let installedExt: { hooks?: Array<{ handlers: { beforeRequest: (r: { messages: unknown[] }, a: { conversationId: number }) => Promise<{ messages: Array<Record<string, unknown>> } | undefined> } }> } | undefined
  new HookBridge({
    registry: { install(ext) { installedExt = ext as never } },
    pluginHost: () => ({
      listTools: () => [], listActions: () => [], toolPolicy: () => undefined,
      runHook: async (_n: string, pOrFn: any) => {
        const p = typeof pOrFn === 'function' ? await pOrFn() : pOrFn
        return stripLoadSkill ? { action: 'transform', value: { ...p, tools: p.tools.filter((x: { name: string }) => x.name !== 'load_skill') } } : { action: 'continue' }
      },
      runHookAround: async (_n: string, p: unknown, next: (x: unknown) => Promise<unknown>) => next(p),
    }) as never,
    prepareToolResult: (cid, res, opts) => prepareToolResultWith({ spill: async (_c, _i, text) => ({ text }) }, (x) => x, cid, res, opts),
    safeSummary: (id) => makeConv(id, { cwd: ws }),
    replySource: () => ({ label: 'background' }),
    quietReply: () => undefined,
    currentRunInputs: () => [], redact: (x) => x, artifacts: { spill: async (_c, _i, text) => ({ text }) }, turnContext: env.assembler,
  }).install()

  const beforeRequest = installedExt!.hooks!.find((h) => typeof h.handlers.beforeRequest === 'function')!.handlers.beforeRequest
  const req = { messages: [{ role: 'system', sections: { base: 'base' }, toolsAdded: [{ name: 'load_skill', description: 'load', parameters: {} }] }, { role: 'user', content: 'hi' }] }

  const s1 = ((await beforeRequest(req, { conversationId: 1 }))!.messages[0] as { sections: Record<string, string> }).sections
  assert.ok(s1['profile.assets-missing']?.includes('SYSTEM.md') && s1['profile.workspace-boundary']?.includes('path_outside_workspace') && s1['profile.agents']?.includes('# 约定') && s1['profile.skills']?.includes('- demo-skill (Demo): Demo skill'))
  assert.equal(env.notifications.length, 1)

  await beforeRequest(req, { conversationId: 1 })
  assert.equal(env.notifications.length, 1) // deduped

  stripLoadSkill = true
  const s3 = ((await beforeRequest(req, { conversationId: 1 }))!.messages[0] as { sections: Record<string, string> }).sections
  assert.equal(s3['profile.skills'], undefined)
  assert.ok(s3['profile.agents'] !== undefined && s3['profile.workspace-boundary'] !== undefined)
})
