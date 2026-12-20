/**
 * Contract-driven gate for Skill-First action coverage, anti-phantom boundaries,
 * parity allowlists, byte-size budgets, and zero-spill live discovery/skill loading.
 */
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from '@earendil-works/pi-ai/providers/faux'
import { CORE_OPERATIONS, type CoreOperationSpec } from '@helmx/protocol'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, test } from 'vitest'
import { openHubTestEnv, runTurn, type HubTestEnv } from './helpers/hub-test-env.js'

const NON_AGENT_PUBLIC_ACTIONS: Readonly<Record<string, string>> = {
  'builtin:changes.inspect_workspace': 'Web Changes panel / CLI; agents use bash or discover',
  'builtin:changes.inspect_workspace_file': 'Web Changes panel / CLI; agents use bash or discover',
  'builtin:steps.get': 'CLI/UI checklist query; agents drive update_steps tool',
  'builtin:steps.clear': 'CLI/UI checklist clear; agents drive update_steps({ steps: [] })',
  'builtin:mentions.list_mentionable': 'Web @ completer / CLI; agents get <available_profiles>',
  'builtin:mentions.list_workspace_files': 'Web @ completer / CLI; agents use read/bash',
  'builtin:mentions.list_conversations': 'Web @/# completer / CLI; agents use core:conversations.list',
  'builtin:mentions.list_artifacts': 'Web @ completer / CLI; agents use core:conversations.artifacts_list',
  'builtin:title.generate': '/title command & auto-title hook; agents use core:conversations.update',
  'builtin:context-receipt.get': 'Web Composer receipt popover / CLI diagnostic query',
  'builtin:context-receipt.history': 'Web Composer receipt popover / CLI diagnostic history',
  'builtin:btw.ask': 'Human /btw side-thread UI/CLI action; agents use subagent',
  'builtin:btw.stop': 'Human /btw abort control for Web dock tray / CLI',
  'builtin:btw.dismiss': 'Human /btw discard & cleanup for Web dock tray / CLI',
  'builtin:btw.keep': 'Human /btw promotion to permanent human conversation',
  'builtin:btw.join': 'Human /btw selective join back to parent conversation',
  'builtin:workflow.mark_read': 'Human unread-clear control for standalone workflow runs',
}

const CORE_HOST_DELEGATED_DOMAINS = new Set(['core:models', 'core:plugins', 'core:asks', 'core:skills', 'core:templates', 'core:preferences'])

const ALLOWED_NON_ACTION_CORE_OPERATIONS: Readonly<Record<string, string>> = {
  'nodes.issue': 'Security red line: issues plaintext node JOIN token',
  'providers.list': 'Security red line: exposes raw upstream gateway config',
  'providers.set': 'Security red line: mutates upstream LLM gateway endpoints',
  'credentials.list': 'Security red line: enumerates encrypted server credential IDs',
  'credentials.set': 'Security red line: writes secret API keys/tokens',
  'credentials.delete': 'Security red line: deletes encrypted server credentials',
  'auth.status': 'Pre-auth bootstrap/session status probe for Web/CLI login',
  'auth.setup': 'Security red line: initializes admin password & issues plaintext token',
  'auth.login': 'Security red line: exchanges admin password for plaintext token',
  'plugins.install': 'Security red line: installs arbitrary trusted Node plugin packages',
  'plugins.update': 'Security red line: replaces trusted in-process plugin code',
  'plugins.remove': 'Security red line: removes plugin packages from disk',
  'omnibox.search': 'Web/CLI interactive Mod+K Omnibox aggregate view helper',
  'omnibox.suggest': 'Web/CLI interactive Mod+K Omnibox empty-state suggestion helper',
}

const ALLOWED_BUILTIN_UI_ONLY_ACTIONS: Readonly<Record<string, string>> = {
  'builtin:swarm.complete_board_members': 'Web composer @-mention completer helper',
  'builtin:workflow.complete_workflows': 'Web Composer /workflow: name completer helper',
  'builtin:steps.dismiss': 'Web live checklist banner UI dismiss state action',
  'builtin:tiers.replace': 'Web Model Tiers Center atomic full-table form save',
}

interface CapturedRequest {
  sectionsById: Record<string, string | null>
  toolResults: Array<{ toolName: string; isError: boolean; text: string }>
}

let env: HubTestEnv
const captured: CapturedRequest[] = []
beforeAll(async () => { env = await openHubTestEnv({ prefix: 'helmx-skill-action-coverage-' }) })
afterAll(async () => { await env?.close() })

