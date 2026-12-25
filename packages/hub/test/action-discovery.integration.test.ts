/**
 * 动作发现运行时集成验证（真实 createHelmx + faux provider 最终模型请求断言）。
 */
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@earendil-works/pi-ai/providers/faux'
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript'
import type { ConversationEntry, PluginDefinition } from '@helmx/protocol'
import { initGitRepo } from '@helmx/test-kit/git'
import { PROCESS_SCAN_SUPPORTED, useTempDir } from '@helmx/test-kit/node'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, test } from 'vitest'
import { managementOf, openHubTestEnv, runTurn, type HubTestEnv } from './helpers/hub-test-env.js'

let env: HubTestEnv
const requests: Array<{ toolNames: string[]; sectionsById: Record<string, string | null> }> = []
beforeAll(async () => { env = await openHubTestEnv({ prefix: 'helmx-action-discovery-' }) })
afterAll(async () => { await env?.close() })

const capture = (): FauxResponseStep => (ctx) => {
  const sectionsById: Record<string, string | null> = {}
  for (const m of ctx.messages as unknown as Array<Record<string, unknown>>) {
    if (m.role === 'system' && m.sections && typeof m.sections === 'object') Object.assign(sectionsById, m.sections)
  }
  requests.push({ toolNames: getCurrentTools(ctx.messages as never).map((t) => t.name), sectionsById })
  return fauxAssistantMessage('captured')
}
const tc = (name: string, input: Record<string, unknown>): FauxResponseStep =>
  () => fauxAssistantMessage([fauxToolCall(name, input as Record<string, never>)], { stopReason: 'toolUse' })
const actionsSection = (r: { sectionsById: Record<string, string | null> }) => r.sectionsById['prompt.actions']
const toolResultTexts = (entries: ConversationEntry[]) =>
  entries.filter((e) => e.kind === 'pi.tool-result').flatMap((e) => (e.model ?? []) as Array<Record<string, unknown>>).map((m) => JSON.stringify(m)).join('\n')

async function captureTurn(convId: number, text: string) {
  requests.length = 0
  await runTurn(env, convId, text, [capture()])
  return requests[0]!
}

test('动作目录生命周期：普通插件启用进目录、XML 转义与紧凑签名、停用清空；磁盘外部插件 rescan/启停同步', async () => {
  const host = env.kernel.plugins
  const conv = await env.kernel.conversations.createConversation({ title: 'plain-action' })
  await host.register({
    id: 'demo:plain',
    definePlugin: (ctx) => {
      ctx.action({
        id: 'greet', description: 'many row description one row\nsecond row contains <xml> and & symbol',
        inputSchema: { type: 'object', properties: { name: { type: 'string' }, times: { type: 'number' }, config: { type: 'object', properties: { deep: { type: 'string' } } }, tags: { type: 'array', items: { type: 'string' } } }, required: ['name'] },
        outputSchema: { type: 'object' }, handler: () => ({ ok: true }),
      })
    },
  }, { enabled: true })

  try {
    const sec = actionsSection(await captureTurn(conv.id, 'one turn'))!
    for (const s of ['<available_actions>', 'demo:plain.greet', '&lt;xml&gt;', '&amp;', 'name: string(required)', 'times: number(optional)', 'config: object(embed set)(describe query)(optional)', 'tags: string[](optional)', 'CLI: helmx demo:plain greet', 'describe: true', 'not via bash']) {
      assert.ok(sec.includes(s), `missing ${s}`)
    }
    assert.ok(!sec.includes('\nsecond row') && !sec.includes('helmx actions list --json'))

    await host.disable('demo:plain')
    const r2 = await captureTurn(conv.id, 'second turn')
    assert.ok(!(actionsSection(r2) ?? '').includes('demo:plain'))
    for (const [id, text] of Object.entries(r2.sectionsById)) if (id !== 'prompt.actions') assert.ok(!(text ?? '').includes('demo:plain.greet'))
    assert.ok(!(actionsSection(await captureTurn(conv.id, 'third turn')) ?? '').includes('&lt;xml&gt;'))
  } finally { await host.disable('demo:plain').catch(() => {}) }

  // 磁盘外部插件
  const extDir = join(env.dataDir, 'installed-plugins', 'external-notice')
  mkdirSync(extDir, { recursive: true })
  writeFileSync(join(extDir, 'plugin.json'), JSON.stringify({ id: 'external-notice', name: 'external notify', version: '1.0.0', main: 'index.mjs' }))
  writeFileSync(join(extDir, 'index.mjs'), `export default { id: 'external-notice', definePlugin(ctx) { ctx.action({ id: 'send', description: 'disk ext notify', promptGuidelines: ['EXTERNAL_NOTICE_GUIDE guide'], inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false }, outputSchema: { type: 'object', properties: { delivered: { type: 'boolean' } }, required: ['delivered'] }, handler: () => ({ delivered: true }) }) } }`)
  try {
    assert.ok((await managementOf(env.kernel).rescan()).registered.includes('external-notice'))
    assert.ok(!actionsSection(await captureTurn(conv.id, 'before enable'))?.includes('external-notice'))
    await host.enable('external-notice')
    const sec = actionsSection(await captureTurn(conv.id, 'after enable'))!
    assert.ok(sec.includes('external-notice.send') && sec.includes('EXTERNAL_NOTICE_GUIDE') && sec.includes('CLI: helmx external-notice send'))
    await host.disable('external-notice')
    const after = await captureTurn(conv.id, 'after disable')
    assert.ok(!actionsSection(after)?.includes('external-notice') && !JSON.stringify(after.sectionsById).includes('EXTERNAL_NOTICE_GUIDE'))
  } finally { await host.disable('external-notice').catch(() => {}) }
})

