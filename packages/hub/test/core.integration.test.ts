/**
 * helmx 核心组合端到端验收测试（真实 createHelmx + pi-durable SQLite + PluginHost + startHub + CLI）。
 */
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@earendil-works/pi-ai/providers/faux'
import { startHub } from '@helmx/hub-http'
import { createProfileFileHost } from '@helmx/platform/testing'
import { HelmxError, redactJsonValue, type PluginDefinition } from '@helmx/protocol'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, test } from 'vitest'
import { runCli } from '../../cli/src/index.js'
import { MemoryStore } from '../../plugins/src/memory/store.js'
import {
  createHubTestApp,
  isHelmxErr,
  openHubHttpEnv,
  runTurn,
  useTempDir,
  waitFor as waitForCondition,
  type HubHttpTestEnv,
} from './helpers/hub-test-env.js'

const ROOT_ID = 1 as const
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const distCliEntry = join(repoRoot, 'packages', 'cli', 'dist', 'index.js')
const cliEntry = join(repoRoot, 'packages', 'cli', 'src', 'index.ts')
const cliUseDist = existsSync(distCliEntry) && existsSync(join(repoRoot, 'packages', 'protocol', 'dist', 'index.js'))
const tsxCli = cliUseDist ? '' : createRequire(import.meta.url).resolve('tsx/cli')

function runCliChild(args: string[], env: NodeJS.ProcessEnv, timeoutMs = 25_000) {
  return new Promise<{ code: number | null; out: string; err: string; timedOut: boolean }>((resolve) => {
    const child = spawn(process.execPath, cliUseDist ? [distCliEntry, ...args] : [tsxCli, cliEntry, ...args], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = '', err = '', timedOut = false
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL') }, timeoutMs)
    child.stdout.on('data', (c: Buffer) => (out += c.toString('utf8')))
    child.stderr.on('data', (c: Buffer) => (err += c.toString('utf8')))
    const done = (code: number | null) => { clearTimeout(timer); resolve({ code, out, err, timedOut }) }
    child.on('error', () => done(null))
    child.on('close', done)
  })
}

async function runCliInProcess(argv: string[], envVars: NodeJS.ProcessEnv, stdinText?: string) {
  let out = '', err = ''
  const code = await runCli(argv, {
    env: { PATH: process.env.PATH, ...envVars },
    stdout: (t) => { out += t },
    stderr: (t) => { err += t },
    stdin: { isTTY: stdinText === undefined, readAll: async () => stdinText ?? '' },
  })
  return { code, out, err }
}

const waitFor = (fn: () => boolean | Promise<boolean>, timeoutMs = 15_000) =>
  waitForCondition(fn, { timeoutMs, message: 'waitFor timeout' })

function openSseSubscription(base: string, token: string, until: (frames: string[]) => boolean, timeoutMs = 25_000) {
  let signalReady!: () => void
  const ready = new Promise<void>((r) => { signalReady = r })
  const frames = (async () => {
    const ac = new AbortController()
    const out: string[] = []
    let readyFired = false
    const timer = setTimeout(() => ac.abort(), timeoutMs)
    try {
      const res = await fetch(`${base}/api/events`, { headers: { authorization: `Bearer ${token}` }, signal: ac.signal })
      assert.equal(res.status, 200)
      const reader = res.body!.getReader()
      const dec = new TextDecoder()
      let buf = ''
      while (!until(out)) {
        const { done, value } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        for (let idx = buf.indexOf('\n\n'); idx >= 0; idx = buf.indexOf('\n\n')) {
          const frame = buf.slice(0, idx)
          buf = buf.slice(idx + 2)
          out.push(frame)
          if (!readyFired && frame.startsWith('event: snapshot')) { readyFired = true; signalReady() }
        }
      }
      return out
    } finally {
      clearTimeout(timer)
      ac.abort()
    }
  })()
  return { frames, ready }
}

function writeProfile(dataDir: string, id: string, files: { system?: string; memory?: string; model?: string }) {
  const dir = join(dataDir, 'profiles', id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'profile.json'), JSON.stringify({ id, name: id, ...(files.model !== undefined ? { model: files.model } : {}) }))
  if (files.system !== undefined) writeFileSync(join(dir, 'SYSTEM.md'), files.system)
  if (files.memory !== undefined) writeFileSync(join(dir, 'MEMORY.md'), files.memory)
}

function writeSkill(dataDir: string, id: string, skillMd: string, refs: Record<string, string> = {}) {
  const dir = join(dataDir, 'skills', id)
  mkdirSync(join(dir, 'references'), { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), skillMd)
  for (const [name, content] of Object.entries(refs)) writeFileSync(join(dir, 'references', name), content)
}

function sqliteTablesContaining(dbPath: string, needle: string): string[] {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
    return tables.filter(({ name }) => (db.prepare(`SELECT * FROM "${name}"`).all() as unknown[]).map((r) => JSON.stringify(r)).join('\n').includes(needle)).map((t) => t.name)
  } finally { db.close() }
}

let mainEnv: HubHttpTestEnv
let dbPath = ''
const capturedRequests: Array<{ roles: string[]; systemSections: string[]; userTexts: string[]; assistantTexts: string[] }> = []

function recordCapturedRequest(ctx: { messages: ReadonlyArray<{ role: string; content: unknown; sections?: Record<string, string | null> }> }) {
  capturedRequests.push({
    roles: ctx.messages.map((m) => m.role),
    systemSections: ctx.messages.filter((m) => m.role === 'system').flatMap((m) => Object.values(m.sections ?? {}).filter((v): v is string => typeof v === 'string')),
    userTexts: ctx.messages.filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))),
    assistantTexts: ctx.messages.filter((m) => m.role === 'assistant').flatMap((m) =>
      (m.content as Array<{ type: string; text?: string }>).filter((c): c is { type: 'text'; text: string } => c.type === 'text' && typeof c.text === 'string').map((c) => c.text),
    ),
  })
  return fauxAssistantMessage('captured')
}
const captureStep = (): FauxResponseStep => (ctx) => recordCapturedRequest(ctx)