const toolCallStep = (name: string, input: Record<string, unknown>): FauxResponseStep =>
  () => fauxAssistantMessage([fauxToolCall(name, input as Record<string, never>)], { stopReason: 'toolUse' })

const capture = (): FauxResponseStep => (ctx) => {
  const sectionsById: Record<string, string | null> = {}
  const toolResults: CapturedRequest['toolResults'] = []
  for (const raw of ctx.messages as unknown as Array<Record<string, unknown>>) {
    if (raw.role === 'system' && raw.sections && typeof raw.sections === 'object') Object.assign(sectionsById, raw.sections)
    if (raw.role === 'toolResult' || raw.role === 'tool') {
      const content = raw.content as Array<{ type?: string; text?: string }> | string | undefined
      const text = Array.isArray(content) ? content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text!).join('\n') : typeof content === 'string' ? content : ''
      toolResults.push({ toolName: typeof raw.toolName === 'string' ? raw.toolName : '', isError: raw.isError === true, text })
    }
  }
  captured.push({ sectionsById, toolResults })
  return fauxAssistantMessage('captured turn')
}

async function loadManagedSkillDocs() {
  const skills = await env.kernel.skills.list()
  return Promise.all(skills.filter((s) => s.managedByPlugin !== undefined).map(async (s) => {
    const skillMd = await env.kernel.skills.readFile(s.id, 'SKILL.md')
    const refEntries = await Promise.all(s.references.map(async (p) => ({ path: p, text: await env.kernel.skills.readFile(s.id, p) })))
    return { id: s.id, owner: s.managedByPlugin!, skillMd, refEntries, refTexts: refEntries.map((r) => r.text) }
  }))
}

test('contract gate: every reachable hidden action is documented in same-owner SKILL.md (or allowlist) without 403/cross-plugin phantoms', async () => {
  const managedDocs = await loadManagedSkillDocs()
  const pluginDeps = new Map(env.kernel.plugins.list().map((p) => [p.id, new Set(p.dependencies ?? [])]))
  const skillsByOwner = new Map<string, typeof managedDocs>()
  for (const doc of managedDocs) skillsByOwner.set(doc.owner, [...(skillsByOwner.get(doc.owner) ?? []), doc])

  const seenPublicReachable = new Set<string>()
  const forbiddenIds: string[] = []

  for (const m of env.kernel.plugins.listActions()) {
    const qualified = `${m.pluginId}.${m.id}`
    if (m.visibility === 'ui' || m.visibility === 'internal') { forbiddenIds.push(qualified); continue }
    if (Array.isArray(m.scope?.conversationIds) && m.scope.conversationIds.length === 0) continue
    if (m.exposeToPrompt !== false) continue
    seenPublicReachable.add(qualified)

    if (Object.hasOwn(NON_AGENT_PUBLIC_ACTIONS, qualified)) {
      assert.ok(NON_AGENT_PUBLIC_ACTIONS[qualified]!.trim().length > 0)
      continue
    }
    const owner = CORE_HOST_DELEGATED_DOMAINS.has(m.pluginId) ? 'core:host' : m.pluginId
    const ownerSkills = skillsByOwner.get(owner) ?? []
    assert.ok(ownerSkills.length > 0, `Action "${qualified}" has no managed skill for owner "${owner}"`)
    const token = m.exposeAsTool === true ? m.toolName : qualified
    assert.ok(typeof token === 'string' && token.length > 0 && ownerSkills.some((s) => s.skillMd.includes(token)), `Action "${qualified}" missing "${token}" in ${owner} SKILL.md`)
  }

  for (const allowlisted of Object.keys(NON_AGENT_PUBLIC_ACTIONS)) assert.ok(seenPublicReachable.has(allowlisted), `Stale NON_AGENT_PUBLIC_ACTIONS: "${allowlisted}"`)
  for (const forbidden of forbiddenIds) for (const s of managedDocs) assert.equal(s.skillMd.includes(forbidden), false, `Skill "${s.id}" references forbidden "${forbidden}"`)

  const builtinPrefixRe = /\b(builtin:[a-z0-9-]+)\./g
  for (const s of managedDocs) {
    if (!s.owner.startsWith('builtin:')) continue
    const deps = pluginDeps.get(s.owner) ?? new Set<string>()
    for (const text of [s.skillMd, ...s.refTexts]) {
      for (const [, target] of text.matchAll(builtinPrefixRe)) {
        assert.ok(target === s.owner || deps.has(target!), `Skill "${s.id}" (${s.owner}) hardcodes undeclared "${target}."`)
      }
    }
  }
})