test('作用域裁剪与 before_turn 剥离：不匹配会话不进目录不泄漏工具；剥离 run_action 时目录清空且直投不借道复现', async () => {
  const host = env.kernel.plugins
  const plainConv = await env.kernel.conversations.createConversation({ title: 'plain-scope' })
  const alphaConv = await env.kernel.conversations.createConversation({ title: 'alpha-scope', tags: ['alpha'] })

  await host.register({
    id: 'demo:scoped',
    definePlugin: (ctx) => {
      ctx.action({ id: 'plain_scoped', description: 'alpha', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, scope: { tags: ['alpha'] }, handler: () => ({ ok: true }) })
      ctx.action({ id: 'direct_scoped', description: 'alpha direct', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, exposeAsTool: true, scope: { tags: ['alpha'] }, handler: () => ({ ok: true }) })
    },
  }, { enabled: true })
  try {
    const out = await captureTurn(plainConv.id, 'outside scope')
    assert.ok(!(actionsSection(out) ?? '').includes('demo:scoped') && !out.toolNames.some((n) => n.includes('direct_scoped')) && out.toolNames.includes('run_action'))
    const inside = await captureTurn(alphaConv.id, 'inside scope')
    assert.ok(actionsSection(inside)?.includes('demo:scoped.plain_scoped') && !actionsSection(inside)!.includes('demo:scoped.direct_scoped') && inside.toolNames.some((n) => n.includes('direct_scoped')))
  } finally { await host.disable('demo:scoped') }

  await host.register({
    id: 'demo:reach',
    definePlugin: (ctx) => {
      ctx.action({ id: 'probe', description: 'p', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, handler: () => ({ ok: true }) })
      ctx.action({ id: 'direct_one', description: 'd', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, exposeAsTool: true, handler: () => ({ ok: true }) })
    },
  }, { enabled: true })
  await host.register({
    id: 'demo:stripper',
    definePlugin: (ctx) => {
      ctx.hook.onBeforeTurn((turn) => {
        const targets = ['run_action', ...turn.tools.map((t) => t.name).filter((n) => n.includes('direct_one'))]
        return { action: 'transform', value: { ...turn, tools: turn.tools.filter((t) => !targets.includes(t.name)) } }
      }, { priority: 100 })
    },
  }, { enabled: true })
  try {
    const stripConv = await env.kernel.conversations.createConversation({ title: 'strip-scope' })
    const stripped = await captureTurn(stripConv.id, 'strip turn')
    assert.equal(actionsSection(stripped), undefined)
    assert.ok(!stripped.toolNames.includes('run_action') && !stripped.toolNames.some((n) => n.includes('direct_one')) && !Object.values(stripped.sectionsById).join('\n').includes('demo:reach.direct_one'))

    await host.disable('demo:stripper')
    const restored = await captureTurn(stripConv.id, 'restore turn')
    assert.ok(restored.toolNames.includes('run_action') && actionsSection(restored)?.includes('demo:reach.probe') && restored.toolNames.some((n) => n.includes('direct_one')))
  } finally {
    await host.disable('demo:stripper').catch(() => {})
    await host.disable('demo:reach').catch(() => {})
  }
})