describe('core integration', { concurrent: true }, () => {
describe('shared mainEnv', { sequential: true }, () => {
beforeAll(async () => {
  mainEnv = await openHubHttpEnv({ prefix: 'helmx-core-main-', swallowCloseError: true })
  dbPath = join(mainEnv.dataDir, 'state.sqlite')
  ;(mainEnv.kernel as unknown as { setHubUrl?: (url: string) => void }).setHubUrl?.(mainEnv.hubUrl)
})
afterAll(async () => { await mainEnv?.close() })

test('核心协同 1：mentions/memory 默认装配、SYSTEM/MEMORY 段落注入、update_memory 跨回合持久化及 subagent parentToolCallId 广播', async () => {
  const { kernel } = mainEnv
  const host = kernel.plugins

  assert.equal(host.list().find((p) => p.id === 'builtin:profile'), undefined)
  const mentions = host.list().find((p) => p.id === 'builtin:mentions')!
  assert.ok(mentions.enabled && mentions.actions.includes('list_mentionable'))
  await host.disable('builtin:mentions')
  try { assert.equal(host.list().find((p) => p.id === 'builtin:mentions')?.enabled, false) } finally { await host.enable('builtin:mentions') }
  assert.equal(host.list().find((p) => p.id === 'builtin:mentions')?.enabled, true)

  const memory = host.list().find((p) => p.id === 'builtin:memory')!
  assert.ok(memory.enabled && memory.tools.includes('update_memory') && ['get', 'set', 'configure'].every((a) => memory.actions.includes(a)))

  const conv = await kernel.conversations.createConversation({ title: 'profile-memory-e2e', profileId: 'assistant' })
  capturedRequests.length = 0
  await runTurn(mainEnv, conv.id, '你好', [captureStep()])
  const first = capturedRequests[0]!
  assert.ok(first.roles.includes('system') && first.systemSections.some((s) => s.includes('# System Prompt')))
  assert.ok((first.systemSections.join('\n') + first.userTexts.join('\n')).includes('<memory>'))

  const MEMORY_FACT = 'FAVORITE_COLOR=cyan porcelain green'
  capturedRequests.length = 0
  await runTurn(mainEnv, conv.id, 'record color', [
    fauxAssistantMessage([fauxToolCall('update_memory', { text: MEMORY_FACT, mode: 'append' })], { stopReason: 'toolUse' }),
    captureStep(),
  ])
  assert.ok((await new MemoryStore(createProfileFileHost(kernel.dataDir)).getMemory('assistant')).includes(MEMORY_FACT))
  assert.ok(capturedRequests[0]!.systemSections.join('\n').includes(MEMORY_FACT))

  capturedRequests.length = 0
  await runTurn(mainEnv, conv.id, 'next turn', [captureStep()])
  assert.ok(capturedRequests[0]!.systemSections.join('\n').includes(MEMORY_FACT))
  assert.ok(sqliteTablesContaining(dbPath, MEMORY_FACT).length > 0)

  const upserts: Array<{ id: number; parentConversationId?: number; parentToolCallId?: string }> = []
  const off = kernel.events.subscribe((frame) => {
    const ev = frame.event as { type?: string; conversation?: { id: number; parentConversationId?: number; parentToolCallId?: string } }
    if (ev?.type === 'conversation.upsert' && ev.conversation) upserts.push(ev.conversation)
  })
  try {
    const subParent = await kernel.conversations.createConversation({ title: 'subagent-parent' })
    await runTurn(mainEnv, subParent.id, 'dispatch subagent', [
      fauxAssistantMessage([fauxToolCall('subagent', { prompt: 'sub-task', background: false })], { stopReason: 'toolUse' }),
      fauxAssistantMessage('subagent done'),
      fauxAssistantMessage('parent done'),
    ])
    const child = kernel.conversations.listConversations().find((c) => c.parentConversationId === subParent.id && c.parentToolCallId !== undefined)
    assert.ok(child?.parentToolCallId && upserts.some((u) => u.id === child.id && u.parentToolCallId === child.parentToolCallId))
  } finally { off() }
})

test('profile.changed 端到端：HTTP/CLI 写入 Profile 经真实装配广播事件（Web 端 refreshAssets 的服务端依据）', async () => {
  const { kernel, call } = mainEnv
  const frames: Array<{ id?: string; name?: string; removed: boolean }> = []
  const off = kernel.events.subscribe((frame) => {
    const ev = frame.event as { type?: string; profile?: { id: string; name?: string }; removed?: boolean }
    if (ev?.type === 'profile.changed') frames.push({ id: ev.profile?.id, name: ev.profile?.name, removed: ev.removed === true })
  })
  try {
    assert.equal((await call('POST', '/api/profiles', { id: 'smoke-role', name: 'Smoke Role', system: '# smoke\nrole prompt' })).status, 201)
    assert.equal((await call('PUT', '/api/profiles/smoke-role', { name: 'Smoke Role v2' })).status, 200)
    assert.equal((await call('DELETE', '/api/profiles/smoke-role')).status, 200)
    assert.deepEqual(frames, [
      { id: 'smoke-role', name: 'Smoke Role', removed: false },
      { id: 'smoke-role', name: 'Smoke Role v2', removed: false },
      { id: 'smoke-role', name: 'Smoke Role v2', removed: true },
    ])
  } finally { off() }
})

test('核心协同 2：load_skill 读取与路径防护、Profile skills 白名单/空数组禁用、托管技能随插件启停同步', async () => {
  const { kernel, dataDir } = mainEnv
  const host = kernel.plugins

  writeSkill(dataDir, 'deploy-playbook', '---\nname: deploy manual\ndescription: publish stream process\n---\n# deploy\nsee references/.', {
    'rollback.md': 'rollback: execute helmx rollback --canary',
    'db-migrate.md': 'migration before backup state.sqlite',
  })
  writeSkill(dataDir, 'alpha-guide', '---\nname: Alpha manual\ndescription: A\n---\n# Alpha', { 'intro.md': 'Alpha quote say: only blank name single.' })
  writeSkill(dataDir, 'beta-guide', '---\nname: Beta manual\ndescription: B\n---\n# Beta')
  const managedGuide = '---\nname: hosting manual\ndescription: hosting\nmanagedByPlugin: test:managed-skill\n---\n# hosting'
  await host.register({
    id: 'test:managed-skill', name: 'Managed Skill Test',
    definePlugin(ctx) {
      ctx.service({ id: 'managed-guide', start: () => ctx.host.skills.ensureSkill({ id: 'managed-guide', skillMd: managedGuide, references: {} }), stop() {} })
    },
  })
  await host.disable('test:managed-skill')

  const defaultConv = await kernel.conversations.createConversation({ title: 'skill-default' })
  const load = (cid: number, input: { skillId: string; path?: string }) => kernel.scopedSkills.loadSkillForConversation(cid, input)
  assert.ok((await load(defaultConv.id, { skillId: 'deploy-playbook' })).text.includes('deploy'))
  assert.ok((await load(defaultConv.id, { skillId: 'deploy-playbook', path: 'references/rollback.md' })).text.includes('helmx rollback'))

  for (const [input, code, msg] of [
    [{ skillId: 'deploy-playbook', path: '../profiles/assistant/MEMORY.md' }, undefined, /forbidden path traversal|reference validation failed/],
    [{ skillId: 'deploy-playbook', path: '/etc/passwd' }, undefined, /absolute path|reference validation failed/],
    [{ skillId: 'no-such-skill' }, 'not_found', /missing|no-such-skill/],
  ] as const) {
    await assert.rejects(() => load(defaultConv.id, input), isHelmxErr(code, undefined, msg))
  }

  capturedRequests.length = 0
  let loadedViaTool = ''
  await runTurn(mainEnv, defaultConv.id, 'check default catalog', [
    fauxAssistantMessage([fauxToolCall('load_skill', { skillId: 'deploy-playbook' })], { stopReason: 'toolUse' }),
    (ctx) => { loadedViaTool = JSON.stringify(ctx.messages); return recordCapturedRequest(ctx) },
  ])
  assert.ok(loadedViaTool.includes('see references/.') && loadedViaTool.includes('<skill_files>') && loadedViaTool.includes('references/db-migrate.md'))
  const defaultCatalog = capturedRequests[0]!.systemSections.find((s) => s.includes('<available_skills>'))!
  for (const item of ['deploy-playbook', 'helmx-cli', 'alpha-guide', 'beta-guide', 'generative-ui', 'visual-cards']) assert.ok(defaultCatalog.includes(`- ${item}`))
  assert.ok(!defaultCatalog.includes('references/db-migrate.md') && !defaultCatalog.includes('<references>') && !capturedRequests[0]!.systemSections.join('\n').includes('MetricGrid'))

  await kernel.profiles.save({ id: 'white-profile', name: 'whitelist', tags: [], skills: ['alpha-guide', 'managed-guide'] })
  await kernel.profiles.save({ id: 'none-profile', name: 'none', tags: [], skills: [] })
  const convWhite = await kernel.conversations.createConversation({ title: 'white', profileId: 'white-profile' })
  const convNone = await kernel.conversations.createConversation({ title: 'none', profileId: 'none-profile' })

  assert.ok((await load(convWhite.id, { skillId: 'alpha-guide', path: 'references/intro.md' })).text.includes('blank name single'))
  await assert.rejects(() => load(convWhite.id, { skillId: 'beta-guide' }), isHelmxErr('skill_not_available', undefined, /is unavailable for profile/))
  await assert.rejects(() => load(convWhite.id, { skillId: 'managed-guide' }), isHelmxErr('skill_not_available', undefined, /is unavailable for profile|is disabled/))

  const captureCatalog = async (cid: number, prompt: string) => {
    capturedRequests.length = 0
    await runTurn(mainEnv, cid, prompt, [captureStep()])
    return capturedRequests[0]!.systemSections.find((s) => s.includes('<available_skills>'))
  }
  assert.equal(await captureCatalog(convNone.id, 'none turn'), undefined)
  await assert.rejects(() => load(convNone.id, { skillId: 'helmx-cli' }), isHelmxErr('skill_not_available', undefined, /is unavailable for profile/))

  const catW = (await captureCatalog(convWhite.id, 'white turn'))!
  assert.ok(catW.includes('- alpha-guide') && ['beta-guide', 'helmx-cli', 'managed-guide'].every((a) => !catW.includes(`- ${a}`)))

  await host.enable('test:managed-skill')
  try {
    assert.ok((await load(convWhite.id, { skillId: 'managed-guide' })).text.includes('hosting'))
    assert.ok((await captureCatalog(convWhite.id, 'white after enable'))?.includes('- managed-guide'))
  } finally { await host.disable('test:managed-skill') }

  await kernel.profiles.save({ id: 'white-profile', name: 'whitelist', tags: [], skills: [] })
  assert.equal(await captureCatalog(convWhite.id, 'white cleared'), undefined)
})

test('核心协同 3：SecretStash 跨层零泄漏（SQLite/模型请求/SSE/JSON 值级脱敏）与 ctx.action/ctx.tool Schema 校验及在途 409', async () => {
  const { kernel } = mainEnv
  const host = kernel.plugins

  const secConv = await kernel.conversations.createConversation({ title: 'secret-e2e' })
  const SECRET_TRICKY = ['quote"', 'line'].join('\n')
  const placeholder = '[REDACTED]'
  kernel.services.stash.addRedaction(SECRET_TRICKY)

  capturedRequests.length = 0
  await runTurn(mainEnv, secConv.id, `deploy with ${placeholder}`, [captureStep()])
  const req = capturedRequests[0]!
  assert.ok(req.userTexts.join('\n').includes(placeholder) && !(req.systemSections.join('\n') + req.userTexts.join('\n')).includes(SECRET_TRICKY))

  const frames: string[] = []
  const off = kernel.events.subscribe((frame) => frames.push(JSON.stringify(frame)))
  kernel.events.publish('notification', { level: 'info', title: 'deploy', body: `token ${SECRET_TRICKY} used` })
  off()
  const joinedFrames = frames.join('\n')
  assert.ok(!joinedFrames.includes(SECRET_TRICKY) && !joinedFrames.includes('quote\\"') && joinedFrames.includes(placeholder))
  assert.deepEqual(sqliteTablesContaining(dbPath, SECRET_TRICKY), [])

  const redacted = redactJsonValue({ text: `prefix ${SECRET_TRICKY} ${placeholder}` }, (t) => kernel.services.stash.redact(t)) as { text: string }
  assert.ok(!redacted.text.includes('line') && !redacted.text.includes('quote') && redacted.text.includes(placeholder))

  const calls: string[] = []
  let releaseSlow!: () => void
  const slowGate = new Promise<void>((r) => { releaseSlow = r })
  await host.register({
    id: 'test:core-probe',
    name: 'core probe',
    definePlugin(ctx) {
      ctx.action<{ n: number }, { doubled: number }>({
        id: 'double', description: 'double',
        inputSchema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'], additionalProperties: false },
        outputSchema: { type: 'object', properties: { doubled: { type: 'number' } }, required: ['doubled'], additionalProperties: false },
        handler: (input) => { calls.push(`double:${input.n}`); return { doubled: input.n * 2 } },
      })
      ctx.action<{ ok: boolean }, null>({
        id: 'null_out', description: 'null out',
        inputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
        outputSchema: { type: 'null' },
        handler: () => null,
      })
      ctx.action<Record<string, never>, { done: boolean }>({
        id: 'slow', description: 'slow',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        outputSchema: { type: 'object', properties: { done: { type: 'boolean' } }, required: ['done'], additionalProperties: false },
        handler: async () => { await slowGate; return { done: true } },
      })
      ctx.tool<{ text: string }>({
        name: 'probe_echo', description: 'echo',
        inputSchema: { type: 'object', properties: { text: { type: 'string', minLength: 1 } }, required: ['text'], additionalProperties: false },
        execute: (input) => { calls.push(`echo:${input.text}`); return { echoed: input.text } },
      })
    },
  })

  assert.deepEqual(await host.invokeAction('test:core-probe', 'double', { n: 21 }), { doubled: 42 })
  for (const bad of [{ n: 'x' }, {}, { n: 1, extra: true }]) {
    await assert.rejects(() => host.invokeAction('test:core-probe', 'double', bad), isHelmxErr('validation_error', undefined, /validation failed/))
  }
  assert.equal(await host.invokeAction('test:core-probe', 'null_out', { ok: true }), null)
  assert.deepEqual(await host.executeTool('probe_echo', { text: 'hi' }, { conversationId: 1 }), { echoed: 'hi' })
  await assert.rejects(() => host.executeTool('probe_echo', { text: '' }, { conversationId: 1 }), isHelmxErr('validation_error', undefined, /validation failed/))
  assert.deepEqual(calls, ['double:21', 'echo:hi'])
  await assert.rejects(() => host.invokeAction('test:core-probe', 'nope', {}), isHelmxErr('unknown_action', undefined, /is not declared/))
  await assert.rejects(() => host.executeTool('nope', {}, { conversationId: 1 }), isHelmxErr('unknown_tool', undefined, /not registered/))

  const slowPromise = host.invokeAction('test:core-probe', 'slow', {})
  await assert.rejects(host.disable('test:core-probe'), isHelmxErr('plugin_has_live_tasks'))
  releaseSlow()
  assert.deepEqual(await slowPromise, { done: true })
  await host.disable('test:core-probe')
})

test('核心闭环 1 & 2：受管 bash HELMX_TOKEN 免磁盘登录直连 CLI 且全链路（CLI/模型/SSE/SQLite/工具回传）脱敏不回显', async (t) => {
  const { kernel, hubUrl, token: userToken } = mainEnv
  const managedToken = (kernel as unknown as { toolDeps?: { processToken?: () => string } }).toolDeps!.processToken!()
  assert.notEqual(kernel.services.stash.redact(managedToken), managedToken)

  const cliDataDir = useTempDir(t, 'helmx-align-cli-')
  assert.equal(existsSync(join(cliDataDir, 'cli-token')), false)
  const got = await runCliInProcess(['conversations', 'get', '--current', '--json'], {
    HELMX_HUB_URL: hubUrl, HELMX_DATA_DIR: cliDataDir, HELMX_TOKEN: managedToken, HELMX_CONVERSATION_ID: String(ROOT_ID),
  })
  assert.equal(got.code, 0, got.err)
  assert.equal((JSON.parse(got.out) as { id: number }).id, ROOT_ID)
  assert.ok(!got.out.includes(managedToken) && !got.err.includes(managedToken))

  const sub = openSseSubscription(hubUrl, userToken, (fs) => fs.some((f) => f.includes('event: conversation.entry')) && fs.some((f) => f.includes('event: conversation.upsert')))
  await sub.ready
  const seenModel: string[] = []
  await runTurn(mainEnv, ROOT_ID, `credentials is ${managedToken} keep`, [
    (ctx) => { seenModel.push(JSON.stringify(ctx.messages)); return fauxAssistantMessage('ok') },
  ])
  assert.ok(!seenModel[0]!.includes(managedToken) && !(await sub.frames).join('\n').includes(managedToken))
  assert.deepEqual(sqliteTablesContaining(dbPath, managedToken), [])

  const cliInv = cliUseDist ? `"${process.execPath}" "${distCliEntry}"` : `"${process.execPath}" "${tsxCli}" "${cliEntry}"`
  const cmd = [
    `export HELMX_DATA_DIR="${join(mainEnv.dataDir, 'cli-isolated')}"`,
    `export HELMX_CONVERSATION_ID=${ROOT_ID}`,
    `${cliInv} conversations get --current --json`,
    'echo CLI_OK',
  ].join(' && ')
  const toolResults: string[] = []
  await runTurn(mainEnv, ROOT_ID, 'run cli in managed bash', [
    fauxAssistantMessage([fauxToolCall('bash', { command: cmd })], { stopReason: 'toolUse' }),
    (ctx) => { toolResults.push(JSON.stringify(ctx.messages)); return fauxAssistantMessage('done') },
  ])
  const toolCtx = toolResults[0]!
  assert.ok(!toolCtx.includes(managedToken) && toolCtx.includes('CLI_OK') && toolCtx.includes('helmx.input') && toolCtx.includes('person assist') && toolCtx.includes('entries') && /id\\?"?\s*:\s*1\b/.test(toolCtx))
})

test('CLI stores a relative date rule and launches a preset with concrete dates', async (t) => {
  const dir = useTempDir(t, 'helmx-cli-date-rules-')
  const env = { HELMX_HUB_URL: mainEnv.hubUrl, HELMX_DATA_DIR: dir, HELMX_TOKEN: mainEnv.token }
  const source = join(dir, 'monthly-report.js')
  writeFileSync(source, `export const meta = ${JSON.stringify({ name: 'monthly-report', description: 'CLI date rules', inputSchema: {
    type: 'object', properties: { start: { type: 'string', format: 'date' }, end: { type: 'string', format: 'date' } }, required: ['start', 'end'],
  } })}\nreturn args\n`)
  const saved = await runCliInProcess(['workflows', 'save', source, '--json'], env)
  assert.equal(saved.code, 0, saved.err)
  const dateRules = [{ preset: 'lastMonth', timezone: 'UTC', start: '/start', end: '/end' }]
  const preset = await runCliInProcess(['workflows', 'preset-save', '--name', 'Previous month', '--id', 'monthly-report', '--workflow-name', 'monthly-report', '--date-rules', JSON.stringify(dateRules), '--json'], env)
  assert.equal(preset.code, 0, preset.err)
  assert.deepEqual(JSON.parse(preset.out).preset.dateRules, dateRules)
  const ran = await runCliInProcess(['workflows', 'run', '--preset', 'monthly-report', '--wait', '--json'], env)
  assert.equal(ran.code, 0, ran.err)
  const { run } = JSON.parse(ran.out)
  const launched = new Date(run.createdAt)
  const start = new Date(Date.UTC(launched.getUTCFullYear(), launched.getUTCMonth() - 1, 1)).toISOString().slice(0, 10)
  const end = new Date(Date.UTC(launched.getUTCFullYear(), launched.getUTCMonth(), 0)).toISOString().slice(0, 10)
  assert.deepEqual(run.result, { start, end })
})

test('核心闭环 3 & 4：CLI --meta -> turn_settled、游标分页、SSE 增量（entry/live/plugin.changed/workflow.updated/doc.updated）、manageConversation 与 scope', async (t) => {
  const { kernel, faux, hubUrl, token, call } = mainEnv
  const host = kernel.plugins

  const settledMetas: Array<Record<string, unknown> | undefined> = []
  await host.register({
    id: 'test:meta-probe', name: 'meta probe',
    definePlugin(ctx) { ctx.hook.onTurnSettled((p) => { for (const i of p.inputs) settledMetas.push(i.meta) }) },
  } satisfies PluginDefinition)

  const metaConv = await kernel.conversations.createConversation({ title: 'meta-pagination' })
  const subA = openSseSubscription(hubUrl, token, (fs) => fs.some((f) => f.includes('event: conversation.entry') && f.includes('test.render')) && fs.some((f) => f.includes('event: conversation.live')))
  const subB = openSseSubscription(hubUrl, token, (fs) => fs.filter((f) => f.includes('event: plugin.changed')).length >= 2)
  const subC = openSseSubscription(hubUrl, token, (fs) => fs.some((f) => f.includes('event: workflow.updated') && f.includes('"status":"completed"')))
  await Promise.all([subA.ready, subB.ready, subC.ready])

  const meta = { renderer: 'test.render', ticket: 7, nested: { ok: true } }
  const cliDir = useTempDir(t, 'helmx-meta-cli-')
  const cliEnv = { HELMX_HUB_URL: hubUrl, HELMX_DATA_DIR: cliDir, HELMX_TOKEN: token }
  faux.setResponses([fauxAssistantMessage('meta turn complete')])
  const sent = await runCliInProcess(['send', String(metaConv.id), 'carries metadata input', '--meta', JSON.stringify(meta), '--wait', '--json'], cliEnv)
  assert.equal(sent.code, 0, sent.err)
  assert.equal((JSON.parse(sent.out) as { text: string }).text, 'meta turn complete')
  await waitFor(() => settledMetas.some((m) => m !== undefined))
  assert.deepEqual(settledMetas.find((m) => m !== undefined), meta)
  await host.disable('test:meta-probe')

  const snapFrame = (await subA.frames).find((f) => f.startsWith('event: snapshot'))!
  assert.ok(snapFrame.includes('"ui"') && snapFrame.includes('"pluginDocs"'))

  const full = (await call('GET', `/api/conversations/${metaConv.id}`)).body as { entries: Array<{ id: string }> }
  const firstPage = (await call('GET', `/api/conversations/${metaConv.id}?limit=1`)).body as { entries: Array<{ id: string }>; nextCursor?: string }
  assert.equal(firstPage.entries.length, 1)
  const collected = [firstPage.entries[0]!.id]
  for (let cursor = firstPage.nextCursor; cursor !== undefined;) {
    const page = (await call('GET', `/api/conversations/${metaConv.id}?limit=2&cursor=${encodeURIComponent(cursor)}`)).body as { entries: Array<{ id: string }>; nextCursor?: string }
    collected.push(...page.entries.map((e) => e.id))
    cursor = page.nextCursor
  }
  assert.equal(new Set(collected).size, collected.length)
  assert.deepEqual([...collected].sort(), full.entries.map((e) => e.id).sort())

  const anchorId = full.entries[0]!.id
  const anchored = await call('GET', `/api/conversations/${metaConv.id}?aroundEntryId=${anchorId}&limit=1`)
  assert.equal(anchored.status, 200)
  const anchorPage = anchored.body as { entries: Array<{ id: string }>; newerCursor?: string }
  assert.deepEqual(anchorPage.entries.map((entry) => entry.id), [anchorId])
  assert.ok(anchorPage.newerCursor)
  const newer = await call('GET', `/api/conversations/${metaConv.id}?limit=2&cursor=${encodeURIComponent(anchorPage.newerCursor)}`)
  assert.ok((newer.body as typeof full).entries.every((entry) => Number(entry.id) > Number(anchorId)))
  const cliAnchor = await runCliInProcess(['conversations', 'get', String(metaConv.id), '--around-entry-id', String(anchorId), '--limit', '1', '--json'], cliEnv)
  assert.equal(cliAnchor.code, 0, cliAnchor.err)
  assert.deepEqual((JSON.parse(cliAnchor.out) as typeof full).entries.map((entry) => entry.id), [anchorId])
  assert.equal((await call('GET', `/api/conversations/${metaConv.id}?aroundEntryId=${anchorId}&view=summary`)).status, 400)


  await host.register({ id: 'test:ui-probe', definePlugin(ctx) { ctx.ui.sidebarItem({ id: 'ui-probe', label: 'probe', target: 'conversation:1' }) } })
  await host.disable('test:ui-probe')
  const changed = (await subB.frames).filter((f) => f.includes('event: plugin.changed'))
  assert.ok(changed.some((f) => f.includes('sidebar.item')) && changed.some((f) => f.includes('"enabled":false') && /"ui":\s*\[\]/.test(f)))

  const wfPath = join(cliDir, 'align-wait.workflow.js')
  writeFileSync(wfPath, 'export const meta = { name: "align-wait", description: "t" }\nreturn args.x * 2\n')
  const wfRes = await runCliInProcess(['workflows', 'run', wfPath, '--args', JSON.stringify({ x: 21 }), '--conversation-id', String(metaConv.id), '--wait', '--json'], cliEnv)
  assert.equal(wfRes.code, 0, wfRes.err)
  const wfRun = (JSON.parse(wfRes.out) as { run: { id: string; result?: unknown } }).run
  assert.equal(wfRun.result, 42)
  assert.ok((await subC.frames).some((f) => f.includes(wfRun.id) && f.includes('"status":"completed"')))

  const DOC_SECRET = 'align-doc-secret-blue'
  kernel.services.stash.addRedaction(DOC_SECRET)
  const managedConv = await kernel.conversations.createConversation({ title: 'managed-conv' })
  let updatePubDoc!: (fn: (v: { note: string; secret: string }) => { note: string; secret: string }) => void

  await host.register({
    id: 'test:guard',
    definePlugin(ctx) {
      const pub = ctx.doc('status', { note: 'init', secret: DOC_SECRET }, { public: true })
      const priv = ctx.doc('inner', { count: 0 })
      updatePubDoc = (fn) => pub.update(fn)
      priv.update((v) => ({ count: v.count + 1 }))
      ctx.action({
        id: 'blocked_out', description: 'scoped action',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
        scope: { conversationIds: [managedConv.id] },
        handler: () => ({ ok: true }),
      })
      ctx.tool<{ text: string }>({
        name: 'guard_scoped', description: 'scoped tool',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
        scope: { profileIds: ['assistant'] },
        execute: (input) => ({ echoed: input.text }),
      })
      ctx.host.manageConversation(managedConv.id)
    },
  })

  try {
    assert.equal((await call('GET', '/api/plugins/test:guard/docs/inner')).status, 404)
    const pubDoc1 = await call('GET', '/api/plugins/test:guard/docs/status')
    assert.equal(pubDoc1.status, 200)
    assert.ok(!pubDoc1.raw.includes(DOC_SECRET) && pubDoc1.raw.includes('[REDACTED]'))

    const docSub = openSseSubscription(hubUrl, token, (fs) => fs.some((f) => f.includes('event: plugin.doc.updated') && f.includes('after-subscribe')))
    await docSub.ready
    updatePubDoc((v) => ({ ...v, note: 'after-subscribe' }))
    const docFrame = (await docSub.frames).find((f) => f.includes('event: plugin.doc.updated'))!
    assert.ok(!docFrame.includes(DOC_SECRET) && docFrame.includes('[REDACTED]'))

    const delManaged = await call<{ error: { code: string } }>('DELETE', `/api/conversations/${managedConv.id}`)
    assert.equal(delManaged.status, 409)
    assert.equal(delManaged.body.error.code, 'conversation_managed_by_plugin')

    const rootSummary = kernel.conversations.getConversation(ROOT_ID)
    assert.ok(host.listTools(rootSummary).some((tl) => tl.name === 'guard_scoped'))
    assert.ok(!host.listTools({ ...rootSummary, id: 999, profileId: 'other', tags: [] }).some((tl) => tl.name === 'guard_scoped'))

    assert.deepEqual(await host.invokeAction('test:guard', 'blocked_out', {}, { conversationId: managedConv.id }), { ok: true })
    await assert.rejects(() => host.invokeAction('test:guard', 'blocked_out', {}, { conversationId: metaConv.id }), isHelmxErr(undefined, undefined, /scope|effect domain/))
    assert.equal((await call('POST', '/api/actions/test:guard/blocked_out', { input: {} })).status, 200)

    const runActionOutputs: string[] = []
    await runTurn(mainEnv, metaConv.id, 'try scoped action', [
      fauxAssistantMessage([fauxToolCall('run_action', { actionId: 'test:guard.blocked_out', input: {} })], { stopReason: 'toolUse' }),
      (ctx) => { runActionOutputs.push(JSON.stringify(ctx.messages)); return fauxAssistantMessage('end') },
    ])
    assert.ok(runActionOutputs.some((o) => /scope|effect domain|reject/.test(o)))
  } finally { await host.disable('test:guard') }
  assert.equal((await call('DELETE', `/api/conversations/${managedConv.id}`)).status, 200)
})

test('核心闭环 5：agent_spawn 外部后端 handled 接管（onResolved / onGateResult 真实元数据、Gate 恰好一次、journal 重放与缺报 gate_result_missing 拒绝）', async () => {
  const { kernel, dataDir } = mainEnv
  const runWf = (req: Record<string, unknown>) => kernel.plugins.invokeAction('builtin:workflow', 'run', req) as Promise<{ run: import('@helmx/plugins/contracts').WorkflowRunSummary }>
  const inspectRun = (runId: string) => kernel.plugins.invokeAction('builtin:workflow', 'inspect', { runId }) as Promise<{ run: import('@helmx/plugins/contracts').WorkflowRunSummary }>

  const execDir = join(dataDir, 'external-exec')
  mkdirSync(execDir, { recursive: true })
  const gateDir = join(dataDir, 'gate-files')
  const execId = `ext-${Date.now()}`
  const gates: string[] = []
  let settleCount = 0, settleEntered = false
  let releaseSettle: () => void = () => {}
  const settleGate = new Promise<void>((r) => { releaseSettle = r })

  await kernel.plugins.register({
    id: 'test:ext-backend',
    definePlugin(ctx) {
      ctx.hook.onAgentSpawn(async (req) => {
        if (!req.onResolved || !req.onGateResult) throw new HelmxError('test_backend_contract', 'missing callbacks', 500)
        req.onResolved({ nodeId: 'local', executionId: execId, effectiveCwd: execDir, meta: { 'builtin:worktree': { worktree: { path: execDir, branch: 'align-wt' } } } })
        if (req.gate !== undefined) {
          const result = await kernel.agentSpawn.runGate(req.gate, { cwd: execDir, conversationId: req.parentConversationId })
          gates.push(req.gate)
          req.onGateResult(result)
        }
        return { action: 'handled', result: { answer: 42, source: 'external' } }
      })
      ctx.host.onEvent('workflow.settled', async () => { settleEntered = true; settleCount += 1; await settleGate })
    },
  } satisfies PluginDefinition)

  try {
    const gateCmd = `mkdir -p "${gateDir}" && printf x >> "${join(gateDir, 'count')}"`
    const schema = { type: 'object', properties: { answer: { type: 'number' }, source: { type: 'string' } }, required: ['answer'], additionalProperties: false }
    const script = `export const meta = { name: "align-ext", description: "external backend" }\nreturn await agent("external extract", { schema: ${JSON.stringify(schema)}, gate: ${JSON.stringify(gateCmd)} })`

    const startedP = runWf({ script, conversationId: ROOT_ID, wait: true })
    await waitFor(() => settleEntered)
    releaseSettle()
    const { run: started } = await startedP
    assert.deepEqual(started.result, { answer: 42, source: 'external' })

    const node = (await inspectRun(started.id)).run.nodes?.find((n) => n.kind === 'agent')!
    assert.deepEqual([node.executionId, node.effectiveCwd, node.worktree?.path, node.gate?.ok], [execId, execDir, execDir, true])
    assert.equal(readFileSync(join(gateDir, 'count'), 'utf8'), 'x')
    assert.equal(settleCount, 1)

    const { run: resumed } = await runWf({ resumeFromRunId: started.id, conversationId: ROOT_ID, wait: true })
    assert.equal((resumed.result as { answer: number }).answer, 42)
    assert.equal(gates.length, 1)
    assert.equal(readFileSync(join(gateDir, 'count'), 'utf8'), 'x')
  } finally { releaseSettle(); await kernel.plugins.disable('test:ext-backend') }

  await kernel.plugins.register({
    id: 'test:ext-nogate',
    definePlugin(ctx) {
      ctx.hook.onAgentSpawn((req) => { req.onResolved?.({ executionId: `${execId}-nogate`, effectiveCwd: execDir }); return { action: 'handled', result: { answer: 1 } } })
    },
  } satisfies PluginDefinition)
  try {
    const badScript = `export const meta = { name: "align-nogate", description: "gate missing" }\nconst v = await agent("missing gate", { gate: "printf should-not-run >> '${join(gateDir, 'count')}'" })\nif (!v) throw new Error("agent failed")\nreturn v`
    let badId = ''
    await assert.rejects(() => runWf({ script: badScript, conversationId: ROOT_ID, wait: true }), (err: unknown) => {
      badId = String((err as { details?: { runId?: string } }).details?.runId ?? '')
      return err instanceof HelmxError && err.code === 'workflow_failed'
    })
    assert.ok((await inspectRun(badId)).run.nodes?.find((n) => n.kind === 'agent')?.error?.includes('gate_result_missing'))
    assert.equal(readFileSync(join(gateDir, 'count'), 'utf8'), 'x')
  } finally { await kernel.plugins.disable('test:ext-nogate') }
})

test('核心 HTTP / CLI 动作与流式检查（复用 mainEnv）：202/?wait=1、动作校验、出站脱敏、SSE snapshot、公开路由与 --current', async (t) => {
  const { kernel, faux, hubUrl, token, call } = mainEnv
  const SECRET_TRICKY = ['quote"', 'line'].join('\n')
  const probeState = { secret: SECRET_TRICKY, placeholder: '' }

  await kernel.plugins.register({
    id: 'test:probe',
    definePlugin(ctx) {
      ctx.action<{ text: string }, { text: string }>({
        id: 'echo', description: 'echo', cli: { command: ['probe', 'echo'] },
        inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
        outputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
        handler: (input) => ({ text: `${input.text} ${probeState.secret} ${probeState.placeholder}` }),
      })
      ctx.action<{ n: number }, { doubled: number }>({
        id: 'double', description: 'double', cli: { command: ['probe', 'double'] },
        inputSchema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'], additionalProperties: false },
        outputSchema: { type: 'object', properties: { doubled: { type: 'number' } }, required: ['doubled'], additionalProperties: false },
        handler: (input) => ({ doubled: input.n * 2 }),
      })
      ctx.route({ method: 'GET', path: '/ping', public: true, handler: () => new Response('{"ok":true,"via":"plugin-route"}', { headers: { 'content-type': 'application/json' } }) })
    },
  })

  try {
    const cliEnv = { HELMX_HUB_URL: hubUrl, HELMX_DATA_DIR: useTempDir(t, 'helmx-main-probe-cli-'), HELMX_TOKEN: token }
    const run = (argv: string[], extra: NodeJS.ProcessEnv = {}) => runCliInProcess(argv, { ...cliEnv, ...extra })

    const convId = ((await call('POST', '/api/conversations', { title: 'http-conv', profileId: 'assistant' })).body as { id: number }).id
    faux.setResponses([fauxAssistantMessage('HTTP async ok')])
    assert.equal((await call('POST', `/api/conversations/${convId}/input`, { text: 'hi' })).status, 202)
    await kernel.conversations.waitForIdle(convId)

    faux.setResponses([fauxAssistantMessage('HTTP wait answer')])
    const waited = await call<{ text: string }>('POST', `/api/conversations/${convId}/input?wait=1`, { text: 'wait check' })
    assert.deepEqual([waited.status, waited.body.text], [200, 'HTTP wait answer'])

    for (const [path, body, status] of [
      ['/api/actions/builtin:memory/get', { input: {} }, 400],
      ['/api/actions/builtin:memory/get', { input: { profileId: 'missing' }, conversationId: convId }, 404],
      ['/api/actions/builtin:memory/get', { input: { profileId: '../outside' }, conversationId: convId }, 400],
      ['/api/actions/test:probe/echo', { input: { text: 123 } }, 400],
    ] as const) {
      assert.equal((await call('POST', path, body)).status, status)
    }
    assert.equal((await call<{ profileId: string }>('POST', '/api/actions/builtin:memory/get', { input: {}, conversationId: convId })).body.profileId, 'assistant')

    probeState.placeholder = '[REDACTED]'
    kernel.services.stash.addRedaction(SECRET_TRICKY)
    const echoRaw = (await call('POST', '/api/actions/test:probe/echo', { input: { text: 'prefix' } })).raw
    assert.ok(!echoRaw.includes(SECRET_TRICKY) && !echoRaw.includes('quote\\"') && echoRaw.includes('[REDACTED]'))

    const sseReader = (await fetch(`${hubUrl}/api/events`, { headers: { authorization: `Bearer ${token}` } })).body!.getReader()
    assert.ok(new TextDecoder().decode((await sseReader.read()).value).includes('event: snapshot'))
    await sseReader.cancel().catch(() => {})

    const pubRoute = await fetch(`${hubUrl}/api/plugins/${encodeURIComponent('test:probe')}/routes/ping`)
    assert.deepEqual([pubRoute.status, ((await pubRoute.json()) as { via: string }).via], [200, 'plugin-route'])

    await kernel.services.profiles.save({ id: 'coder-probe', name: 'CoderProbe', tags: [] })
    const coderConv = await kernel.conversations.createConversation({ profileId: 'coder-probe' })
    const curEnv = { HELMX_CONVERSATION_ID: String(coderConv.id) }
    assert.equal((await run(['memory', 'set', '--current', '--text', '# Coder memory', '--json'], curEnv)).code, 0)
    assert.equal(JSON.parse((await run(['memory', 'get', '--current', '--json'], curEnv)).out).content, '# Coder memory')
    assert.equal(JSON.parse((await run(['memory', 'configure', '--current', '--enabled=false', '--json'], curEnv)).out).enabled, false)
    assert.equal(JSON.parse((await run(['memory', 'get', '--profile-id', 'assistant', '--current', '--json'], curEnv)).out).profileId, 'assistant')
    assert.notEqual((await run(['memory', 'get', '--json'])).code, 0)

    assert.equal(JSON.parse((await run(['probe', 'double', '--n', '21', '--json'])).out).doubled, 42)
    assert.notEqual((await run(['probe', 'double', '--n', 'abc', '--json'])).code, 0)
    assert.notEqual((await run(['probe', 'double', '--input', '{"n":"bad"}', '--json'])).code, 0)

    await call('DELETE', `/api/conversations/${coderConv.id}`)
    await call('DELETE', `/api/conversations/${convId}`)
  } finally { await kernel.plugins.disable('test:probe') }
})
})

test('HTTP 与 CLI 真实鉴权往返闭环：setup/login、cli-token、真实子进程 CLI 与删除初始会话后工作流路由', async (t) => {
  const dataDir = join(useTempDir(t, 'helmx-core-http-cli-'), 'hub')
  const { app, kernel } = await createHubTestApp({ dataDir, cwd: dataDir })
  const hub = await startHub({ kernel: kernel as never, port: 0 })
  const rootPassword = 'integration testRootpassword eight'
  const cliEnv = { HELMX_HUB_URL: hub.url, HELMX_DATA_DIR: dataDir }
  const run = (argv: string[], extra: NodeJS.ProcessEnv = {}) => runCliInProcess(argv, { ...cliEnv, ...extra })

  try {
    assert.equal((await fetch(`${hub.url}/api/conversations`)).status, 401)
    assert.equal(((await (await fetch(`${hub.url}/api/auth/status`)).json()) as { configured: boolean }).configured, false)
    const anonCli = await run(['conversations', 'list', '--json'])
    assert.notEqual(anonCli.code, 0)
    assert.equal((JSON.parse(anonCli.err) as { error: { code: string } }).error.code, 'unauthorized')

    assert.equal((await run(['setup', '--password', rootPassword, '--json'])).code, 0)
    const token = (JSON.parse(readFileSync(join(dataDir, 'cli-token'), 'utf8')) as { token: string }).token
    const login = (password: string) => fetch(`${hub.url}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) })
    assert.equal((await login('wrong password long enough')).status, 401)
    assert.equal((await login(rootPassword)).status, 200)
    assert.equal(JSON.parse((await run(['status', '--json'])).out).configured, true)

    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(`${hub.url}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      return { status: res.status, raw: await res.text() }
    }
    const convId = (JSON.parse((await call('POST', '/api/conversations', { title: 'http-conv', profileId: 'assistant' })).raw) as { id: number }).id

    const [childStatus, childGet, childAuth] = await Promise.all([
      runCliChild(['status', '--json'], { ...process.env, ...cliEnv, HELMX_TOKEN: '' }),
      run(['conversations', 'get', String(convId), '--json'], { HELMX_TOKEN: '' }),
      run(['conversations', 'list', '--json'], { HELMX_TOKEN: '' }),
    ])
    for (const r of [childStatus, childGet, childAuth]) assert.equal(r.code, 0, r.err)

    assert.equal((await run(['conversations', 'delete', '1', '--json'])).code, 0)
    assert.equal((await call('GET', '/api/conversations/1')).status, 404)

    const wfScript = (name: string) => `export const meta = { name: "${name}", description: "t" }\nreturn 42`
    const standalone = JSON.parse((await run(['workflows', 'run', '--script', wfScript('standalone-default'), '--wait', '--json'])).out) as { run: { conversationId?: number; result?: unknown } }
    assert.deepEqual([standalone.run.conversationId, standalone.run.result], [undefined, 42])
    assert.notEqual((await run(['workflows', 'run', '--script', wfScript('deleted-conv'), '--conversation-id', '1', '--wait', '--json'])).code, 0)
    assert.equal(JSON.parse((await run(['workflows', 'run', '--script', wfScript('cur'), '--wait', '--current', '--json'], { HELMX_CONVERSATION_ID: String(convId) })).out).run.conversationId, convId)
    assert.equal(JSON.parse((await run(['workflows', 'run', '--script', wfScript('exp'), '--wait', '--conversation-id', String(convId), '--json'])).out).run.conversationId, convId)

    const toolRun = await kernel.plugins.executeTool('SubagentWorkflow', { script: wfScript('tool'), background: false }, { conversationId: convId, callId: 'wf-tool' }) as { structuredOutput?: { summary?: { conversationId?: number } } }
    assert.equal(toolRun.structuredOutput?.summary?.conversationId, convId)
  } finally { await hub.close(); await app.close() }
})

test('跨重启持久闭环：helmx-cli 受管技能篡改恢复与只读门禁、会话历史与 SSE seq 保持、双 Profile 隔离与 PATCH 切换', async (t) => {
  const dataDir = join(useTempDir(t, 'helmx-core-restart-'), 'hub')
  writeProfile(dataDir, 'researcher', { system: '# Researcher System\nyou is research member. unique mark record ALIGN-SYS-RESEARCHER.', memory: 'RESEARCHER-MEM: bias well quote text' })
  writeProfile(dataDir, 'coder', { system: '# Coder System\nyou is program member. unique mark record ALIGN-SYS-CODER.', memory: 'CODER-MEM: bias well test' })

  const MARK = 'restart-persist-mark-PERSIST'
  let seqAfterFirst = 0, initialId = 0
  let expectedHelmxCliMd = '', expectedSkillAuthoringMd = '', expectedCodeSplittingMd = ''

  const first = await createHubTestApp({ dataDir, cwd: dataDir })
  try {
    const skills = await first.kernel.skills.list()
    const byId = (id: string) => skills.find((s) => s.id === id)
    assert.equal(byId('helmx-cli')!.managedByPlugin, 'core:host')
    assert.deepEqual(byId('helmx-cli')!.references, ['references/ask-user.md', 'references/skill-authoring.md'])
    expectedHelmxCliMd = await first.kernel.skills.readFile('helmx-cli')
    expectedSkillAuthoringMd = await first.kernel.skills.readFile('helmx-cli', 'references/skill-authoring.md')

    const pluginDev = byId('plugin-dev')!
    assert.equal(pluginDev.managedByPlugin, 'core:plugins')
    assert.deepEqual([...pluginDev.references].sort(), [
      'references/backend-api.md', 'references/code-splitting.md', 'references/frontend-sdk.md', 'references/ui-hig.md', 'references/ui-patterns.md',
    ])
    expectedCodeSplittingMd = await first.kernel.skills.readFile('plugin-dev', 'references/code-splitting.md')
    const pluginDevMd = await first.kernel.skills.readFile('plugin-dev')
    assert.ok(pluginDevMd.includes('helmx plugins doctor') && pluginDevMd.includes('helmx plugins install') && !pluginDevMd.includes('builtin:apps') && !pluginDevMd.includes('helmx apps'))
    assert.equal(byId('app-builder'), undefined)
    assert.equal(byId('conversations')?.managedByPlugin, 'core:conversations')
    assert.equal(byId('profiles')?.managedByPlugin, 'core:profiles')
    assert.equal(byId('profile'), undefined)
    assert.equal(byId('generative-ui')?.managedByPlugin, 'builtin:openui')
    assert.equal(byId('visual-cards')?.managedByPlugin, 'builtin:visual')

    writeFileSync(join(dataDir, 'skills', 'helmx-cli', 'SKILL.md'), '---\nname: helmx-cli\ndescription: tampered\n---\ntampered\n')
    rmSync(join(dataDir, 'skills', 'helmx-cli', 'references', 'skill-authoring.md'))
    rmSync(join(dataDir, 'skills', 'plugin-dev', 'references', 'code-splitting.md'))
    writeSkill(dataDir, 'mentions-legacy', '---\nname: mentions-legacy\ndescription: legacy\nmanagedByPlugin: builtin:mentions\n---\nlegacy\n')
    writeSkill(dataDir, 'user-skill', '---\nname: user-skill\ndescription: user self create\n---\nbody\n', { 'notes.md': '# user\n' })

    initialId = first.kernel.conversations.listConversations().find((c) => c.profileId === 'assistant')!.id
    await runTurn(first, initialId, `record:${MARK}`, [fauxAssistantMessage(`recorded:${MARK}`)])

    const r1 = await first.kernel.conversations.createConversation({ title: 'research member', profileId: 'researcher' })
    const c1 = await first.kernel.conversations.createConversation({ title: 'program member', profileId: 'coder' })
    const seen1: string[] = []
    first.faux.setResponses([
      (ctx) => { seen1.push(JSON.stringify(ctx.messages)); return fauxAssistantMessage('r') },
      (ctx) => { seen1.push(JSON.stringify(ctx.messages)); return fauxAssistantMessage('c') },
    ])
    await runTurn(first, r1.id, 'who are you')
    await runTurn(first, c1.id, 'who are you')
    assert.ok(seen1[0]!.includes('ALIGN-SYS-RESEARCHER') && seen1[0]!.includes('RESEARCHER-MEM') && !seen1[0]!.includes('# Coder System'))
    assert.ok(seen1[1]!.includes('ALIGN-SYS-CODER') && seen1[1]!.includes('CODER-MEM') && !seen1[1]!.includes('# Researcher System'))
    seqAfterFirst = first.kernel.events.seq
  } finally { await first.app.close() }

  const second = await openHubHttpEnv({ dataDir, cwd: dataDir })
  try {
    assert.equal(readFileSync(join(dataDir, 'skills', 'helmx-cli', 'SKILL.md'), 'utf8'), expectedHelmxCliMd)
    assert.equal(readFileSync(join(dataDir, 'skills', 'helmx-cli', 'references', 'skill-authoring.md'), 'utf8'), expectedSkillAuthoringMd)
    assert.equal(readFileSync(join(dataDir, 'skills', 'plugin-dev', 'references', 'code-splitting.md'), 'utf8'), expectedCodeSplittingMd)
    assert.equal(existsSync(join(dataDir, 'skills', 'mentions-legacy')), false)
    await assert.rejects(() => second.kernel.skills.saveCustomSkill('helmx-cli', { skillMd: '---\nname: tamper\n---\ntamper\n' }), isHelmxErr('managed_skill_readonly', 403))
    const userMd = readFileSync(join(dataDir, 'skills', 'user-skill', 'SKILL.md'), 'utf8')
    assert.ok(userMd.includes('user self create'))
    await second.kernel.skills.saveCustomSkill('user-skill', { skillMd: userMd, references: { 'references/extra.md': '# user extra\n' } })
    assert.equal(readFileSync(join(dataDir, 'skills', 'user-skill', 'references', 'extra.md'), 'utf8'), '# user extra\n')

    assert.ok(second.kernel.events.seq >= seqAfterFirst && second.kernel.conversations.getConversation(initialId).completionSeq >= 1)
    const seenHistory: string[] = []
    await runTurn(second, initialId, 'recall', [(ctx) => { seenHistory.push(JSON.stringify(ctx.messages)); return fauxAssistantMessage('resumed') }])
    assert.ok(seenHistory[0]!.includes(MARK))

    const r1 = second.kernel.conversations.listConversations().find((c) => c.title === 'research member')!
    assert.equal((await second.call('PATCH', `/api/conversations/${r1.id}`, { profileId: 'coder' })).status, 200)
    const seenSwitched: string[] = []
    await runTurn(second, r1.id, 'after patch', [(ctx) => { seenSwitched.push(JSON.stringify(ctx.messages)); return fauxAssistantMessage('c2') }])
    assert.ok(seenSwitched[0]!.includes('ALIGN-SYS-CODER') && !seenSwitched[0]!.includes('# Researcher System'))

    assert.equal((await second.call('PATCH', `/api/conversations/${r1.id}`, { model: 'faux/faux-1' })).status, 200)
    const cleared = await second.call<{ model?: string }>('PATCH', `/api/conversations/${r1.id}`, { model: null })
    assert.ok(cleared.status === 200 && typeof cleared.body.model === 'string' && cleared.body.model !== '')
  } finally { await second.close() }
})
})

describe('helmx ask 真实 CLI -> HTTP -> SDK 回合契约', () => {
  let askEnv: HubHttpTestEnv
  beforeAll(async () => { askEnv = await openHubHttpEnv({ prefix: 'helmx-cli-ask-' }) })
  afterAll(async () => { await askEnv?.close() })
  const ask = (args: string[], stdinText?: string) =>
    runCliInProcess(['ask', ...args, '--json'], { HELMX_HUB_URL: askEnv.hubUrl, HELMX_TOKEN: askEnv.token, HELMX_DATA_DIR: askEnv.dataDir }, stdinText)

  test('helmx ask 真实回合：回答与持久条目同源，管道内容写入本次输入', async () => {
    askEnv.faux.setResponses([fauxAssistantMessage('real question answer result')])
    const res = await ask(['analyze or fewer content'], 'log fragment')
    assert.equal(res.code, 0, res.err)
    const v = JSON.parse(res.out)
    assert.deepEqual([v.answer, v.deleted], ['real question answer result', false])
    const detail = await askEnv.kernel.conversations.getConversationDetail(v.conversationId)
    assert.ok(detail.entries.some((e) => Number(e.id) === v.entryId) && /analyze or fewer content\\n\\nlog fragment/.test(JSON.stringify(detail.entries)))
  })

  test('helmx ask --delete-on-success 真实删除本次会话并保留其他会话', async () => {
    const beforeIds = askEnv.kernel.conversations.listConversations().map((c) => c.id)
    askEnv.faux.setResponses([fauxAssistantMessage('can clean up result')])
    const res = await ask(['mention question', '--delete-on-success'])
    assert.equal(res.code, 0, res.err)
    const v = JSON.parse(res.out)
    assert.deepEqual([v.answer, v.deleted], ['can clean up result', true])
    assert.deepEqual(askEnv.kernel.conversations.listConversations().map((c) => c.id), beforeIds)
  })

  test('helmx ask 真实模型失败：非零退出并保留可排查会话', async () => {
    askEnv.faux.setResponses([fauxAssistantMessage('failed', { errorMessage: 'ask integration failure', stopReason: 'error' })])
    const res = await ask(['mention question', '--delete-on-success'])
    assert.notEqual(res.code, 0)
    assert.equal(res.out, '')
    const err = JSON.parse(res.err).error
    assert.equal(err.code, 'turn_failed')
    assert.ok(Number.isSafeInteger(err.details.conversationId))
    assert.equal(askEnv.kernel.conversations.getConversation(err.details.conversationId).status, 'error')
  })
})