test('parity anti-leak gate: freezes CORE_OPERATIONS action:false allowlist and builtin visibility:ui allowlist', () => {
  const liveActions = env.kernel.plugins.listActions()
  const liveById = new Map<string, (typeof liveActions)[number]>(liveActions.map((m) => [`${m.pluginId}.${m.id}`, m]))

  const actualNonAction: string[] = []
  for (const op of CORE_OPERATIONS as readonly CoreOperationSpec[]) {
    const q = `core:${op.domain}.${op.id}`
    if (op.action === false) { actualNonAction.push(op.key); assert.equal(liveById.has(q), false, `${q} must not be live`) }
    else assert.ok(liveById.has(q), `${q} must be live`)
  }
  for (const rationale of Object.values(ALLOWED_NON_ACTION_CORE_OPERATIONS)) assert.ok(rationale.trim().length > 0)
  assert.equal(Object.hasOwn(ALLOWED_NON_ACTION_CORE_OPERATIONS, 'conversations.bulk_delete'), false)
  assert.ok(liveById.has('core:conversations.bulk_delete'))
  assert.equal(Object.hasOwn(ALLOWED_NON_ACTION_CORE_OPERATIONS, 'nodes.dirs'), false)
  const nodesDirs = liveById.get('core:nodes.dirs')!
  assert.deepEqual([nodesDirs.visibility ?? 'public', nodesDirs.exposeToPrompt, nodesDirs.idempotent], ['public', false, true])
  assert.deepEqual(actualNonAction.sort(), Object.keys(ALLOWED_NON_ACTION_CORE_OPERATIONS).sort())

  const actualUi = [...liveById.entries()].filter(([, m]) => m.pluginId.startsWith('builtin:') && m.visibility === 'ui').map(([k]) => k).sort()
  for (const [q, rationale] of Object.entries(ALLOWED_BUILTIN_UI_ONLY_ACTIONS)) {
    assert.ok(rationale.trim().length > 0 && liveById.get(q)?.visibility === 'ui', `Stale UI allowlist: ${q}`)
  }
  assert.deepEqual(actualUi, Object.keys(ALLOWED_BUILTIN_UI_ONLY_ACTIONS).sort())

  const notesCli: ReadonlyArray<readonly [string, readonly string[]]> = [
    ['vaults', ['notes', 'vaults']], ['add_vault', ['notes', 'add-vault']], ['update_vault', ['notes', 'update-vault']],
    ['remove_vault', ['notes', 'remove-vault']], ['index', ['notes', 'index']], ['search', ['notes', 'search']],
    ['read', ['notes', 'read']], ['create', ['notes', 'create']], ['import', ['notes', 'import']],
    ['save', ['notes', 'save']], ['delete', ['notes', 'delete']], ['capture_conversation', ['notes', 'capture']],
    ['history', ['notes', 'history']], ['revision', ['notes', 'revision']], ['init_git', ['notes', 'init-git']],
    ['list_assets', ['notes', 'assets']],
    ['import_asset', ['notes', 'import-asset']], ['delete_asset', ['notes', 'delete-asset']], ['complete_notes', ['notes', 'complete_notes']],
  ]
  for (const [id, cli] of notesCli) {
    const m = liveById.get(`builtin:notes.${id}`)!
    assert.deepEqual([m.visibility ?? 'public', m.exposeToPrompt, m.cli?.command], ['public', false, cli])
  }
  const addProps = (liveById.get('builtin:notes.add_vault')?.inputSchema?.properties ?? {}) as Record<string, unknown>
  assert.ok('nodeId' in addProps && 'autoCommit' in addProps)
  const upSchema = liveById.get('builtin:notes.update_vault')?.inputSchema as { required?: string[]; properties?: Record<string, unknown> }
  assert.deepEqual(upSchema.required, ['id'])
  assert.ok('label' in (upSchema.properties ?? {}) && 'autoCommit' in (upSchema.properties ?? {}))
  assert.ok('model' in ((liveById.get('builtin:notes.capture_conversation')?.inputSchema?.properties ?? {}) as Record<string, unknown>))
})