test('指引单次注入、CLI 覆写/隐藏、元数据重载更新与 describe 模式', async () => {
  const host = env.kernel.plugins
  const conv = await env.kernel.conversations.createConversation({ title: 'guide-cli-refresh' })

  await host.register({
    id: 'demo:guide-cli',
    definePlugin: (ctx) => {
      ctx.action({ id: 'direct_guided', description: 'd', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, exposeAsTool: true, promptSnippet: 'DIRECT_SNIPPET_MARKER', promptGuidelines: ['DIRECT_GUIDELINE_MARKER'], handler: () => ({ ok: true }) })
      ctx.action({ id: 'plain_guided', description: 'p', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, promptSnippet: 'PLAIN_SNIPPET_MARKER\nsecond', promptGuidelines: ['PLAIN_GUIDELINE_MARKER'], cli: { command: ['team', 'report', 'make'] }, handler: () => ({ ok: true }) })
      ctx.action({ id: 'secret_cmd', description: 'h', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, cli: { hidden: true }, handler: () => ({ ok: true }) })
    },
  }, { enabled: true })
  try {
    const req = await captureTurn(conv.id, 'guide turn')
    const sec = actionsSection(req)!
    const directSec = Object.entries(req.sectionsById).filter(([id]) => id.startsWith('prompt.tools.')).map(([, t]) => t ?? '').join('\n')
    assert.ok(directSec.includes('DIRECT_SNIPPET_MARKER') && directSec.includes('DIRECT_GUIDELINE_MARKER') && !directSec.includes('PLAIN_SNIPPET_MARKER'))
    assert.ok(!sec.includes('DIRECT_SNIPPET_MARKER') && !sec.includes('DIRECT_GUIDELINE_MARKER') && sec.includes('PLAIN_SNIPPET_MARKER') && sec.includes('PLAIN_GUIDELINE_MARKER'))
    assert.ok(sec.includes('refer quote (demo:guide-cli.plain_guided)') && sec.includes('note (demo:guide-cli.plain_guided)') && sec.includes('CLI: helmx team report make'))
    const idx = sec.indexOf('demo:guide-cli.secret_cmd')
    const nextIdx = sec.indexOf('- demo:', idx + 1)
    assert.ok(!sec.slice(idx, nextIdx === -1 ? sec.length : nextIdx).includes('CLI:'))
  } finally { await host.disable('demo:guide-cli') }

  let description = 'OLD_DESC_MARKER'
  const makeDef = (): PluginDefinition => ({
    id: 'demo:refresh',
    definePlugin: (ctx) => { ctx.action({ id: 'evolve', description, inputSchema: { type: 'object', properties: { q: { type: 'string' } } }, outputSchema: { type: 'object' }, handler: () => ({ ok: true }) }) },
  })
  await host.register(makeDef(), { enabled: true })
  try {
    assert.ok(actionsSection(await captureTurn(conv.id, 'before'))!.includes('OLD_DESC_MARKER'))
    description = 'NEW_DESC_MARKER'
    await host.disable('demo:refresh'); await host.unregister('demo:refresh'); await host.register(makeDef()); await host.enable('demo:refresh')
    const refreshed = actionsSection(await captureTurn(conv.id, 'after'))!
    assert.ok(refreshed.includes('NEW_DESC_MARKER') && !refreshed.includes('OLD_DESC_MARKER'))
  } finally { await host.disable('demo:refresh').catch(() => {}) }

  // describe 模式
  let runs = 0
  await host.register({
    id: 'demo:describe',
    definePlugin: (ctx) => {
      ctx.action({ id: 'nested', description: 'nested', inputSchema: { type: 'object', properties: { payload: { type: 'object', properties: { deep: { type: 'string' }, list: { type: 'array', items: { type: 'number' } } } } }, required: ['payload'] }, outputSchema: { type: 'object', properties: { echoed: { type: 'boolean' } } }, handler: () => { runs += 1; return { echoed: true } } })
      ctx.action({ id: 'alpha_only', description: 'alpha', inputSchema: { type: 'object' }, outputSchema: { type: 'object' }, scope: { tags: ['alpha'] }, handler: () => ({ ok: true }) })
    },
  }, { enabled: true })
  try {
    await runTurn(env, conv.id, 'query schema', [tc('run_action', { actionId: 'demo:describe.nested', describe: true }), capture()])
    assert.equal(runs, 0)
    const desc = toolResultTexts((await env.kernel.conversations.getConversationDetail(conv.id)).entries)
    assert.ok(['demo:describe', 'nested', 'payload', 'deep', 'outputSchema'].every((s) => desc.includes(s)))

    await runTurn(env, conv.id, 'exec', [tc('run_action', { actionId: 'demo:describe.nested', input: { payload: { deep: 'x' } } }), capture()])
    assert.equal(runs, 1)

    const scopedConv = await env.kernel.conversations.createConversation({ title: 'describe-scoped' })
    await runTurn(env, scopedConv.id, 'out scope', [tc('run_action', { actionId: 'demo:describe.alpha_only', describe: true }), capture()])
    assert.ok(toolResultTexts((await env.kernel.conversations.getConversationDetail(scopedConv.id)).entries).includes('scope'))

    await host.disable('demo:describe')
    const disConv = await env.kernel.conversations.createConversation({ title: 'describe-disabled' })
    await runTurn(env, disConv.id, 'disabled', [tc('run_action', { actionId: 'demo:describe.nested', describe: true }), capture()])
    assert.ok(toolResultTexts((await env.kernel.conversations.getConversationDetail(disConv.id)).entries).includes('does not declare action'))
  } finally { await host.disable('demo:describe').catch(() => {}) }
})

