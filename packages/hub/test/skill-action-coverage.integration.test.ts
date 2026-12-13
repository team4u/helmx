/**
 * Contract-driven gate for Skill-First action coverage, anti-phantom boundaries,
 * byte-size budgets, and zero-spill live discovery/skill loading (`run_action` / `load_skill`).
 */
import {
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseStep,
} from '@earendil-works/pi-ai/providers/faux'
import { CORE_OPERATIONS, type CoreOperationSpec } from '@helmx/protocol'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, test } from 'vitest'
import { openHubTestEnv, type HubTestEnv } from './helpers/hub-test-env.js'

/**
 * Public conversation-reachable actions intentionally driven by UI/CLI or dedicated tools
 * rather than advertised in a managed skill's Level-1 `SKILL.md` (every entry requires a concrete rationale).
 */
const NON_AGENT_PUBLIC_ACTIONS: Readonly<Record<string, string>> = {
  'builtin:changes.inspect_workspace':
    'Web Changes panel / CLI primary consumer; agents inspect local git via bash or discover via run_action({ discover: true, query: "workspace" })',
  'builtin:changes.inspect_workspace_file':
    'Web Changes panel / CLI primary consumer; agents inspect local git via bash or discover via run_action({ discover: true, query: "workspace" })',
  'builtin:steps.get':
    'CLI/UI checklist query; agents drive the live checklist via the update_steps tool',
  'builtin:steps.clear':
    'CLI/UI checklist clear; agents clear the live checklist via update_steps({ steps: [] })',
  'builtin:mentions.list_mentionable':
    'Web @ composer completer / CLI query; agents receive <available_profiles> via before_turn',
  'builtin:mentions.list_workspace_files':
    'Web @ composer completer / CLI workspace file picker; agents inspect workspace files directly via read/bash',
  'builtin:mentions.list_conversations':
    'Web @/# composer completer / CLI conversation picker; agents list conversations directly via core:conversations.list',
  'builtin:mentions.list_artifacts':
    'Web @ composer completer / CLI current-conversation artifact picker; agents inspect artifacts directly via core:conversations.artifacts_list + read_artifact',
  'builtin:title.generate':
    '/title slash command and auto-title hook; agents update titles directly via core:conversations.update',
  'builtin:context-receipt.get':
    'Web Composer receipt popover / CLI diagnostic query; agents inspect context receipts only on explicit diagnostic demand via run_action({ discover: true })',
  'builtin:context-receipt.history':
    'Web Composer receipt popover / CLI diagnostic history query; agents inspect context receipts only on explicit diagnostic demand via run_action({ discover: true })',
  'builtin:btw.ask':
    'Human-facing temporary /btw side-thread UI/CLI action; agents spawn forked subagents via subagent instead',
  'builtin:btw.stop':
    'Human-facing temporary /btw abort control for Web dock tray / CLI',
  'builtin:btw.dismiss':
    'Human-facing temporary /btw side-thread discard & cleanup for Web dock tray / CLI',
  'builtin:btw.keep':
    'Human-facing temporary /btw in-place promotion to permanent human conversation for Web strip / CLI',
  'builtin:btw.join':
    'Human-facing selective join of settled /btw side-thread reply back to the parent conversation for Web strip / CLI',
  'builtin:workflow.mark_read':
    'Human-facing unread-clear control for settled standalone workflow runs in Web Activity Overview / RunDrawer / CLI',
}

/** Core domains intentionally covered by `core:host` (`helmx-cli`) rather than separate domain skills. */
const CORE_HOST_DELEGATED_DOMAINS = new Set<string>([
  'core:models',
  'core:plugins',
  'core:asks',
  'core:skills',
  'core:templates',
  'core:preferences',
])

/**
 * Frozen allowlist of `CORE_OPERATIONS` permitted to declare `action: false`.
 * Every entry MUST carry an explicit security red-line or UI/view-helper rationale.
 * Business capabilities (e.g. `conversations.bulk_delete`, `conversations.runtime_model`, `skills.{save,delete}`)
 * must never be hidden behind `action: false`.
 */