test('byte budgets & zero-spill runtime: managed skills bounded; unfiltered discover & oversized references never spill', async () => {
  for (const s of await loadManagedSkillDocs()) {
    if (!s.owner.startsWith('core:') && !s.owner.startsWith('builtin:')) continue
    const budget = s.id === 'helmx-cli' ? 24 * 1024 : 16 * 1024
    assert.ok(Buffer.byteLength(s.skillMd, 'utf8') < budget, `${s.id} exceeds ${budget}B`)
    for (const r of s.refEntries) assert.ok(Buffer.byteLength(r.text, 'utf8') < 32 * 1024, `${s.id}/${r.path} exceeds 32KiB`)
  }

  const fixtureId = 'oversized-zero-spill-fixture'
  const expectedLarge = `# Oversized Zero-Spill Reference Fixture\n\n${'Line of detailed documentation exceeding 32 KiB threshold.\n'.repeat(700)}`
  assert.ok(Buffer.byteLength(expectedLarge, 'utf8') > 32 * 1024)
  await env.kernel.skills.saveCustomSkill(fixtureId, {
    skillMd: '---\nname: oversized-zero-spill-fixture\ndescription: fixture\n---\nSee references/large.md.\n',
    references: { 'references/large.md': expectedLarge },
  })
  try {
    const conv = await env.kernel.conversations.createConversation({ title: 'zero-spill' })
    captured.length = 0
    await runTurn(env, conv.id, 'discover and load', [
      toolCallStep('run_action', { discover: true }),
      toolCallStep('run_action', { discover: true, query: 'port-forward' }),
      toolCallStep('load_skill', { skillId: fixtureId, path: 'references/large.md' }),
      capture(),
    ])
    const [allRes, filtRes, loadRes] = captured[0]!.toolResults
    const discoverBytes = Buffer.byteLength(allRes?.text ?? '', 'utf8')
    assert.ok(allRes && !allRes.isError && allRes.toolName === 'run_action' && !allRes.text.includes('[Artifact]') && discoverBytes < 31 * 1024,
      `Action discovery returned ${discoverBytes} bytes`)
    const allItems = JSON.parse(allRes.text) as Array<Record<string, unknown>>
    for (const id of ['builtin:port-forward.create', 'builtin:terminal.create', 'core:nodes.list', 'core:nodes.dirs']) {
      assert.ok(allItems.some((i) => i.actionId === id))
    }
    assert.equal(allItems.find((i) => i.actionId === 'builtin:worktree.cleanup_worktree')?.toolName, 'cleanup_worktree')
    for (const item of allItems) {
      for (const k of ['pluginId', 'id', 'cli', 'exposeAsTool']) assert.equal(Object.hasOwn(item, k), false)
    }

    assert.deepEqual((JSON.parse(filtRes!.text) as Array<{ actionId: string }>).map((i) => i.actionId), [
      'builtin:port-forward.create', 'builtin:port-forward.delete', 'builtin:port-forward.list', 'builtin:port-forward.pause_runtime',
      'builtin:port-forward.start', 'builtin:port-forward.stop', 'builtin:port-forward.stop_all', 'builtin:port-forward.update',
      'core:nodes.forward_inspect', 'core:nodes.forward_stop', 'core:nodes.forwards',
    ])

    assert.ok(loadRes && !loadRes.isError && loadRes.toolName === 'load_skill' && Buffer.byteLength(loadRes.text, 'utf8') > 32 * 1024)
    assert.ok(!loadRes.text.includes('[Artifact]') && !loadRes.text.includes('output too long, truncated') && loadRes.text === expectedLarge)
  } finally { rmSync(join(env.dataDir, 'skills', fixtureId), { recursive: true, force: true }) }
})

test('lifecycle: builtin:port-forward skill appears in <available_skills> and disappears cleanly on disable', async () => {
  const conv = await env.kernel.conversations.createConversation({ title: 'pf-skill-lifecycle' })
  try {
    captured.length = 0
    await runTurn(env, conv.id, 'load port-forward', [toolCallStep('load_skill', { skillId: 'port-forward' }), capture()])
    const enabledCat = captured[0]!.sectionsById['profile.skills'] ?? ''
    assert.ok(enabledCat.includes('- port-forward:') && enabledCat.includes('- nodes:'))
    const [loaded] = captured[0]!.toolResults
    assert.ok(loaded && !loaded.isError)
    for (const aid of ['list', 'create', 'update', 'delete', 'start', 'stop', 'stop_all', 'pause_runtime']) {
      assert.ok(loaded.text.includes(`builtin:port-forward.${aid}`))
    }

    await env.kernel.plugins.disable('builtin:port-forward')
    captured.length = 0
    await runTurn(env, conv.id, 'try disabled', [toolCallStep('load_skill', { skillId: 'port-forward' }), capture()])
    assert.equal((captured[0]!.sectionsById['profile.skills'] ?? '').includes('- port-forward'), false)
    const last = captured[0]!.toolResults.at(-1)!
    assert.ok(last.isError && last.text.includes('skill_not_available'))
  } finally { await env.kernel.plugins.enable('builtin:port-forward').catch(() => {}) }
})