test('Skill-First 内置插件零默认 <available_actions>；internal/ui 403 硬拦截；cleanup_worktree 与 workflow_steer 静态稳定暴露', async (t) => {
  const conv = await env.kernel.conversations.createConversation({ title: 'worktree-actions-dir' })
  const req = await captureTurn(conv.id, 'show actions')
  assert.equal(actionsSection(req), undefined)
  assert.ok(req.toolNames.includes('cleanup_worktree') && req.toolNames.includes('workflow_steer') && env.kernel.plugins.listTools().some((x) => x.name === 'cleanup_worktree'))
  for (const text of Object.values(req.sectionsById)) {
    for (const secret of ['acquire_worktree', 'release_worktree_hold', 'builtin:tiers.replace']) assert.ok(!(text ?? '').includes(secret))
  }

  const guardConv = await env.kernel.conversations.createConversation({ title: 'visibility-guard' })
  await runTurn(env, guardConv.id, 'probe', [
    tc('run_action', { actionId: 'builtin:worktree.list_worktrees', input: {} }),
    tc('run_action', { actionId: 'builtin:tiers.list', describe: true }),
    tc('run_action', { actionId: 'builtin:worktree.acquire_worktree', describe: true }),
    tc('run_action', { actionId: 'builtin:worktree.acquire_worktree', input: { conversationId: guardConv.id, parentConversationId: 1, hold: { holdId: 'x', label: 'y' } } }),
    tc('run_action', { actionId: 'builtin:worktree.release_worktree_hold', input: { worktreeId: 'local:/x', holdId: 'h' } }),
    tc('run_action', { actionId: 'builtin:tiers.replace', describe: true }),
    tc('run_action', { actionId: 'builtin:tiers.replace', input: { tiers: {} } }),
    capture(),
  ])
  const resTexts = toolResultTexts((await env.kernel.conversations.getConversationDetail(guardConv.id)).entries)
  assert.ok(resTexts.includes('\\"worktrees\\":[]') && resTexts.includes('\\"pluginId\\": \\"builtin:tiers\\"') && resTexts.includes('\\"id\\": \\"list\\"'))
  assert.ok(resTexts.includes("visibility 'internal'") && resTexts.includes("visibility 'ui'") && !resTexts.includes('parentConversationId'))

  const repoDir = useTempDir(t, 'helmx-action-discovery-wt-')
  initGitRepo(repoDir)
  const wtParent = await env.kernel.conversations.createConversation({ title: 'wt-p', cwd: repoDir })
  const wtChild = await env.kernel.conversations.createConversation({ title: 'wt-c', cwd: repoDir })
  const caller = { surface: 'plugin' as const, callerPluginId: 'test:wt-gate' }
  const acquired = (await env.kernel.plugins.invokeAction('builtin:worktree', 'acquire_worktree', { conversationId: wtChild.id, parentConversationId: wtParent.id, hold: { holdId: 'h1', label: 'gate' } }, {}, caller)) as { worktreeId: string }
  try {
    const activeReq = await captureTurn(wtParent.id, 'active wt')
    assert.ok(activeReq.toolNames.includes('cleanup_worktree') && actionsSection(activeReq) === undefined)
  } finally {
    await env.kernel.plugins.invokeAction('builtin:worktree', 'release_worktree_hold', { worktreeId: acquired.worktreeId, holdId: 'h1' }, {}, caller)
    const cleanupInput = { worktreeId: acquired.worktreeId, deleteBranch: true, force: true }
    if (!PROCESS_SCAN_SUPPORTED) {
      await assert.rejects(() => env.kernel.plugins.invokeAction('builtin:worktree', 'cleanup_worktree', cleanupInput), (e: any) => e.code === 'worktree_usage_unverifiable')
    }
    await env.kernel.plugins.invokeAction('builtin:worktree', 'cleanup_worktree', PROCESS_SCAN_SUPPORTED ? cleanupInput : { ...cleanupInput, allowUnverifiedUsage: true })
  }
  assert.ok((await captureTurn(wtParent.id, 'after cleanup')).toolNames.includes('cleanup_worktree'))
})