const ALLOWED_NON_ACTION_CORE_OPERATIONS: Readonly<Record<string, string>> = {
  'nodes.issue':
    'Security red line: issues a one-time plaintext node JOIN token; human HTTP/CLI only.',
  'providers.list':
    'Security red line: exposes raw upstream gateway configuration; agents use sanitized core:models.providers.',
  'providers.set':
    'Security red line: mutates upstream LLM gateway endpoints and routing; human HTTP/CLI only.',
  'credentials.list':
    'Security red line: enumerates encrypted server credential IDs; human HTTP/CLI only.',
  'credentials.set':
    'Security red line: writes secret API keys/tokens; secrets must never enter model/action context.',
  'credentials.delete':
    'Security red line: deletes encrypted server credentials; human HTTP/CLI only.',
  'auth.status':
    'Pre-auth bootstrap/session status probe for Web/CLI login flows; not an in-session capability.',
  'auth.setup':
    'Security red line: initializes admin password and issues plaintext auth token; human HTTP/CLI only.',
  'auth.login':
    'Security red line: exchanges admin password for plaintext auth token; human HTTP/CLI only.',
  'plugins.install':
    'Security red line: installs arbitrary trusted in-process Node plugin packages; human HTTP/CLI only.',
  'plugins.update':
    'Security red line: downloads and replaces trusted in-process plugin code; human HTTP/CLI only.',
  'plugins.remove':
    'Security red line: uninstalls and removes plugin packages from disk; human HTTP/CLI only.',
  'omnibox.search':
    'Web/CLI interactive Mod+K Omnibox aggregate view helper across UI screens/commands/resources.',
  'omnibox.suggest':
    'Web/CLI interactive Mod+K Omnibox empty-state context suggestion view helper for active UI surfaces.',
}

/**
 * Frozen allowlist of built-in plugin actions permitted to declare `visibility: 'ui'`.
 * New business actions default to `visibility: 'public'` (with `exposeToPrompt: false` when prompt-quiet);
 * abusing `visibility: 'ui'` breaks CLI / `run_action` / Workflow parity and is hard-blocked here.
 */
const ALLOWED_BUILTIN_UI_ONLY_ACTIONS: Readonly<Record<string, string>> = {
  'builtin:swarm.complete_board_members':
    'Web composer @-mention completer helper bound via ctx.ui.composerCompleter; not a standalone CLI/workflow action.',
  'builtin:steps.dismiss':
    'Web live checklist banner UI dismiss state action; agents manage checklist steps via update_steps.',
  'builtin:tiers.replace':
    'Web Model Tiers Center atomic full-table form save; CLI/agents manage individual tiers via builtin:tiers.{set,remove,apply_template}.',
}

interface ExtractedToolResult {
  toolName: string
  isError: boolean
  text: string
}

interface CapturedRequest {
  sectionsById: Record<string, string | null>
  toolResults: ExtractedToolResult[]
}

let env: HubTestEnv
const captured: CapturedRequest[] = []

beforeAll(async () => {
  env = await openHubTestEnv({ prefix: 'helmx-skill-action-coverage-' })
})

afterAll(async () => {
  await env?.close()
})

function extractToolResultsFromMessages(messages: ReadonlyArray<unknown>): ExtractedToolResult[] {
  const out: ExtractedToolResult[] = []
  for (const raw of messages) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const msg = raw as {
      role?: unknown
      toolName?: unknown
      isError?: unknown
      content?: Array<{ type?: string; text?: string }>
    }
    if (msg.role !== 'toolResult' && msg.role !== 'tool') continue
    const text = Array.isArray(msg.content)
      ? msg.content
          .filter((b) => b?.type === 'text' && typeof b.text === 'string')
          .map((b) => b.text as string)
          .join('\n')
      : typeof msg.content === 'string'
        ? msg.content
        : ''
    out.push({
      toolName: typeof msg.toolName === 'string' ? msg.toolName : '',
      isError: msg.isError === true,
      text,
    })
  }
  return out
}

function capture(): FauxResponseStep {
  return (context) => {
    const sectionsById: Record<string, string | null> = {}
    for (const message of context.messages as unknown as Array<Record<string, unknown>>) {
      if (message['role'] !== 'system') continue
      const sections = message['sections'] as Record<string, string | null> | undefined
      if (sections === undefined) continue
      for (const [key, value] of Object.entries(sections)) sectionsById[key] = value
    }
    captured.push({
      sectionsById,
      toolResults: extractToolResultsFromMessages(context.messages as unknown as ReadonlyArray<unknown>),
    })
    return fauxAssistantMessage('captured turn')
  }
}