test('卡片校验失败仅返回诊断，成功后从原会话与分叉历史取回同一份长源码', async () => {
  const conversations = env.kernel.conversations
  const source = await conversations.createConversation({ title: 'card-replay' })
  const ui = { language: 'ui', code: `root = Card([${Array(4).fill(`Text("${'a'.repeat(17_000)}")`).join(',')}, Text("Last value")])` }
  const visual = { language: 'svg', code: '<svg viewBox="0 0 80 20"><text x="0" y="14">Done</text></svg>' }
  await runTurn(env, source.id, 'present two cards', [
    tc('present_visual', { language: 'svg', code: '<svg><script>bad()</script></svg>' }),
    tc('present_visual', visual),
    tc('run_action', { actionId: 'builtin:openui.present', input: ui }),
    () => fauxAssistantMessage('done'),
  ])
  const fork = await conversations.forkConversation(source.id)
  for (const id of [source.id, fork.id]) {
    const { entries } = await conversations.getConversationDetail(id)
    const results = entries.filter(e => e.kind === 'pi.tool-result').map(e => e.model?.[0] as { isError?: boolean; content: { text: string }[]; details?: { accepted?: boolean; language?: string } })
    assert.equal(results.length, 3)
    assert.ok(results[0]!.isError && !results[0]!.details?.accepted)
    const receipts = results.slice(1).map(x => x.details ?? JSON.parse(x.content[0]!.text))
    assert.deepEqual(receipts.map(x => [x.accepted, x.language]), [[true, 'svg'], [true, 'ui']])
    assert.doesNotMatch(JSON.stringify(results), /Last value/)
    const preview = entries.find(e => e.kind === 'pi.assistant' && (e.data as { truncated?: boolean })?.truncated)
    assert.ok(preview)
    const summary = preview.model?.[0] as { content: { arguments: { actionId: string; _truncated?: boolean } }[] }
    assert.equal(summary.content[0]!.arguments.actionId, 'builtin:openui.present')
    assert.equal(summary.content[0]!.arguments._truncated, true)
    const original = await conversations.getConversationEntry(id, preview.id)
    const message = original.model?.[0] as { content: { arguments: unknown }[] }
    assert.deepEqual(message.content[0]!.arguments, { actionId: 'builtin:openui.present', input: ui })
  }
})