function toolCallStep(name: string, input: Record<string, unknown>): FauxResponseStep {
  return () => fauxAssistantMessage([fauxToolCall(name, input as Record<string, never>)], { stopReason: 'toolUse' })
}

async function submitAndWait(convId: number, text: string): Promise<void> {
  await env.kernel.conversations.submitInput(convId, text)
  await env.kernel.conversations.waitForIdle(convId)
}

interface ManagedSkillDocs {
  id: string
  owner: string
  skillMd: string
  refTexts: string[]
  refEntries: Array<{ path: string; text: string }>
}

async function loadManagedSkillDocs(): Promise<ManagedSkillDocs[]> {
  const skills = await env.kernel.skills.list()
  const managed: ManagedSkillDocs[] = []
  for (const skill of skills) {
    if (skill.managedByPlugin === undefined) continue
    const skillMd = await env.kernel.skills.readFile(skill.id, 'SKILL.md')
    const refEntries = await Promise.all(
      skill.references.map(async (refPath) => ({
        path: refPath,
        text: await env.kernel.skills.readFile(skill.id, refPath),
      })),
    )
    managed.push({
      id: skill.id,
      owner: skill.managedByPlugin,
      skillMd,
      refTexts: refEntries.map((entry) => entry.text),
      refEntries,
    })
  }
  return managed
}

test('contract gate: every reachable hidden action is documented in same-owner SKILL.md (or allowlist) without 403/cross-plugin phantoms', async () => {
  const allActions = env.kernel.plugins.listActions()
  const managedDocs = await loadManagedSkillDocs()
  const pluginDependencies = new Map<string, ReadonlySet<string>>(
    env.kernel.plugins.list().map((plugin) => [plugin.id, new Set(plugin.dependencies ?? [])]),
  )

  const skillsByOwner = new Map<string, ManagedSkillDocs[]>()
  for (const doc of managedDocs) {
    const list = skillsByOwner.get(doc.owner)
    if (list !== undefined) list.push(doc)
    else skillsByOwner.set(doc.owner, [doc])
  }

  const seenPublicReachable = new Set<string>()
  const forbiddenQualifiedIds: string[] = []

  for (const manifest of allActions) {
    const qualified = `${manifest.pluginId}.${manifest.id}`
    if (manifest.visibility === 'ui' || manifest.visibility === 'internal') {
      forbiddenQualifiedIds.push(qualified)
      continue
    }
    if (Array.isArray(manifest.scope?.conversationIds) && manifest.scope.conversationIds.length === 0) {
      continue
    }
    if (manifest.exposeToPrompt !== false) {
      continue
    }

    seenPublicReachable.add(qualified)

    if (Object.hasOwn(NON_AGENT_PUBLIC_ACTIONS, qualified)) {
      assert.ok(
        NON_AGENT_PUBLIC_ACTIONS[qualified]!.trim().length > 0,
        `NON_AGENT_PUBLIC_ACTIONS["${qualified}"] must include a non-empty rationale`,
      )
      continue
    }

    const expectedOwner = CORE_HOST_DELEGATED_DOMAINS.has(manifest.pluginId)
      ? 'core:host'
      : manifest.pluginId
    const ownerSkills = skillsByOwner.get(expectedOwner) ?? []
    assert.ok(
      ownerSkills.length > 0,
      `Action "${qualified}" has no managed skill registered for owner "${expectedOwner}"`,
    )

    const tokenToMatch = manifest.exposeAsTool === true ? manifest.toolName : qualified
    assert.ok(
      typeof tokenToMatch === 'string' && tokenToMatch.length > 0,
      `Action "${qualified}" missing resolvable token/toolName`,
    )
    assert.ok(
      ownerSkills.some((skill) => skill.skillMd.includes(tokenToMatch)),
      `Action "${qualified}" must be documented as "${tokenToMatch}" in Level-1 SKILL.md owned by "${expectedOwner}" (found skills: ${ownerSkills.map((s) => s.id).join(', ')})`,
    )
  }

  // No stale allowlist entries
  for (const allowlisted of Object.keys(NON_AGENT_PUBLIC_ACTIONS)) {
    assert.ok(
      seenPublicReachable.has(allowlisted),
      `Stale NON_AGENT_PUBLIC_ACTIONS entry: "${allowlisted}" is no longer a reachable exposeToPrompt:false public action`,
    )
  }

  // Reverse anti-403 lock: ui/internal qualified IDs must never appear in any managed SKILL.md
  for (const forbidden of forbiddenQualifiedIds) {
    for (const skill of managedDocs) {
      assert.equal(
        skill.skillMd.includes(forbidden),
        false,
        `Managed skill "${skill.id}" (${skill.owner}) must not reference non-callable action "${forbidden}"`,
      )
    }
  }

  // Reverse cross-plugin coupling lock: builtin:<owner> skills & references must not hardcode builtin:<other>.<action>
  const builtinActionPrefixRe = /\b(builtin:[a-z0-9-]+)\./g
  for (const skill of managedDocs) {
    if (!skill.owner.startsWith('builtin:')) continue
    const allowedDeps = pluginDependencies.get(skill.owner) ?? new Set<string>()
    for (const text of [skill.skillMd, ...skill.refTexts]) {
      for (const match of text.matchAll(builtinActionPrefixRe)) {
        const targetPlugin = match[1]!
        assert.ok(
          targetPlugin === skill.owner || allowedDeps.has(targetPlugin),
          `Plugin skill "${skill.id}" (${skill.owner}) hardcodes undeclared cross-plugin action prefix "${targetPlugin}."`,
        )
      }
    }
  }
})

test('parity anti-leak gate: freezes CORE_OPERATIONS action:false allowlist and builtin visibility:ui allowlist', () => {
  const liveActions = env.kernel.plugins.listActions()
  const liveActionByQualifiedId = new Map<string, (typeof liveActions)[number]>(
    liveActions.map((manifest) => [`${manifest.pluginId}.${manifest.id}`, manifest] as const),
  )

  // 1) Freeze CORE_OPERATIONS `action: false` allowlist & verify every non-excluded core op is registered live.
  const actualNonActionCoreOps: string[] = []
  for (const op of CORE_OPERATIONS as readonly CoreOperationSpec[]) {
    const qualified = `core:${op.domain}.${op.id}`
    if (op.action === false) {
      actualNonActionCoreOps.push(op.key)
      assert.equal(
        liveActionByQualifiedId.has(qualified),
        false,
        `CORE_OPERATIONS "${op.key}" declares action: false and must not be registered as ${qualified}`,
      )
    } else {
      assert.ok(
        liveActionByQualifiedId.has(qualified),
        `Actionable CORE_OPERATIONS "${op.key}" must be registered live as ${qualified}`,
      )
    }
  }

  for (const [key, rationale] of Object.entries(ALLOWED_NON_ACTION_CORE_OPERATIONS)) {
    assert.ok(
      rationale.trim().length > 0,
      `ALLOWED_NON_ACTION_CORE_OPERATIONS["${key}"] must provide a non-empty security/view rationale`,
    )
  }
  assert.equal(
    Object.hasOwn(ALLOWED_NON_ACTION_CORE_OPERATIONS, 'conversations.bulk_delete'),
    false,
    'conversations.bulk_delete must not be in the action: false allowlist',
  )
  assert.ok(
    liveActionByQualifiedId.has('core:conversations.bulk_delete'),
    'core:conversations.bulk_delete must be registered live',
  )
  assert.equal(
    Object.hasOwn(ALLOWED_NON_ACTION_CORE_OPERATIONS, 'nodes.dirs'),
    false,
    'nodes.dirs must not be in the action: false allowlist (Agent/Human cross-node directory browsing parity)',
  )
  const nodesDirsManifest = liveActionByQualifiedId.get('core:nodes.dirs')
  assert.ok(nodesDirsManifest !== undefined, 'core:nodes.dirs must be registered live')
  assert.equal(nodesDirsManifest.visibility ?? 'public', 'public', 'core:nodes.dirs must be public')
  assert.equal(nodesDirsManifest.exposeToPrompt, false, 'core:nodes.dirs must keep exposeToPrompt: false')
  assert.equal(nodesDirsManifest.idempotent, true, 'core:nodes.dirs must be idempotent')
  assert.deepEqual(
    actualNonActionCoreOps.sort(),
    Object.keys(ALLOWED_NON_ACTION_CORE_OPERATIONS).sort(),
    'CORE_OPERATIONS action: false set drifted from the frozen parity allowlist',
  )

  // 2) Freeze all built-in plugins `visibility: 'ui'` allowlist (builtin:notes/* must all be public with CLI metadata).
  const actualBuiltinUiActions = liveActions
    .filter((manifest) => manifest.pluginId.startsWith('builtin:') && manifest.visibility === 'ui')
    .map((manifest) => `${manifest.pluginId}.${manifest.id}`)
    .sort()

  for (const [qualified, rationale] of Object.entries(ALLOWED_BUILTIN_UI_ONLY_ACTIONS)) {
    assert.ok(
      rationale.trim().length > 0,
      `ALLOWED_BUILTIN_UI_ONLY_ACTIONS["${qualified}"] must provide a non-empty UI-only rationale`,
    )
    const manifest = liveActionByQualifiedId.get(qualified)
    assert.ok(manifest !== undefined, `Stale ALLOWED_BUILTIN_UI_ONLY_ACTIONS entry: "${qualified}" is not registered`)
    assert.equal(
      manifest.visibility,
      'ui',
      `Stale ALLOWED_BUILTIN_UI_ONLY_ACTIONS entry: "${qualified}" has visibility "${manifest.visibility ?? 'public'}"`,
    )
  }
  assert.deepEqual(
    actualBuiltinUiActions,
    Object.keys(ALLOWED_BUILTIN_UI_ONLY_ACTIONS).sort(),
    'Built-in plugin visibility:"ui" actions drifted from the frozen parity allowlist',
  )

  const expectedNotesCliCommands: ReadonlyArray<readonly [string, readonly string[]]> = [
    ['vaults', ['notes', 'vaults']],
    ['add_vault', ['notes', 'add-vault']],
    ['update_vault', ['notes', 'update-vault']],
    ['remove_vault', ['notes', 'remove-vault']],
    ['index', ['notes', 'index']],
    ['search', ['notes', 'search']],
    ['read', ['notes', 'read']],
    ['create', ['notes', 'create']],
    ['import', ['notes', 'import']],
    ['save', ['notes', 'save']],
    ['delete', ['notes', 'delete']],
    ['capture_conversation', ['notes', 'capture']],
    ['history', ['notes', 'history']],
    ['revision', ['notes', 'revision']],
    ['init_git', ['notes', 'init-git']],
    ['rewrite_selection', ['notes', 'rewrite']],
    ['list_assets', ['notes', 'assets']],
    ['import_asset', ['notes', 'import-asset']],
    ['delete_asset', ['notes', 'delete-asset']],
    ['complete_notes', ['notes', 'complete_notes']],
  ]
  for (const [actionId, expectedCli] of expectedNotesCliCommands) {
    const manifest = liveActionByQualifiedId.get(`builtin:notes.${actionId}`)
    assert.ok(manifest !== undefined, `builtin:notes.${actionId} must be registered live`)
    assert.equal(manifest.visibility ?? 'public', 'public', `builtin:notes.${actionId} must be public`)
    assert.equal(manifest.exposeToPrompt, false, `builtin:notes.${actionId} must keep exposeToPrompt: false`)
    assert.deepEqual(manifest.cli?.command, expectedCli, `builtin:notes.${actionId} must expose CLI path`)
  }
  const addVaultProps = (liveActionByQualifiedId.get('builtin:notes.add_vault')?.inputSchema?.properties ?? {}) as Record<string, unknown>
  assert.ok('nodeId' in addVaultProps, 'builtin:notes.add_vault inputSchema must expose nodeId for remote node vaults')
  assert.ok('autoCommit' in addVaultProps, 'builtin:notes.add_vault inputSchema must expose autoCommit')
  const updateVaultSchema = liveActionByQualifiedId.get('builtin:notes.update_vault')?.inputSchema as
    | { required?: string[]; properties?: Record<string, unknown> }
    | undefined
  assert.deepEqual(updateVaultSchema?.required, ['id'])
  assert.ok('label' in (updateVaultSchema?.properties ?? {}), 'builtin:notes.update_vault inputSchema must expose label')
  assert.ok('autoCommit' in (updateVaultSchema?.properties ?? {}), 'builtin:notes.update_vault inputSchema must expose autoCommit')
  const captureProps = (liveActionByQualifiedId.get('builtin:notes.capture_conversation')?.inputSchema?.properties ?? {}) as Record<string, unknown>
  assert.ok('model' in captureProps, 'builtin:notes.capture_conversation inputSchema must expose model')
})

test('byte budgets & zero-spill runtime: managed skills and individual references stay bounded; unfiltered run_action discover & oversized references never spill', async () => {
  const managedDocs = await loadManagedSkillDocs()
  const maxRefBytes = 32 * 1024
  for (const skill of managedDocs) {
    if (!skill.owner.startsWith('core:') && !skill.owner.startsWith('builtin:')) continue
    const budget = skill.id === 'helmx-cli' ? 24 * 1024 : 16 * 1024
    const bytes = Buffer.byteLength(skill.skillMd, 'utf8')
    assert.ok(
      bytes < budget,
      `Managed skill "${skill.id}" (${skill.owner}) SKILL.md is ${bytes} bytes, exceeding < ${budget} byte budget`,
    )
    for (const ref of skill.refEntries) {
      const refBytes = Buffer.byteLength(ref.text, 'utf8')
      assert.ok(
        refBytes < maxRefBytes,
        `Managed skill "${skill.id}" (${skill.owner}) reference "${ref.path}" is ${refBytes} bytes, exceeding < ${maxRefBytes} byte budget`,
      )
    }
  }

  const fixtureSkillId = 'oversized-zero-spill-fixture'
  const expectedLargeRef = `# Oversized Zero-Spill Reference Fixture\n\n${'Line of detailed documentation exceeding 32 KiB threshold.\n'.repeat(700)}`
  assert.ok(Buffer.byteLength(expectedLargeRef, 'utf8') > 32 * 1024, 'precondition: fixture large.md exceeds 32 KiB spill threshold')

  await env.kernel.skills.saveCustomSkill(fixtureSkillId, {
    skillMd:
      '---\nname: oversized-zero-spill-fixture\ndescription: Temporary oversized reference fixture for zero-spill load_skill verification.\n---\n\nSee references/large.md.\n',
    references: { 'references/large.md': expectedLargeRef },
  })

  try {
    const conv = await env.kernel.conversations.createConversation({ title: 'zero-spill-discovery' })
    captured.length = 0
    env.faux.setResponses([
      toolCallStep('run_action', { discover: true }),
      toolCallStep('run_action', { discover: true, query: 'port-forward' }),
      toolCallStep('load_skill', { skillId: fixtureSkillId, path: 'references/large.md' }),
      capture(),
    ])
    await submitAndWait(conv.id, 'discover actions and load oversized fixture reference')

    const results = captured[0]!.toolResults
    assert.equal(results.length, 3, 'expected 3 tool results in model context (discover all, discover query, load_skill)')

    const [listAllRes, listFilteredRes, loadSkillRes] = results as [
      ExtractedToolResult,
      ExtractedToolResult,
      ExtractedToolResult,
    ]

    // 1) Unfiltered run_action({ discover: true }) stays under 32 KiB spill threshold with compact single-shape items
    assert.equal(listAllRes.toolName, 'run_action')
    assert.equal(listAllRes.isError, false)
    assert.equal(listAllRes.text.includes('[Artifact]'), false, 'unfiltered run_action discover must not spill to artifact')
    const listAllBytes = Buffer.byteLength(listAllRes.text, 'utf8')
    assert.ok(listAllBytes < 31 * 1024, `unfiltered run_action discover is ${listAllBytes} bytes, expected < 31 KiB`)
    const listAllItems = JSON.parse(listAllRes.text) as Array<Record<string, unknown>>
    assert.ok(Array.isArray(listAllItems))
    assert.ok(listAllItems.some((item) => item['actionId'] === 'builtin:port-forward.create'))
    assert.ok(listAllItems.some((item) => item['actionId'] === 'builtin:terminal.create'))
    assert.ok(listAllItems.some((item) => item['actionId'] === 'core:nodes.list'))
    assert.ok(listAllItems.some((item) => item['actionId'] === 'core:nodes.dirs'))
    const cleanupEntry = listAllItems.find((item) => item['actionId'] === 'builtin:worktree.cleanup_worktree')
    assert.ok(cleanupEntry !== undefined, 'cleanup_worktree must appear in discover: true')
    assert.equal(cleanupEntry['toolName'], 'cleanup_worktree')
    for (const item of listAllItems) {
      assert.equal(Object.hasOwn(item, 'pluginId'), false, 'compact list item must omit redundant pluginId')
      assert.equal(Object.hasOwn(item, 'id'), false, 'compact list item must omit redundant id')
      assert.equal(Object.hasOwn(item, 'cli'), false, 'compact list item must omit cli')
      assert.equal(Object.hasOwn(item, 'exposeAsTool'), false, 'compact list item must omit boolean exposeAsTool')
    }

    // 2) Filtered query: 'port-forward' matches all 8 builtin:port-forward.* actions plus core:nodes.forward* sessions
    assert.equal(listFilteredRes.toolName, 'run_action')
    assert.equal(listFilteredRes.isError, false)
    const filteredItems = JSON.parse(listFilteredRes.text) as Array<{ actionId: string }>
    assert.deepEqual(
      filteredItems.map((i) => i.actionId),
      [
        'builtin:port-forward.create',
        'builtin:port-forward.delete',
        'builtin:port-forward.list',
        'builtin:port-forward.pause_runtime',
        'builtin:port-forward.start',
        'builtin:port-forward.stop',
        'builtin:port-forward.stop_all',
        'builtin:port-forward.update',
        'core:nodes.forward_inspect',
        'core:nodes.forward_stop',
        'core:nodes.forwards',
      ],
    )

    // 3) Oversized reference via load_skill (> 32 KiB) returns verbatim to model context without spill truncation
    assert.equal(loadSkillRes.toolName, 'load_skill')
    assert.equal(loadSkillRes.isError, false)
    assert.ok(Buffer.byteLength(loadSkillRes.text, 'utf8') > 32 * 1024)
    assert.equal(loadSkillRes.text.includes('[Artifact]'), false, 'load_skill must not spill oversized references')
    assert.equal(loadSkillRes.text.includes('output too long, truncated'), false)
    assert.equal(loadSkillRes.text, expectedLargeRef)
  } finally {
    rmSync(join(env.dataDir, 'skills', fixtureSkillId), { recursive: true, force: true })
  }
})

test('lifecycle: builtin:port-forward skill appears in <available_skills> and disappears cleanly on disable', async () => {
  const conv = await env.kernel.conversations.createConversation({ title: 'port-forward-skill-lifecycle' })
  try {
    captured.length = 0
    env.faux.setResponses([
      toolCallStep('load_skill', { skillId: 'port-forward' }),
      capture(),
    ])
    await submitAndWait(conv.id, 'load port-forward skill')

    const enabledCatalog = captured[0]!.sectionsById['profile.skills'] ?? ''
    assert.ok(enabledCatalog.includes('- port-forward:'), '<available_skills> must list port-forward when enabled')
    assert.ok(enabledCatalog.includes('- nodes:'), '<available_skills> must list core nodes skill')

    const [loadedRes] = captured[0]!.toolResults
    assert.ok(loadedRes !== undefined && loadedRes.isError === false)
    for (const actionId of ['list', 'create', 'update', 'delete', 'start', 'stop', 'stop_all', 'pause_runtime']) {
      assert.ok(
        loadedRes.text.includes(`builtin:port-forward.${actionId}`),
        `loaded port-forward skill must include builtin:port-forward.${actionId}`,
      )
    }

    await env.kernel.plugins.disable('builtin:port-forward')
    captured.length = 0
    env.faux.setResponses([
      toolCallStep('load_skill', { skillId: 'port-forward' }),
      capture(),
    ])
    await submitAndWait(conv.id, 'try loading disabled port-forward skill')

    const disabledCatalog = captured[0]!.sectionsById['profile.skills'] ?? ''
    assert.equal(
      disabledCatalog.includes('- port-forward'),
      false,
      '<available_skills> must remove port-forward immediately on disable',
    )

    const lastLoad = captured[0]!.toolResults.at(-1)!
    assert.equal(lastLoad.isError, true)
    assert.ok(lastLoad.text.includes('skill_not_available'))
  } finally {
    await env.kernel.plugins.enable('builtin:port-forward').catch(() => {})
  }
})
