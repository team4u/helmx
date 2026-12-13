/**
 * Omnibox metadata & dynamic `helmx.search` capability tests across built-in plugins:
 * - Pure unit tests for `search-utils.ts` (scoring hierarchy, multi-token AND matching,
 *   limit bounds, deterministic sorting, AbortSignal cancellation, one-line compaction);
 * - Real `createHelmx` / `PluginHost` registration validation for enriched `ScreenSpec`,
 *   `SettingsPanelSpec`, and declarative navigation `CommandSpec` (`target`) across
 *   `builtin:triggers`, `builtin:tiers`, `builtin:port-forward`, `builtin:changes`,
 *   `builtin:magpie`, and `builtin:workflow` (bilingual `en` + `zh-CN`, zero Emoji);
 * - Dynamic `helmx.search` provider verification for `builtin:workflow`, `builtin:triggers`,
 *   `builtin:tiers`, and `builtin:port-forward`: accurate deep-link targets matching real
 *   client screen/drawer params, `limit` enforcement, `AbortSignal` honoring, zero secret
 *   leakage (especially webhook secrets), clean release on plugin disable, and end-to-end
 *   `GET /api/omnibox/search` aggregation.
 */
import assert from 'node:assert/strict'
import { mkdir, symlink, utimes, writeFile } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { test } from 'vitest'
import {
  HELMX_SEARCH_CAPABILITY_ID,
  parseNonEmptyLocalizedText,
  type LocalizedText,
  type OmniboxSearchResponse,
  type OmniboxSuggestResponse,
  type PluginSearchItem,
  type PluginSearchProvider,
} from '@helmx/protocol'
import { createHubHandler } from '@helmx/hub-http'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { createHelmx } from '../../hub/src/app.js'
import { CHANGES_PLUGIN_ID, CHANGES_SCREEN_ID } from '../src/changes.js'
import { MAGPIE_PLUGIN_ID } from '../src/magpie.js'
import { NOTES_PLUGIN_ID, NOTES_PROFILE_ID, NOTES_SCREEN_ID } from '../src/notes/contracts.js'
import { PORT_FORWARD_PLUGIN_ID, PORT_FORWARD_SCREEN_ID } from '../src/port-forward.js'
import {
  compactOneLine,
  descendingSuggestScore,
  rankSearchCandidates,
  scoreSearchFields,
} from '../src/search-utils.js'
import { TIERS_PLUGIN_ID, TIERS_SCREEN_ID } from '../src/tiers.js'
import { TRIGGERS_PLUGIN_ID, createTriggersPlugin } from '../src/triggers.js'
import { WORKFLOW_PLUGIN_ID } from '../src/workflow.js'
import {
  cleanupDir,
  makeFauxProvider,
  makeTempDir,
  openMinimalRuntime,
} from './helpers/plugin-test-env.js'

/** Emoji detector for UI metadata hygiene checks (pictographs, symbols, variation selectors). */
const EMOJI_RE = /\p{Extended_Pictographic}/u

function assertNoEmoji(where: string, value: unknown): void {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value)
  assert.equal(EMOJI_RE.test(serialized), false, `${where} must not contain Emoji: ${serialized}`)
}

function assertBilingualMetadata(where: string, value: unknown): void {
  assert.ok(value !== undefined && typeof value === 'object' && value !== null, `${where} must be a bilingual LocalizedText object`)
  assert.notEqual(parseNonEmptyLocalizedText(value as LocalizedText), undefined, `${where} must pass parseNonEmptyLocalizedText`)
  const rec = value as Record<string, unknown>
  assert.ok(typeof rec['en'] === 'string' && rec['en'].trim().length > 0, `${where}.en must be non-empty`)
  assert.ok(typeof rec['zh-CN'] === 'string' && rec['zh-CN'].trim().length > 0, `${where}['zh-CN'] must be non-empty`)
  assertNoEmoji(where, value)
}

function parseTargetQuery(target: string, expectedPrefix: string): URLSearchParams {
  assert.ok(target.startsWith(`${expectedPrefix}?`), `expected target "${target}" to start with "${expectedPrefix}?"`)
  return new URLSearchParams(target.slice(expectedPrefix.length + 1))
}

async function openTestApp() {
  const dataDir = await makeTempDir('helmx-omnibox-plugins-')
  const faux = makeFauxProvider({
    models: [
      { id: 'fast', name: 'Fast', reasoning: true },
      { id: 'flagship', name: 'Flagship', reasoning: true },
    ],
  })
  const app = await createHelmx({
    buildProvider: createPluginBuildProvider(),
    dataDir,
    cwd: dataDir,
    model: 'faux/fast',
    providers: [faux.provider],
  })
  const handler = createHubHandler(app.kernel)
  const credential = app.kernel.processTokens.createProcessToken()
  return {
    dataDir,
    app,
    handler,
    token: credential.token,
    async close() {
      credential.dispose()
      try {
        await app.close()
      } finally {
        await cleanupDir(dataDir)
      }
    },
  }
}

function findProvider(
  app: Awaited<ReturnType<typeof createHelmx>>,
  pluginId: string,
): PluginSearchProvider | undefined {
  return app.kernel.plugins
    .consumeCapability<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID)
    .find((entry) => entry.pluginId === pluginId)?.impl
}

async function queryOmniboxHttp(
  env: { handler: (req: Request) => Promise<Response>; token: string },
  query: string,
  limit = 10,
  extraParams: Record<string, string> = {},
): Promise<OmniboxSearchResponse> {
  const qs = new URLSearchParams({ q: query, limit: String(limit), ...extraParams })
  const url = `http://127.0.0.1:3202/api/omnibox/search?${qs.toString()}`
  const res = await env.handler(
    new Request(url, {
      headers: { authorization: `Bearer ${env.token}` },
    }),
  )
  assert.equal(res.status, 200, `GET ${url} should succeed`)
  return (await res.json()) as OmniboxSearchResponse
}

async function suggestOmniboxHttp(
  env: { handler: (req: Request) => Promise<Response>; token: string },
  params: Record<string, string>,
): Promise<OmniboxSuggestResponse> {
  const qs = new URLSearchParams(params)
  const url = `http://127.0.0.1:3202/api/omnibox/suggest?${qs.toString()}`
  const res = await env.handler(
    new Request(url, {
      headers: { authorization: `Bearer ${env.token}` },
    }),
  )
  assert.equal(res.status, 200, `GET ${url} should succeed`)
  return (await res.json()) as OmniboxSuggestResponse
}

function assertStrictlyDescendingScores(where: string, items: readonly Pick<PluginSearchItem, 'score'>[]): void {
  for (let i = 0; i < items.length; i += 1) {
    const score = items[i]!.score
    assert.ok(typeof score === 'number' && score >= 1 && score <= 100, `${where}[${i}].score must be in 1..100`)
    if (i > 0) {
      assert.ok(items[i - 1]!.score! > score, `${where} scores must strictly descend (${items[i - 1]!.score} > ${score})`)
    }
  }
}

async function bindEphemeralServer(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = net.createServer()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve()
    })
  })
  const address = server.address()
  assert.ok(address !== null && typeof address === 'object')
  return {
    port: address.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve())
      }),
  }
}

async function findFreeLoopbackPort(): Promise<number> {
  const bound = await bindEphemeralServer()
  const { port } = bound
  await bound.close()
  return port
}

test('search-utils: scoring hierarchy, multi-token matching, limit, abort, and one-line compaction', () => {
  assert.equal(scoreSearchFields('', { primary: ['alpha'] }), undefined)
  assert.equal(scoreSearchFields('   ', { primary: ['alpha'] }), undefined)

  const exact = scoreSearchFields('release', { primary: ['release'] })
  const prefix = scoreSearchFields('rel', { primary: ['release'] })
  const sub = scoreSearchFields('eas', { primary: ['release'] })
  const secPrefix = scoreSearchFields('deploy', { primary: ['job-1'], secondary: ['deploy production'] })
  const secSub = scoreSearchFields('prod', { primary: ['job-1'], secondary: ['deploy production'] })
  const kwExact = scoreSearchFields('cron', { primary: ['job-1'], keywords: ['cron', 'schedule'] })

  assert.ok(exact !== undefined && prefix !== undefined && sub !== undefined)
  assert.ok(secPrefix !== undefined && secSub !== undefined && kwExact !== undefined)
  assert.ok(exact > prefix && prefix > sub && sub > secPrefix && secPrefix > secSub && secSub > kwExact)

  // Word-initial acronym (kebab-case & camelCase), compact subsequence, and quoted phrase matching
  const acronymExact = scoreSearchFields('pf', { primary: ['port-forward'] })
  const acronymCamel = scoreSearchFields('cd', { primary: ['CanaryDeploy'] })
  const acronymPrefix = scoreSearchFields('cd', { primary: ['CanaryDeployProd'] })
  const fuzzyCompact = scoreSearchFields('rls', { primary: ['release'] })
  const fuzzyScattered = scoreSearchFields('xzq', { primary: ['alpha_x_middle_padding_z_trailing_padding_q'] })
  assert.ok(acronymExact !== undefined && acronymCamel !== undefined && acronymPrefix !== undefined)
  assert.ok(acronymExact > acronymPrefix && acronymPrefix > secPrefix)
  assert.ok(sub > acronymExact)
  assert.ok(fuzzyCompact !== undefined && fuzzyCompact < secSub && fuzzyCompact > kwExact)
  assert.equal(fuzzyScattered, undefined, 'scattered non-compact chars must not match')
  // Pure numeric queries (e.g. ports) must not fuzzy/acronym-match unrelated UUIDs, while contiguous substring still hits.
  assert.equal(scoreSearchFields('41174', { primary: ['4fa031a1-9427-4af0-9a1a-51fb0e766306'] }), undefined)
  assert.equal(scoreSearchFields('49', { primary: ['4fa031a1-9427-4af0-9a1a-51fb0e766306'] }), undefined)
  assert.ok(scoreSearchFields('41174', { primary: ['Redis West'], secondary: ['41174'] }) !== undefined)

  // Paired double quotes match exact contiguous phrases while rejecting split words
  assert.ok(scoreSearchFields('"canary deploy"', { primary: ['Canary Deploy Pipeline'] }) !== undefined)
  assert.equal(scoreSearchFields('"canary deploy"', { primary: ['Canary Release Deploy'] }), undefined)

  // Multi-token AND match across keyword + primary acronym + secondary
  const multiAcronym = scoreSearchFields('pf staging', {
    primary: ['port-forward'],
    secondary: ['Forward staging postgres'],
  })
  assert.ok(multiAcronym !== undefined && multiAcronym > 50)

  // Multi-token AND match across keyword + primary + secondary
  const multi = scoreSearchFields('cron nightly prod', {
    primary: ['nightly-backup'],
    secondary: ['Run prod database check'],
    keywords: ['cron', 'schedule'],
  })
  assert.ok(multi !== undefined && multi > 0 && multi <= 100)
  assert.equal(
    scoreSearchFields('cron nightly nonexistent', {
      primary: ['nightly-backup'],
      secondary: ['Run prod database check'],
      keywords: ['cron'],
    }),
    undefined,
  )

  // Limit and deterministic sorting
  const items = [
    { id: 'b-deploy', desc: 'secondary deploy' },
    { id: 'deploy', desc: 'exact match' },
    { id: 'deploy-canary', desc: 'prefix match' },
  ]
  const ranked = rankSearchCandidates({
    query: 'deploy',
    limit: 2,
    items,
    fields: (i) => ({ primary: [i.id], secondary: [i.desc] }),
    tieBreaker: (i) => i.id,
    toResult: (i, score) => ({ id: i.id, score }),
  })
  assert.deepEqual(
    ranked.map((r) => r.id),
    ['deploy', 'deploy-canary'],
  )

  // Aborted signal short-circuits cleanly
  const aborted = AbortSignal.abort()
  assert.deepEqual(
    rankSearchCandidates({
      query: 'deploy',
      limit: 5,
      signal: aborted,
      items,
      fields: (i) => ({ primary: [i.id] }),
      tieBreaker: (i) => i.id,
      toResult: (i) => i.id,
    }),
    [],
  )

  // Abort mid-iteration stops cleanly
  const controller = new AbortController()
  const iterable = {
    *[Symbol.iterator]() {
      yield { id: 'deploy-1' }
      controller.abort()
      yield { id: 'deploy-2' }
    },
  }
  assert.deepEqual(
    rankSearchCandidates({
      query: 'deploy',
      limit: 5,
      signal: controller.signal,
      items: iterable,
      fields: (i) => ({ primary: [i.id] }),
      tieBreaker: (i) => i.id,
      toResult: (i) => i.id,
    }),
    [],
  )

  // Limit edge cases
  assert.deepEqual(
    rankSearchCandidates({
      query: 'deploy',
      limit: 0,
      items,
      fields: (i) => ({ primary: [i.id] }),
      tieBreaker: (i) => i.id,
      toResult: (i) => i.id,
    }),
    [],
  )

  // scoreBoost reorders matched items before slicing, clamps to 100, and never fabricates matches
  const boosted = rankSearchCandidates({
    query: 'deploy',
    limit: 2,
    items: [
      { id: 'alpha-deploy', boost: 0 },
      { id: 'beta-deploy', boost: 6 },
      { id: 'unrelated', boost: 50 },
    ],
    fields: (i) => ({ primary: [i.id] }),
    tieBreaker: (i) => i.id,
    scoreBoost: (i) => i.boost,
    toResult: (i, score) => ({ id: i.id, score }),
  })
  assert.deepEqual(
    boosted.map((r) => r.id),
    ['beta-deploy', 'alpha-deploy'],
  )
  assert.equal(boosted[0]!.score, 84)
  assert.equal(boosted[1]!.score, 78)

  const capped = rankSearchCandidates({
    query: 'deploy',
    limit: 2,
    items: [{ id: 'deploy' }],
    fields: (i) => ({ primary: [i.id] }),
    tieBreaker: (i) => i.id,
    scoreBoost: () => 20,
    toResult: (i, score) => ({ id: i.id, score }),
  })
  assert.equal(capped[0]!.score, 100)

  // descendingSuggestScore
  assert.equal(descendingSuggestScore(0), 100)
  assert.equal(descendingSuggestScore(1), 99)
  assert.equal(descendingSuggestScore(150), 1)

  // compactOneLine
  assert.equal(compactOneLine('  hello \n\t  world  '), 'hello world')
  assert.equal(compactOneLine('   '), undefined)
  assert.equal(compactOneLine('abcdefghij', 6), 'abcde…')
})

test('enriched UI specs: screens, settingsPanels, and navigation commands pass PluginHost validation with bilingual copy and zero Emoji', async () => {
  const env = await openTestApp()
  try {
    const contributions = env.app.kernel.plugins.listUi()

    const findUi = (pluginId: string, surface: string, id: string): Record<string, unknown> | undefined => {
      const match = contributions.find(
        (c) =>
          c.pluginId === pluginId &&
          c.surface === surface &&
          typeof c.spec === 'object' &&
          c.spec !== null &&
          (c.spec as Record<string, unknown>)['id'] === id,
      )
      return match === undefined ? undefined : (match.spec as Record<string, unknown>)
    }

    // 1) builtin:triggers
    const triggersScreen = findUi(TRIGGERS_PLUGIN_ID, 'screen', 'manager')
    assert.ok(triggersScreen, 'builtin:triggers screen should register')
    assertBilingualMetadata('triggers screen.description', triggersScreen['description'])
    assert.ok(Array.isArray(triggersScreen['keywords']) && (triggersScreen['keywords'] as string[]).includes('cron'))
    assertNoEmoji('triggers screen.keywords', triggersScreen['keywords'])

    const triggersSettings = findUi(TRIGGERS_PLUGIN_ID, 'settings.panel', 'triggers-settings')
    assert.ok(triggersSettings, 'builtin:triggers settingsPanel should register')
    assertBilingualMetadata('triggers settingsPanel.description', triggersSettings['description'])
    assert.ok(Array.isArray(triggersSettings['keywords']) && (triggersSettings['keywords'] as string[]).includes('webhook'))
    assertNoEmoji('triggers settingsPanel.keywords', triggersSettings['keywords'])

    const triggersWebhookCmd = findUi(TRIGGERS_PLUGIN_ID, 'commandPalette', 'triggers-open-webhooks')
    assert.ok(triggersWebhookCmd, 'builtin:triggers webhook command should register')
    assertBilingualMetadata('triggers command.title', triggersWebhookCmd['title'])
    assertBilingualMetadata('triggers command.description', triggersWebhookCmd['description'])
    assert.equal(triggersWebhookCmd['target'], `screen:${TRIGGERS_PLUGIN_ID}/manager?tab=webhook`)
    assertNoEmoji('triggers command.keywords', triggersWebhookCmd['keywords'])

    // 2) builtin:tiers (screen ID is 'main', createParam is 'create')
    const tiersScreen = findUi(TIERS_PLUGIN_ID, 'screen', TIERS_SCREEN_ID)
    assert.ok(tiersScreen, 'builtin:tiers screen should register')
    assertBilingualMetadata('tiers screen.description', tiersScreen['description'])
    assert.ok(Array.isArray(tiersScreen['keywords']) && (tiersScreen['keywords'] as string[]).includes('tier'))
    assertNoEmoji('tiers screen.keywords', tiersScreen['keywords'])

    const tiersSettings = findUi(TIERS_PLUGIN_ID, 'settings.panel', 'tiers-settings')
    assert.ok(tiersSettings, 'builtin:tiers settingsPanel should register')
    assertBilingualMetadata('tiers settingsPanel.description', tiersSettings['description'])
    assert.ok(Array.isArray(tiersSettings['keywords']) && (tiersSettings['keywords'] as string[]).includes('routing'))
    assertNoEmoji('tiers settingsPanel.keywords', tiersSettings['keywords'])

    const tiersCreateCmd = findUi(TIERS_PLUGIN_ID, 'commandPalette', 'tiers-create')
    assert.ok(tiersCreateCmd, 'builtin:tiers create command should register')
    assertBilingualMetadata('tiers command.title', tiersCreateCmd['title'])
    assertBilingualMetadata('tiers command.description', tiersCreateCmd['description'])
    assert.equal(tiersCreateCmd['target'], `screen:${TIERS_PLUGIN_ID}/${TIERS_SCREEN_ID}?create=1`)
    assertNoEmoji('tiers command.keywords', tiersCreateCmd['keywords'])

    // 3) builtin:port-forward (screen ID is 'main', createParam is 'create')
    const pfScreen = findUi(PORT_FORWARD_PLUGIN_ID, 'screen', PORT_FORWARD_SCREEN_ID)
    assert.ok(pfScreen, 'builtin:port-forward screen should register')
    assertBilingualMetadata('port-forward screen.description', pfScreen['description'])
    assert.ok(Array.isArray(pfScreen['keywords']) && (pfScreen['keywords'] as string[]).includes('tunnel'))
    assertNoEmoji('port-forward screen.keywords', pfScreen['keywords'])

    const pfSettings = findUi(PORT_FORWARD_PLUGIN_ID, 'settings.panel', 'port-forward-settings')
    assert.ok(pfSettings, 'builtin:port-forward settingsPanel should register')
    assertBilingualMetadata('port-forward settingsPanel.description', pfSettings['description'])
    assert.ok(Array.isArray(pfSettings['keywords']) && (pfSettings['keywords'] as string[]).includes('tcp'))
    assertNoEmoji('port-forward settingsPanel.keywords', pfSettings['keywords'])

    const pfCreateCmd = findUi(PORT_FORWARD_PLUGIN_ID, 'commandPalette', 'port-forward-create')
    assert.ok(pfCreateCmd, 'builtin:port-forward create command should register')
    assertBilingualMetadata('port-forward command.title', pfCreateCmd['title'])
    assertBilingualMetadata('port-forward command.description', pfCreateCmd['description'])
    assert.equal(pfCreateCmd['target'], `screen:${PORT_FORWARD_PLUGIN_ID}/${PORT_FORWARD_SCREEN_ID}?create=1`)
    assertNoEmoji('port-forward command.keywords', pfCreateCmd['keywords'])

    // 4) builtin:changes
    const changesScreen = findUi(CHANGES_PLUGIN_ID, 'screen', CHANGES_SCREEN_ID)
    assert.ok(changesScreen, 'builtin:changes screen should register')
    assertBilingualMetadata('changes screen.description', changesScreen['description'])
    assert.ok(Array.isArray(changesScreen['keywords']) && (changesScreen['keywords'] as string[]).includes('diff'))
    assertNoEmoji('changes screen.keywords', changesScreen['keywords'])

    // 5) builtin:magpie
    const magpieSettings = findUi(MAGPIE_PLUGIN_ID, 'settings.panel', 'magpie-panel')
    assert.ok(magpieSettings, 'builtin:magpie settingsPanel should register')
    assertBilingualMetadata('magpie settingsPanel.description', magpieSettings['description'])
    assert.ok(Array.isArray(magpieSettings['keywords']) && (magpieSettings['keywords'] as string[]).includes('quota'))
    assertNoEmoji('magpie settingsPanel.keywords', magpieSettings['keywords'])

    // 6) builtin:workflow (screen + screen-scoped tab commands)
    const wfScreen = findUi(WORKFLOW_PLUGIN_ID, 'screen', 'library')
    assert.ok(wfScreen, 'builtin:workflow screen should register')
    assertBilingualMetadata('workflow screen.description', wfScreen['description'])
    assert.ok(Array.isArray(wfScreen['keywords']) && (wfScreen['keywords'] as string[]).includes('workflow'))
    assertNoEmoji('workflow screen.keywords', wfScreen['keywords'])

    const wfDefsCmd = findUi(WORKFLOW_PLUGIN_ID, 'commandPalette', 'view-definitions')
    assert.ok(wfDefsCmd, 'builtin:workflow view-definitions command should register')
    assertBilingualMetadata('workflow view-definitions.title', wfDefsCmd['title'])
    assertBilingualMetadata('workflow view-definitions.description', wfDefsCmd['description'])
    assert.equal(wfDefsCmd['target'], `screen:${WORKFLOW_PLUGIN_ID}/library`)
    assert.deepEqual(wfDefsCmd['screenIds'], ['library'])
    assertNoEmoji('workflow view-definitions.keywords', wfDefsCmd['keywords'])

    const wfRunsCmd = findUi(WORKFLOW_PLUGIN_ID, 'commandPalette', 'view-runs')
    assert.ok(wfRunsCmd, 'builtin:workflow view-runs command should register')
    assertBilingualMetadata('workflow view-runs.title', wfRunsCmd['title'])
    assertBilingualMetadata('workflow view-runs.description', wfRunsCmd['description'])
    assert.equal(wfRunsCmd['target'], `screen:${WORKFLOW_PLUGIN_ID}/library?tab=runs`)
    assert.deepEqual(wfRunsCmd['screenIds'], ['library'])
    assertNoEmoji('workflow view-runs.keywords', wfRunsCmd['keywords'])

    // 7) builtin:notes (screen + global command + screen-scoped commands)
    const notesScreen = findUi(NOTES_PLUGIN_ID, 'screen', NOTES_SCREEN_ID)
    assert.ok(notesScreen, 'builtin:notes screen should register')
    assertBilingualMetadata('notes screen.description', notesScreen['description'])
    assert.ok(Array.isArray(notesScreen['keywords']) && (notesScreen['keywords'] as string[]).includes('vault'))
    assertNoEmoji('notes screen.keywords', notesScreen['keywords'])

    const notesCmd = findUi(NOTES_PLUGIN_ID, 'commandPalette', 'open-library')
    assert.ok(notesCmd, 'builtin:notes open-library command should register')
    assertBilingualMetadata('notes command.title', notesCmd['title'])
    assertBilingualMetadata('notes command.description', notesCmd['description'])
    assert.equal(notesCmd['target'], `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}`)
    assert.equal(notesCmd['screenIds'], undefined, 'open-library stays globally discoverable')
    assertNoEmoji('notes command.keywords', notesCmd['keywords'])

    const notesCreateCmd = findUi(NOTES_PLUGIN_ID, 'commandPalette', 'create-note')
    assert.ok(notesCreateCmd, 'builtin:notes create-note command should register')
    assertBilingualMetadata('notes create-note.title', notesCreateCmd['title'])
    assertBilingualMetadata('notes create-note.description', notesCreateCmd['description'])
    assert.equal(notesCreateCmd['target'], `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}?create=1`)
    assert.equal(notesCreateCmd['screenIds'], undefined, 'create-note stays globally discoverable')
    assertNoEmoji('notes create-note.keywords', notesCreateCmd['keywords'])

    const notesAllCmd = findUi(NOTES_PLUGIN_ID, 'commandPalette', 'view-all-notes')
    assert.ok(notesAllCmd, 'builtin:notes view-all-notes command should register')
    assertBilingualMetadata('notes view-all-notes.title', notesAllCmd['title'])
    assertBilingualMetadata('notes view-all-notes.description', notesAllCmd['description'])
    assert.equal(notesAllCmd['target'], `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}`)
    assert.deepEqual(notesAllCmd['screenIds'], [NOTES_SCREEN_ID])
    assertNoEmoji('notes view-all-notes.keywords', notesAllCmd['keywords'])

    const notesInboxCmd = findUi(NOTES_PLUGIN_ID, 'commandPalette', 'view-inbox')
    assert.ok(notesInboxCmd, 'builtin:notes view-inbox command should register')
    assertBilingualMetadata('notes view-inbox.title', notesInboxCmd['title'])
    assertBilingualMetadata('notes view-inbox.description', notesInboxCmd['description'])
    assert.equal(notesInboxCmd['target'], `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}?folder=inbox`)
    assert.deepEqual(notesInboxCmd['screenIds'], [NOTES_SCREEN_ID])
    assertNoEmoji('notes view-inbox.keywords', notesInboxCmd['keywords'])

    const notesAssistantCmd = findUi(NOTES_PLUGIN_ID, 'commandPalette', 'open-assistant')
    assert.ok(notesAssistantCmd, 'builtin:notes open-assistant command should register')
    assertBilingualMetadata('notes open-assistant.title', notesAssistantCmd['title'])
    assertBilingualMetadata('notes open-assistant.description', notesAssistantCmd['description'])
    assert.equal(notesAssistantCmd['target'], `conversation:profile:${NOTES_PROFILE_ID}`)
    assert.deepEqual(notesAssistantCmd['screenIds'], [NOTES_SCREEN_ID])
    assertNoEmoji('notes open-assistant.keywords', notesAssistantCmd['keywords'])

    const notesCaptureCmd = findUi(NOTES_PLUGIN_ID, 'commandPalette', 'capture-conversation')
    assert.ok(notesCaptureCmd, 'builtin:notes capture-conversation command should register')
    assertBilingualMetadata('notes capture-conversation.title', notesCaptureCmd['title'])
    assertBilingualMetadata('notes capture-conversation.description', notesCaptureCmd['description'])
    assert.equal(notesCaptureCmd['slash'], 'capture')
    assert.equal(notesCaptureCmd['actionId'], 'capture_conversation')
    assert.equal(notesCaptureCmd['acceptsArgs'], true)
    assert.equal(notesCaptureCmd['argField'], 'hint')
    assert.deepEqual(notesCaptureCmd['surfaces'], ['conversation'])
    assertNoEmoji('notes capture-conversation.keywords', notesCaptureCmd['keywords'])

    // 8) All 5 built-in helmx.search providers declare bilingual meta (and domain surfaces where applicable)
    const expectedMeta: ReadonlyArray<{
      pluginId: string
      icon: string
      surfaces?: readonly string[]
    }> = [
      { pluginId: NOTES_PLUGIN_ID, icon: 'book-open' },
      { pluginId: WORKFLOW_PLUGIN_ID, icon: 'git-branch' },
      { pluginId: TRIGGERS_PLUGIN_ID, icon: 'clock' },
      { pluginId: TIERS_PLUGIN_ID, icon: 'layers', surfaces: ['models'] },
      { pluginId: PORT_FORWARD_PLUGIN_ID, icon: 'network', surfaces: ['nodes'] },
    ]
    for (const expected of expectedMeta) {
      const provider = findProvider(env.app, expected.pluginId)
      assert.ok(provider, `${expected.pluginId} should provide helmx.search`)
      assert.ok(provider.meta !== undefined, `${expected.pluginId} must declare provider.meta`)
      assertBilingualMetadata(`${expected.pluginId} meta.label`, provider.meta.label)
      assert.equal(provider.meta.icon, expected.icon)
      assert.deepEqual(provider.meta.surfaces, expected.surfaces)
      assert.equal(typeof provider.suggest, 'function', `${expected.pluginId} must implement suggest()`)
    }
  } finally {
    await env.close()
  }
})

test('builtin:workflow helmx.search: searches & suggests saved definitions with valid ?wf= deep links, redaction, limit/signal, and disable cleanup', async () => {
  const env = await openTestApp()
  try {
    const wfSecret = 'sk-workflow-secret-token-778899'
    env.app.kernel.stash.addRedaction(wfSecret)

    await env.app.kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'save', {
      script: [
        'export const meta = {',
        '  name: "release-pipeline",',
        `  description: "Automated canary release verification (${wfSecret})",`,
        '  whenToUse: "Run before shipping a tag",',
        '  phases: [{ title: "Build" }, { title: "Verify" }],',
        '}',
        'return { ok: true }',
      ].join('\n'),
    })
    await env.app.kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'save', {
      script: [
        'export const meta = {',
        '  name: "alpha-lint",',
        '  description: "Quick workspace hygiene sweep",',
        '}',
        'return { ok: true }',
      ].join('\n'),
    })
    await env.app.kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'save', {
      script: [
        'export const meta = {',
        '  name: "release-notes",',
        '  description: "Draft bilingual changelog summary",',
        '}',
        'return { ok: true }',
      ].join('\n'),
    })

    const provider = findProvider(env.app, WORKFLOW_PLUGIN_ID)
    assert.ok(provider, 'builtin:workflow should provide helmx.search')
    assert.ok(typeof provider.suggest === 'function')

    const hits = await provider.search({ query: 'canary', limit: 8 }, new AbortController().signal)
    assert.equal(hits.length, 1)
    const hit = hits[0]!
    assert.equal(hit.kind, 'resource')
    assert.equal(hit.title, 'release-pipeline')
    assert.equal(hit.icon, 'workflow')
    assert.deepEqual(hit.breadcrumb, [{ en: 'Workflow Library', 'zh-CN': '工作流库' }])
    assert.equal(hit.target, `screen:${WORKFLOW_PLUGIN_ID}/library?wf=${encodeURIComponent('release-pipeline')}`)
    assert.equal(JSON.stringify(hit).includes(wfSecret), false, 'secret must be redacted in search hits')
    const wfParams = parseTargetQuery(hit.target, `screen:${WORKFLOW_PLUGIN_ID}/library`)
    assert.equal(wfParams.get('wf'), 'release-pipeline')

    // Limit & AbortSignal enforcement on search
    const limited = await provider.search({ query: 'release', limit: 1 }, new AbortController().signal)
    assert.equal(limited.length, 1)
    const abortedHits = await provider.search({ query: 'release', limit: 8 }, AbortSignal.abort())
    assert.deepEqual(abortedHits, [])

    // suggest(): deterministic order, descending scores, valid ?wf= targets, redaction, limit, abort
    const wfSurface = { kind: 'screen' as const, pluginId: WORKFLOW_PLUGIN_ID, screenId: 'library' }
    const suggested = await provider.suggest({ limit: 8, surface: wfSurface }, new AbortController().signal)
    assert.deepEqual(
      suggested.map((item) => item.id),
      ['workflow:alpha-lint', 'workflow:release-notes', 'workflow:release-pipeline'],
    )
    assertStrictlyDescendingScores('workflow.suggest', suggested)
    assert.equal(JSON.stringify(suggested).includes(wfSecret), false, 'secret must be redacted in suggest hits')
    for (const item of suggested) {
      const params = parseTargetQuery(item.target, `screen:${WORKFLOW_PLUGIN_ID}/library`)
      assert.equal(params.get('wf'), item.title)
    }

    const suggestLimited = await provider.suggest({ limit: 2, surface: wfSurface }, new AbortController().signal)
    assert.deepEqual(
      suggestLimited.map((item) => item.id),
      ['workflow:alpha-lint', 'workflow:release-notes'],
    )
    assert.deepEqual(await provider.suggest({ limit: 0, surface: wfSurface }, new AbortController().signal), [])
    assert.deepEqual(await provider.suggest({ limit: 8, surface: wfSurface }, AbortSignal.abort()), [])

    // HTTP omnibox search & suggest aggregation
    const httpRes = await queryOmniboxHttp(env, 'canary')
    assert.ok(
      httpRes.pluginItems.some((item) => item.pluginId === WORKFLOW_PLUGIN_ID && item.target === hit.target),
      'GET /api/omnibox/search should include builtin:workflow hit',
    )
    const httpSuggest = await suggestOmniboxHttp(env, {
      surface: 'screen',
      pluginId: WORKFLOW_PLUGIN_ID,
      screenId: 'library',
    })
    assert.deepEqual(
      httpSuggest.items.map((item) => `${item.pluginId}/${item.itemId}:${item.contextMatch}`),
      [
        `${WORKFLOW_PLUGIN_ID}/workflow:alpha-lint:primary`,
        `${WORKFLOW_PLUGIN_ID}/workflow:release-notes:primary`,
        `${WORKFLOW_PLUGIN_ID}/workflow:release-pipeline:primary`,
      ],
    )
    assert.equal(JSON.stringify(httpSuggest).includes(wfSecret), false)

    // Disabling plugin immediately releases capability and removes search & suggest hits
    await env.app.kernel.plugins.disable(WORKFLOW_PLUGIN_ID)
    assert.equal(findProvider(env.app, WORKFLOW_PLUGIN_ID), undefined)
    const afterDisable = await queryOmniboxHttp(env, 'canary')
    assert.equal(
      afterDisable.pluginItems.some((item) => item.pluginId === WORKFLOW_PLUGIN_ID),
      false,
    )
    const suggestAfterDisable = await suggestOmniboxHttp(env, {
      surface: 'screen',
      pluginId: WORKFLOW_PLUGIN_ID,
      screenId: 'library',
    })
    assert.deepEqual(suggestAfterDisable.items, [])
  } finally {
    await env.close()
  }
})

test('builtin:triggers helmx.search: searches & suggests crons + webhooks with enabled/errored priority, ZERO secret leaks, and disable cleanup', async () => {
  const env = await openTestApp()
  try {
    const webhookSecret = 'whsec_ultra_sensitive_secret_token_987654321'

    await env.app.kernel.plugins.invokeAction(TRIGGERS_PLUGIN_ID, 'cron_create', {
      id: 'weekly-digest',
      description: 'Weekly engineering report',
      schedule: '30 9 * * 1',
      text: 'Summarize merged PRs',
      enabled: false,
    })
    await env.app.kernel.plugins.invokeAction(TRIGGERS_PLUGIN_ID, 'cron_create', {
      id: 'nightly-audit',
      description: 'Nightly security sweep',
      schedule: '0 2 * * *',
      text: `Run audit and never expose ${webhookSecret}`,
      enabled: true,
    })
    await env.app.kernel.plugins.invokeAction(TRIGGERS_PLUGIN_ID, 'cron_create', {
      id: 'daily-backup',
      description: 'Daily backup check',
      schedule: '0 1 * * *',
      text: 'Check snapshot health',
      enabled: true,
    })
    await env.app.kernel.plugins.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', {
      id: 'github-deploy',
      description: 'GitHub release deployment hook',
      secret: webhookSecret,
    })

    const provider = findProvider(env.app, TRIGGERS_PLUGIN_ID)
    assert.ok(provider, 'builtin:triggers should provide helmx.search')
    assert.ok(typeof provider.suggest === 'function')

    // Cron search by schedule & id
    const cronHits = await provider.search({ query: 'nightly', limit: 8 }, new AbortController().signal)
    assert.equal(cronHits.length, 1)
    const cronHit = cronHits[0]!
    assert.equal(cronHit.kind, 'resource')
    assert.equal(cronHit.title, 'nightly-audit')
    assert.equal(cronHit.icon, 'clock')
    const cronParams = parseTargetQuery(cronHit.target, `screen:${TRIGGERS_PLUGIN_ID}/manager`)
    assert.equal(cronParams.get('tab'), 'cron')
    assert.equal(cronParams.get('trigger'), 'cron:nightly-audit')

    // Webhook search by id / path / description
    const hookHits = await provider.search({ query: 'github-deploy', limit: 8 }, new AbortController().signal)
    assert.equal(hookHits.length, 1)
    const hookHit = hookHits[0]!
    assert.equal(hookHit.kind, 'resource')
    assert.equal(hookHit.title, 'github-deploy')
    assert.equal(hookHit.icon, 'webhook')
    const hookParams = parseTargetQuery(hookHit.target, `screen:${TRIGGERS_PLUGIN_ID}/manager`)
    assert.equal(hookParams.get('tab'), 'webhook')
    assert.equal(hookParams.get('trigger'), 'webhook:github-deploy')

    // ZERO secret leaks in search
    const secretQueryHits = await provider.search({ query: webhookSecret, limit: 8 }, new AbortController().signal)
    assert.deepEqual(secretQueryHits, [], 'searching webhook secret must return zero hits (no oracle)')

    const allTriggerHits = await provider.search({ query: 'trigger', limit: 10 }, new AbortController().signal)
    assert.equal(allTriggerHits.length, 4)
    assert.equal(JSON.stringify(allTriggerHits).includes(webhookSecret), false, 'webhook secret must never appear in hits')

    // Limit & AbortSignal on search
    const limited = await provider.search({ query: 'trigger', limit: 2 }, new AbortController().signal)
    assert.equal(limited.length, 2)
    assert.deepEqual(await provider.search({ query: 'trigger', limit: 8 }, AbortSignal.abort()), [])

    // suggest(): enabled crons (deterministic id order) -> active webhooks -> disabled crons, ZERO secrets
    const triggerSurface = { kind: 'screen' as const, pluginId: TRIGGERS_PLUGIN_ID, screenId: 'manager' }
    const suggested = await provider.suggest({ limit: 8, surface: triggerSurface }, new AbortController().signal)
    assert.deepEqual(
      suggested.map((item) => item.id),
      ['cron:daily-backup', 'cron:nightly-audit', 'webhook:github-deploy', 'cron:weekly-digest'],
    )
    assertStrictlyDescendingScores('triggers.suggest', suggested)
    assert.equal(JSON.stringify(suggested).includes(webhookSecret), false, 'webhook secret must never appear in suggest hits')
    assert.equal(suggested[0]!.target, `screen:${TRIGGERS_PLUGIN_ID}/manager?tab=cron&trigger=${encodeURIComponent('cron:daily-backup')}`)
    assert.equal(suggested[2]!.target, `screen:${TRIGGERS_PLUGIN_ID}/manager?tab=webhook&trigger=${encodeURIComponent('webhook:github-deploy')}`)

    const suggestLimited = await provider.suggest({ limit: 2, surface: triggerSurface }, new AbortController().signal)
    assert.deepEqual(
      suggestLimited.map((item) => item.id),
      ['cron:daily-backup', 'cron:nightly-audit'],
    )
    assert.deepEqual(await provider.suggest({ limit: 8, surface: triggerSurface }, AbortSignal.abort()), [])

    // HTTP omnibox search & suggest aggregation + secret check
    const httpRes = await queryOmniboxHttp(env, 'github-deploy')
    assert.ok(httpRes.pluginItems.some((i) => i.pluginId === TRIGGERS_PLUGIN_ID && i.target === hookHit.target))
    assert.equal(JSON.stringify(httpRes).includes(webhookSecret), false)

    const httpSuggest = await suggestOmniboxHttp(env, {
      surface: 'screen',
      pluginId: TRIGGERS_PLUGIN_ID,
      screenId: 'manager',
    })
    assert.deepEqual(
      httpSuggest.items.map((item) => `${item.itemId}:${item.contextMatch}`),
      [
        'cron:daily-backup:primary',
        'cron:nightly-audit:primary',
        'webhook:github-deploy:primary',
        'cron:weekly-digest:primary',
      ],
    )
    assert.equal(JSON.stringify(httpSuggest).includes(webhookSecret), false)

    // Disable releases capability cleanly
    await env.app.kernel.plugins.disable(TRIGGERS_PLUGIN_ID, { force: true })
    assert.equal(findProvider(env.app, TRIGGERS_PLUGIN_ID), undefined)
    const afterDisable = await queryOmniboxHttp(env, 'github-deploy')
    assert.equal(afterDisable.pluginItems.some((i) => i.pluginId === TRIGGERS_PLUGIN_ID), false)
    const suggestAfterDisable = await suggestOmniboxHttp(env, {
      surface: 'screen',
      pluginId: TRIGGERS_PLUGIN_ID,
      screenId: 'manager',
    })
    assert.deepEqual(suggestAfterDisable.items, [])
  } finally {
    await env.close()
  }
})

test('builtin:triggers suggest(): prioritizes errored crons ahead of healthy enabled crons, webhooks, and disabled crons', async () => {
  const rt = await openMinimalRuntime([], { prefix: 'helmx-omnibox-triggers-err-' })
  try {
    const futureRunAt = Date.now() + 3_600_000
    rt.kernel.documentStore.set(`${TRIGGERS_PLUGIN_ID}:crons`, {
      version: 1,
      jobs: [
        {
          id: 'zeta-disabled',
          rev: 'rev-1',
          schedule: '0 4 * * *',
          timezone: 'UTC',
          text: 'disabled task',
          enabled: false,
          catchUp: false,
          mode: 'isolated',
          keepLast: 10,
        },
        {
          id: 'alpha-healthy',
          rev: 'rev-2',
          schedule: '0 3 * * *',
          timezone: 'UTC',
          text: 'healthy task',
          enabled: true,
          catchUp: false,
          mode: 'isolated',
          keepLast: 10,
          nextRunAt: futureRunAt,
        },
        {
          id: 'z-broken-enabled',
          rev: 'rev-3',
          schedule: '0 2 * * *',
          timezone: 'UTC',
          text: 'broken enabled task',
          enabled: true,
          catchUp: false,
          mode: 'isolated',
          keepLast: 10,
          nextRunAt: futureRunAt,
          lastError: 'delivery failed: upstream timeout',
        },
        {
          id: 'b-broken-disabled',
          rev: 'rev-4',
          schedule: '0 5 * * *',
          timezone: 'UTC',
          text: 'broken disabled task',
          enabled: false,
          catchUp: false,
          mode: 'isolated',
          keepLast: 10,
          lastError: 'delivery failed: profile missing',
        },
      ],
    })
    rt.kernel.documentStore.set(`${TRIGGERS_PLUGIN_ID}:webhooks`, {
      webhooks: [
        {
          id: 'alpha-hook',
          rev: 'rev-h1',
          hasSecret: true,
          description: 'Inbound deploy hook',
          mode: 'isolated',
          keepLast: 10,
          createdAt: 1_700_000_000_000,
        },
      ],
    })
    await rt.kernel.documentStore.flush()
    await rt.kernel.plugins.register(createTriggersPlugin())

    const provider = rt.kernel.plugins
      .consumeCapability<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID)
      .find((entry) => entry.pluginId === TRIGGERS_PLUGIN_ID)?.impl
    assert.ok(provider?.suggest, 'builtin:triggers should expose suggest()')

    const items = await provider.suggest(
      { limit: 10, surface: { kind: 'screen', pluginId: TRIGGERS_PLUGIN_ID, screenId: 'manager' } },
      new AbortController().signal,
    )
    assert.deepEqual(
      items.map((item) => item.id),
      [
        'cron:z-broken-enabled',
        'cron:b-broken-disabled',
        'cron:alpha-healthy',
        'webhook:alpha-hook',
        'cron:zeta-disabled',
      ],
    )
    assert.deepEqual(items[0]!.badge, { en: 'Error', 'zh-CN': '异常' })
    assert.deepEqual(items[1]!.badge, { en: 'Error', 'zh-CN': '异常' })
    assert.deepEqual(items[2]!.badge, { en: 'Enabled', 'zh-CN': '启用' })
    assert.deepEqual(items[4]!.badge, { en: 'Disabled', 'zh-CN': '停用' })
    assertStrictlyDescendingScores('triggers.errored.suggest', items)
  } finally {
    await rt.close()
  }
})

test('builtin:tiers helmx.search: declares models surface affinity, searches & suggests active template + tiers, redacts secrets, and releases on disable', async () => {
  const env = await openTestApp()
  try {
    const tierSecret = 'sk-tier-secret-445566'
    env.app.kernel.stash.addRedaction(tierSecret)

    await env.app.kernel.plugins.invokeAction(TIERS_PLUGIN_ID, 'set', {
      id: 'scout',
      model: 'faux/fast',
      description: `Quick codebase exploration (${tierSecret})`,
    })
    await env.app.kernel.plugins.invokeAction(TIERS_PLUGIN_ID, 'set', {
      id: 'architect',
      model: 'faux/flagship',
      description: 'Deep design planning and execution',
    })
    await env.app.kernel.plugins.invokeAction(TIERS_PLUGIN_ID, 'save_template', {
      id: 'eng-backup',
      name: 'Backup Roster',
      description: 'Inactive fallback preset',
      tiers: {
        scout: { model: 'faux/fast', description: 'Backup scout' },
      },
    })
    await env.app.kernel.plugins.invokeAction(TIERS_PLUGIN_ID, 'save_template', {
      id: 'eng-default',
      name: `Daily Engineering (${tierSecret})`,
      description: 'Balanced flagship and fast roster',
    })

    const provider = findProvider(env.app, TIERS_PLUGIN_ID)
    assert.ok(provider, 'builtin:tiers should provide helmx.search')
    assert.ok(typeof provider.suggest === 'function')
    assert.deepEqual(provider.meta?.surfaces, ['models'])

    // Search tier by id / model ref
    const tierHits = await provider.search({ query: 'architect', limit: 8 }, new AbortController().signal)
    const tierHit = tierHits.find((h) => h.id === 'tier:architect')
    assert.ok(tierHit, 'should find tier:architect')
    assert.equal(tierHit.kind, 'resource')
    assert.equal(tierHit.title, 'tier/architect')
    assert.equal(tierHit.icon, 'layers')
    const tierParams = parseTargetQuery(tierHit.target, `screen:${TIERS_PLUGIN_ID}/${TIERS_SCREEN_ID}`)
    assert.equal(tierParams.get('edit'), 'architect')

    // Search template by display name (with secret redacted, no oracle)
    assert.deepEqual(await provider.search({ query: tierSecret, limit: 8 }, new AbortController().signal), [])
    const tplHits = await provider.search({ query: 'Daily Engineering', limit: 8 }, new AbortController().signal)
    assert.equal(tplHits.length, 1)
    const tplHit = tplHits[0]!
    assert.equal(tplHit.id, 'template:eng-default')
    assert.equal(JSON.stringify(tplHit).includes(tierSecret), false)
    const tplParams = parseTargetQuery(tplHit.target, `screen:${TIERS_PLUGIN_ID}/${TIERS_SCREEN_ID}`)
    assert.equal(tplParams.get('tab'), 'templates')

    // Limit & AbortSignal on search
    const limited = await provider.search({ query: 'faux/fast', limit: 1 }, new AbortController().signal)
    assert.equal(limited.length, 1)
    assert.deepEqual(await provider.search({ query: 'faux/fast', limit: 8 }, AbortSignal.abort()), [])

    // suggest(): active template first, then configured tiers in deterministic id order (inactive templates excluded)
    const modelsSurface = { kind: 'models' as const }
    const suggested = await provider.suggest({ limit: 8, surface: modelsSurface }, new AbortController().signal)
    assert.deepEqual(
      suggested.map((item) => item.id),
      ['template:eng-default', 'tier:architect', 'tier:scout'],
    )
    assertStrictlyDescendingScores('tiers.suggest', suggested)
    assert.deepEqual(suggested[0]!.badge, { en: 'Active', 'zh-CN': '当前生效' })
    assert.equal(JSON.stringify(suggested).includes(tierSecret), false, 'secrets must be redacted in tiers.suggest')

    const suggestLimited = await provider.suggest({ limit: 2, surface: modelsSurface }, new AbortController().signal)
    assert.deepEqual(
      suggestLimited.map((item) => item.id),
      ['template:eng-default', 'tier:architect'],
    )
    assert.deepEqual(await provider.suggest({ limit: 8, surface: modelsSurface }, AbortSignal.abort()), [])

    // HTTP /api/omnibox/suggest?surface=models automatically grants domain affinity to builtin:tiers
    const httpSuggestModels = await suggestOmniboxHttp(env, { surface: 'models' })
    assert.deepEqual(
      httpSuggestModels.items
        .filter((item) => item.pluginId === TIERS_PLUGIN_ID)
        .map((item) => `${item.itemId}:${item.contextMatch}`),
      ['template:eng-default:domain', 'tier:architect:domain', 'tier:scout:domain'],
    )
    assert.equal(JSON.stringify(httpSuggestModels).includes(tierSecret), false)

    // HTTP /api/omnibox/suggest on builtin:tiers screen grants primary affinity
    const httpSuggestScreen = await suggestOmniboxHttp(env, {
      surface: 'screen',
      pluginId: TIERS_PLUGIN_ID,
      screenId: TIERS_SCREEN_ID,
    })
    assert.deepEqual(
      httpSuggestScreen.items.map((item) => `${item.itemId}:${item.contextMatch}`),
      ['template:eng-default:primary', 'tier:architect:primary', 'tier:scout:primary'],
    )

    // When activeTemplate is cleared (e.g. direct tier mutation), suggest returns only configured tiers
    await env.app.kernel.plugins.invokeAction(TIERS_PLUGIN_ID, 'set', {
      id: 'critic',
      model: 'faux/flagship',
      description: 'Code reviewer',
    })
    const suggestedNoActive = await provider.suggest({ limit: 8, surface: modelsSurface }, new AbortController().signal)
    assert.deepEqual(
      suggestedNoActive.map((item) => item.id),
      ['tier:architect', 'tier:critic', 'tier:scout'],
    )

    // HTTP omnibox aggregation
    const httpRes = await queryOmniboxHttp(env, 'architect')
    assert.ok(httpRes.pluginItems.some((i) => i.pluginId === TIERS_PLUGIN_ID && i.target === tierHit.target))

    // Disable releases capability cleanly
    await env.app.kernel.plugins.disable(TIERS_PLUGIN_ID, { force: true })
    assert.equal(findProvider(env.app, TIERS_PLUGIN_ID), undefined)
    const afterDisable = await queryOmniboxHttp(env, 'architect')
    assert.equal(afterDisable.pluginItems.some((i) => i.pluginId === TIERS_PLUGIN_ID), false)
    const suggestAfterDisable = await suggestOmniboxHttp(env, { surface: 'models' })
    assert.equal(suggestAfterDisable.items.some((i) => i.pluginId === TIERS_PLUGIN_ID), false)
  } finally {
    await env.close()
  }
})

test('builtin:port-forward helmx.search: declares nodes surface affinity, prioritizes error->listening->stopped & active nodeId in suggest/search, redacts secrets, and releases on disable', async () => {
  const env = await openTestApp()
  const blocker = await bindEphemeralServer()
  try {
    const pfSecret = 'sk-pf-secret-112233'
    env.app.kernel.stash.addRedaction(pfSecret)

    const livePort = await findFreeLoopbackPort()
    const rStoppedWest = (await env.app.kernel.plugins.invokeAction(PORT_FORWARD_PLUGIN_ID, 'create', {
      name: `Postgres West (${pfSecret})`,
      nodeId: 'gpu-west-1',
      listenHost: '127.0.0.1',
      listenPort: 15432,
      targetHost: '10.0.0.12',
      targetPort: 5432,
      enabled: false,
    })) as { item: { id: string } }
    const rListeningWest = (await env.app.kernel.plugins.invokeAction(PORT_FORWARD_PLUGIN_ID, 'create', {
      name: 'Redis West',
      nodeId: 'gpu-west-1',
      listenHost: '127.0.0.1',
      listenPort: livePort,
      targetHost: '127.0.0.1',
      targetPort: 6379,
      enabled: true,
    })) as { item: { id: string } }
    const rErrorEast = (await env.app.kernel.plugins.invokeAction(PORT_FORWARD_PLUGIN_ID, 'create', {
      name: 'Postgres East',
      nodeId: 'gpu-east-2',
      listenHost: '127.0.0.1',
      listenPort: blocker.port,
      targetHost: '10.0.0.22',
      targetPort: 5432,
      enabled: false,
    })) as { item: { id: string } }
    // Trigger real EADDRINUSE against `blocker` so `rErrorEast` enters runtime state `'error'`.
    await assert.rejects(() =>
      env.app.kernel.plugins.invokeAction(PORT_FORWARD_PLUGIN_ID, 'start', { id: rErrorEast.item.id }),
    )

    const provider = findProvider(env.app, PORT_FORWARD_PLUGIN_ID)
    assert.ok(provider, 'builtin:port-forward should provide helmx.search')
    assert.ok(typeof provider.suggest === 'function')
    assert.deepEqual(provider.meta?.surfaces, ['nodes'])

    // Search by label & verify valid ?edit= target + secret redaction
    assert.deepEqual(await provider.search({ query: pfSecret, limit: 8 }, new AbortController().signal), [])
    const byName = await provider.search({ query: 'Postgres', limit: 8 }, new AbortController().signal)
    assert.equal(byName.length, 2)
    assert.equal(JSON.stringify(byName).includes(pfSecret), false)
    const pgHit = byName.find((h) => h.id === `rule:${rStoppedWest.item.id}`)!
    assert.ok(pgHit)
    assert.equal(pgHit.kind, 'resource')
    assert.equal(pgHit.icon, 'network')
    const pgParams = parseTargetQuery(pgHit.target, `screen:${PORT_FORWARD_PLUGIN_ID}/${PORT_FORWARD_SCREEN_ID}`)
    assert.equal(pgParams.get('edit'), rStoppedWest.item.id)

    // Surface-aware node boost in search(): matching nodeId ranks ahead of equal-score sibling without hiding it
    const boostedWest = await provider.search(
      { query: 'Postgres', limit: 8, surface: { kind: 'nodes', entityId: 'gpu-west-1' } },
      new AbortController().signal,
    )
    assert.deepEqual(
      boostedWest.map((h) => h.id),
      [`rule:${rStoppedWest.item.id}`, `rule:${rErrorEast.item.id}`],
    )
    assert.ok(boostedWest[0]!.score! > boostedWest[1]!.score!)

    const boostedEast = await provider.search(
      { query: 'Postgres', limit: 8, surface: { kind: 'nodes', entityId: 'gpu-east-2' } },
      new AbortController().signal,
    )
    assert.deepEqual(
      boostedEast.map((h) => h.id),
      [`rule:${rErrorEast.item.id}`, `rule:${rStoppedWest.item.id}`],
    )
    assert.ok(boostedEast[0]!.score! > boostedEast[1]!.score!)

    // Search by listenPort / rule.id / remoteHost / nodeId + AbortSignal
    const byPort = await provider.search({ query: String(livePort), limit: 8 }, new AbortController().signal)
    assert.equal(byPort.length, 1)
    assert.equal(byPort[0]!.id, `rule:${rListeningWest.item.id}`)

    const byRuleId = await provider.search(
      { query: rListeningWest.item.id.slice(0, 8), limit: 8 },
      new AbortController().signal,
    )
    assert.ok(byRuleId.some((h) => h.id === `rule:${rListeningWest.item.id}`))

    const byRemoteHost = await provider.search({ query: '10.0.0.12', limit: 8 }, new AbortController().signal)
    assert.equal(byRemoteHost.length, 1)
    assert.equal(byRemoteHost[0]!.id, `rule:${rStoppedWest.item.id}`)

    const byNodeLimited = await provider.search({ query: 'gpu-west-1', limit: 1 }, new AbortController().signal)
    assert.equal(byNodeLimited.length, 1)
    assert.deepEqual(await provider.search({ query: 'gpu-west-1', limit: 8 }, AbortSignal.abort()), [])

    // suggest() without entityId: strictly prioritizes error -> listening -> stopped
    const suggestedAll = await provider.suggest(
      { limit: 8, surface: { kind: 'nodes' } },
      new AbortController().signal,
    )
    assert.deepEqual(
      suggestedAll.map((item) => item.id),
      [`rule:${rErrorEast.item.id}`, `rule:${rListeningWest.item.id}`, `rule:${rStoppedWest.item.id}`],
    )
    assert.deepEqual(suggestedAll[0]!.badge, { en: 'Error', 'zh-CN': '异常' })
    assert.deepEqual(suggestedAll[1]!.badge, { en: 'Listening', 'zh-CN': '监听中' })
    assert.deepEqual(suggestedAll[2]!.badge, { en: 'Stopped', 'zh-CN': '已停止' })
    assertStrictlyDescendingScores('port-forward.suggest.all', suggestedAll)
    assert.equal(JSON.stringify(suggestedAll).includes(pfSecret), false)

    // suggest() with nodes surface + entityId='gpu-west-1': prioritizes gpu-west-1 rules (listening -> stopped) BEFORE gpu-east-2 error rule!
    const suggestedWest = await provider.suggest(
      { limit: 8, surface: { kind: 'nodes', entityId: 'gpu-west-1' } },
      new AbortController().signal,
    )
    assert.deepEqual(
      suggestedWest.map((item) => item.id),
      [`rule:${rListeningWest.item.id}`, `rule:${rStoppedWest.item.id}`, `rule:${rErrorEast.item.id}`],
    )
    assertStrictlyDescendingScores('port-forward.suggest.west', suggestedWest)

    // Limit & AbortSignal on suggest()
    const suggestLimited = await provider.suggest(
      { limit: 2, surface: { kind: 'nodes', entityId: 'gpu-west-1' } },
      new AbortController().signal,
    )
    assert.deepEqual(
      suggestLimited.map((item) => item.id),
      [`rule:${rListeningWest.item.id}`, `rule:${rStoppedWest.item.id}`],
    )
    assert.deepEqual(
      await provider.suggest({ limit: 8, surface: { kind: 'nodes' } }, AbortSignal.abort()),
      [],
    )

    // HTTP /api/omnibox/suggest?surface=nodes&entityId=gpu-west-1 automatically grants domain affinity
    const httpSuggestNodes = await suggestOmniboxHttp(env, {
      surface: 'nodes',
      entityId: 'gpu-west-1',
    })
    assert.deepEqual(
      httpSuggestNodes.items
        .filter((item) => item.pluginId === PORT_FORWARD_PLUGIN_ID)
        .map((item) => `${item.itemId}:${item.contextMatch}`),
      [
        `rule:${rListeningWest.item.id}:domain`,
        `rule:${rStoppedWest.item.id}:domain`,
        `rule:${rErrorEast.item.id}:domain`,
      ],
    )
    assert.equal(JSON.stringify(httpSuggestNodes).includes(pfSecret), false)

    // HTTP /api/omnibox/search with nodes surface grants domain affinity + node boost
    const httpSearchNodes = await queryOmniboxHttp(env, 'Postgres', 10, {
      surface: 'nodes',
      entityId: 'gpu-west-1',
    })
    const pfHttpHits = httpSearchNodes.pluginItems.filter((i) => i.pluginId === PORT_FORWARD_PLUGIN_ID)
    assert.deepEqual(
      pfHttpHits.map((i) => `${i.itemId}:${i.contextMatch}`),
      [`rule:${rStoppedWest.item.id}:domain`, `rule:${rErrorEast.item.id}:domain`],
    )

    // Disable releases capability cleanly
    await env.app.kernel.plugins.disable(PORT_FORWARD_PLUGIN_ID, { force: true })
    assert.equal(findProvider(env.app, PORT_FORWARD_PLUGIN_ID), undefined)
    const afterDisable = await queryOmniboxHttp(env, '15432')
    assert.equal(afterDisable.pluginItems.some((i) => i.pluginId === PORT_FORWARD_PLUGIN_ID), false)
    const suggestAfterDisable = await suggestOmniboxHttp(env, { surface: 'nodes' })
    assert.equal(suggestAfterDisable.items.some((i) => i.pluginId === PORT_FORWARD_PLUGIN_ID), false)
  } finally {
    await blocker.close()
    await env.close()
  }
})

test('builtin:notes helmx.search: searches & suggests Vault notes with tab-aware priority/boost, skips hidden & escaping symlinks, redacts secrets, respects limit/signal, and releases on disable', async () => {
  const outsideDir = await makeTempDir('helmx-omnibox-notes-outside-')
  const env = await openTestApp()
  try {
    const noteSecret = 'sk-notes-secret-998877'
    env.app.kernel.stash.addRedaction(noteSecret)

    const vaultDir = path.join(env.dataDir, 'notes')
    await mkdir(path.join(vaultDir, 'inbox', '2026-04'), { recursive: true })
    await mkdir(path.join(vaultDir, 'topics'), { recursive: true })
    await mkdir(path.join(vaultDir, '.git'), { recursive: true })

    const capOlderRel = 'inbox/2026-04/Kubernetes 排障笔记.md'
    const capNewerRel = 'inbox/2026-04/Architecture Capture.md'
    const docOlderRel = 'topics/SQLite WAL 性能调优.md'
    const docNewerRel = 'topics/Architecture Document.md'
    const capOlderPath = path.join(vaultDir, capOlderRel)
    const capNewerPath = path.join(vaultDir, capNewerRel)
    const docOlderPath = path.join(vaultDir, docOlderRel)
    const docNewerPath = path.join(vaultDir, docNewerRel)

    await writeFile(
      capOlderPath,
      '---\ntags: ["运维", "k8s"]\n---\n\n使用 kubectl describe pod 定位 CrashLoopBackOff。\n',
      'utf-8',
    )
    await writeFile(
      capNewerPath,
      `---\ntags: ["arch"]\n---\n\nShared blueprint keyword inside capture body with ${noteSecret}.\n`,
      'utf-8',
    )
    await writeFile(
      docOlderPath,
      '---\ntags: ["数据库", "sqlite"]\n---\n\n开启 WAL 模式和 busy_timeout 可显著降低锁竞争。\n',
      'utf-8',
    )
    await writeFile(
      docNewerPath,
      '---\ntags: ["arch"]\n---\n\nShared blueprint keyword inside document body.\n',
      'utf-8',
    )
    await writeFile(path.join(vaultDir, '.git', 'hidden-note.md'), '# Kubernetes hidden\n', 'utf-8')
    await writeFile(path.join(outsideDir, 'leak.md'), '# Kubernetes outside leak\n', 'utf-8')
    await symlink(path.join(outsideDir, 'leak.md'), path.join(vaultDir, 'topics', 'leak-link.md'))

    // Assign deterministic modifiedAt timestamps:
    // docNewer (4000) > capNewer (3000) > capOlder (2000) > docOlder (1000)
    await utimes(docOlderPath, 1_700_001_000, 1_700_001_000)
    await utimes(capOlderPath, 1_700_002_000, 1_700_002_000)
    await utimes(capNewerPath, 1_700_003_000, 1_700_003_000)
    await utimes(docNewerPath, 1_700_004_000, 1_700_004_000)

    const provider = findProvider(env.app, NOTES_PLUGIN_ID)
    assert.ok(provider, 'builtin:notes should provide helmx.search')
    assert.ok(typeof provider.suggest === 'function')

    // Search inbox note by body keyword -> unified deep link (?path=), icon, and badge
    const captureHits = await provider.search({ query: 'CrashLoopBackOff', limit: 8 }, new AbortController().signal)
    assert.equal(captureHits.length, 1)
    const captureHit = captureHits[0]!
    assert.equal(captureHit.kind, 'resource')
    assert.equal(captureHit.title, 'Kubernetes 排障笔记')
    assert.equal(captureHit.icon, 'file-text')
    assert.deepEqual(captureHit.badge, { en: 'Note', 'zh-CN': '笔记' })
    assert.ok(typeof captureHit.subtitle === 'string' && captureHit.subtitle.includes(capOlderRel))
    assert.equal(
      captureHit.target,
      `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}?path=${encodeURIComponent(capOlderRel)}`,
    )
    const capParams = parseTargetQuery(captureHit.target, `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}`)
    assert.deepEqual([...capParams.keys()], ['path'])
    assert.equal(capParams.get('path'), capOlderRel)

    // Search topics note by keyword -> unified deep link (?path=), icon, and badge
    const docHits = await provider.search({ query: 'sqlite', limit: 8 }, new AbortController().signal)
    assert.equal(docHits.length, 1)
    const docHit = docHits[0]!
    assert.equal(docHit.title, 'SQLite WAL 性能调优')
    assert.equal(docHit.icon, 'file-text')
    assert.deepEqual(docHit.badge, { en: 'Note', 'zh-CN': '笔记' })
    assert.ok(typeof docHit.subtitle === 'string' && docHit.subtitle.includes(docOlderRel))
    assert.equal(
      docHit.target,
      `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}?path=${encodeURIComponent(docOlderRel)}`,
    )
    const docParams = parseTargetQuery(docHit.target, `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}`)
    assert.deepEqual([...docParams.keys()], ['path'])
    assert.equal(docParams.get('path'), docOlderRel)

    // Unified search keywords match across all Vault folders (all 4 notes carry keyword '笔记')
    const captureKeywordHits = await provider.search({ query: '笔记', limit: 10 }, new AbortController().signal)
    assert.equal(captureKeywordHits.length, 4)

    // 2-char CJK body/tag search via NotesSearchIndex hybrid LIKE
    const cjkTwoCharHits = await provider.search({ query: '调优', limit: 8 }, new AbortController().signal)
    assert.equal(cjkTwoCharHits.length, 1)
    assert.equal(cjkTwoCharHits[0]!.id, `note:${docOlderRel}`)

    // Secret redaction: searching secret yields 0 hits and hits never contain secret
    assert.deepEqual(await provider.search({ query: noteSecret, limit: 8 }, new AbortController().signal), [])

    // Surface folder-aware boost in search(): boosts active folder subtree without hiding other folders
    const searchOnInbox = await provider.search(
      {
        query: 'blueprint',
        limit: 8,
        surface: { kind: 'screen', pluginId: NOTES_PLUGIN_ID, screenId: NOTES_SCREEN_ID, params: { folder: 'inbox' } },
      },
      new AbortController().signal,
    )
    assert.deepEqual(
      searchOnInbox.map((h) => h.id),
      [`note:${capNewerRel}`, `note:${docNewerRel}`],
    )
    assert.ok(searchOnInbox[0]!.score! > searchOnInbox[1]!.score!)
    assert.equal(JSON.stringify(searchOnInbox).includes(noteSecret), false)

    const searchOnTopics = await provider.search(
      {
        query: 'blueprint',
        limit: 8,
        surface: { kind: 'screen', pluginId: NOTES_PLUGIN_ID, screenId: NOTES_SCREEN_ID, params: { folder: 'topics' } },
      },
      new AbortController().signal,
    )
    assert.deepEqual(
      searchOnTopics.map((h) => h.id),
      [`note:${docNewerRel}`, `note:${capNewerRel}`],
    )
    assert.ok(searchOnTopics[0]!.score! > searchOnTopics[1]!.score!)

    // Score boost clamps cleanly at 100 on exact title matches
    const exactBoosted = await provider.search(
      {
        query: 'Architecture Document',
        limit: 8,
        surface: { kind: 'screen', pluginId: NOTES_PLUGIN_ID, screenId: NOTES_SCREEN_ID, params: { folder: 'topics' } },
      },
      new AbortController().signal,
    )
    assert.equal(exactBoosted[0]!.score, 100)

    // Hidden files and symlinks escaping Vault must never appear
    const k8sHits = await provider.search({ query: 'Kubernetes', limit: 10 }, new AbortController().signal)
    assert.equal(k8sHits.length, 1)
    assert.equal(k8sHits[0]!.id, `note:${capOlderRel}`)

    // Limit & AbortSignal enforcement on search
    const limited = await provider.search({ query: 'notes', limit: 1 }, new AbortController().signal)
    assert.equal(limited.length, 1)
    assert.deepEqual(await provider.search({ query: 'notes', limit: 8 }, AbortSignal.abort()), [])

    // suggest() with folder=inbox: newest inbox notes first, then rest of Vault if space remains
    const suggestInbox = await provider.suggest(
      {
        limit: 4,
        surface: { kind: 'screen', pluginId: NOTES_PLUGIN_ID, screenId: NOTES_SCREEN_ID, params: { folder: 'inbox' } },
      },
      new AbortController().signal,
    )
    assert.deepEqual(
      suggestInbox.map((item) => item.id),
      [
        `note:${capNewerRel}`,
        `note:${capOlderRel}`,
        `note:${docNewerRel}`,
        `note:${docOlderRel}`,
      ],
    )
    assertStrictlyDescendingScores('notes.suggest.inbox', suggestInbox)
    assert.equal(JSON.stringify(suggestInbox).includes(noteSecret), false)

    // suggest() with folder=topics: newest topics notes first, then rest of Vault if space remains
    const suggestTopics = await provider.suggest(
      {
        limit: 4,
        surface: { kind: 'screen', pluginId: NOTES_PLUGIN_ID, screenId: NOTES_SCREEN_ID, params: { folder: 'topics' } },
      },
      new AbortController().signal,
    )
    assert.deepEqual(
      suggestTopics.map((item) => item.id),
      [
        `note:${docNewerRel}`,
        `note:${docOlderRel}`,
        `note:${capNewerRel}`,
        `note:${capOlderRel}`,
      ],
    )
    assertStrictlyDescendingScores('notes.suggest.topics', suggestTopics)

    // suggest() without folder/tag param: recently modified notes across entire Vault
    const suggestDefault = await provider.suggest(
      {
        limit: 4,
        surface: { kind: 'screen', pluginId: NOTES_PLUGIN_ID, screenId: NOTES_SCREEN_ID },
      },
      new AbortController().signal,
    )
    assert.deepEqual(
      suggestDefault.map((item) => item.id),
      [
        `note:${docNewerRel}`,
        `note:${capNewerRel}`,
        `note:${capOlderRel}`,
        `note:${docOlderRel}`,
      ],
    )

    // suggest() limit & AbortSignal
    const suggestLimited = await provider.suggest(
      {
        limit: 2,
        surface: { kind: 'screen', pluginId: NOTES_PLUGIN_ID, screenId: NOTES_SCREEN_ID, params: { folder: 'inbox' } },
      },
      new AbortController().signal,
    )
    assert.equal(suggestLimited.length, 2)
    assert.deepEqual(
      await provider.suggest(
        { limit: 8, surface: { kind: 'screen', pluginId: NOTES_PLUGIN_ID, screenId: NOTES_SCREEN_ID } },
        AbortSignal.abort(),
      ),
      [],
    )

    // HTTP omnibox search & suggest aggregation
    const httpRes = await queryOmniboxHttp(env, 'CrashLoopBackOff')
    assert.ok(httpRes.pluginItems.some((i) => i.pluginId === NOTES_PLUGIN_ID && i.target === captureHit.target))

    const httpSuggest = await suggestOmniboxHttp(env, {
      surface: 'screen',
      pluginId: NOTES_PLUGIN_ID,
      screenId: NOTES_SCREEN_ID,
      surfaceParams: JSON.stringify({ folder: 'inbox' }),
    })
    assert.deepEqual(
      httpSuggest.items.map((item) => `${item.itemId}:${item.contextMatch}`),
      [
        `note:${capNewerRel}:primary`,
        `note:${capOlderRel}:primary`,
        `note:${docNewerRel}:primary`,
        `note:${docOlderRel}:primary`,
      ],
    )
    assert.equal(JSON.stringify(httpSuggest).includes(noteSecret), false)

    // Disable releases capability cleanly
    await env.app.kernel.plugins.disable(NOTES_PLUGIN_ID, { force: true })
    assert.equal(findProvider(env.app, NOTES_PLUGIN_ID), undefined)
    const afterDisable = await queryOmniboxHttp(env, 'CrashLoopBackOff')
    assert.equal(afterDisable.pluginItems.some((i) => i.pluginId === NOTES_PLUGIN_ID), false)
    const suggestAfterDisable = await suggestOmniboxHttp(env, {
      surface: 'screen',
      pluginId: NOTES_PLUGIN_ID,
      screenId: NOTES_SCREEN_ID,
    })
    assert.deepEqual(suggestAfterDisable.items, [])
  } finally {
    await env.close()
    await cleanupDir(outsideDir)
  }
})

test('builtin:notes helmx.search multi-vault: searches & suggests across default + external vaults with label subtitle, ?vault= target, ignored dirs, and cache invalidation', async () => {
  const extVaultDir = await makeTempDir('helmx-omnibox-ext-vault-')
  const env = await openTestApp()
  try {
    await mkdir(path.join(extVaultDir, 'guides'), { recursive: true })
    await mkdir(path.join(extVaultDir, 'node_modules', 'dep'), { recursive: true })
    const extNotePath = path.join(extVaultDir, 'guides', 'obsidian-sync.md')
    await writeFile(
      extNotePath,
      '---\ntitle: "Obsidian Sync Guide"\ntags: ["sync"]\n---\n\nMulti-vault synchronization workflow.\n',
      'utf-8',
    )
    await writeFile(
      path.join(extVaultDir, 'node_modules', 'dep', 'obsidian-sync-ignored.md'),
      '# Obsidian Sync Ignored\n',
      'utf-8',
    )

    const defaultVaultDir = path.join(env.dataDir, 'notes')
    await mkdir(path.join(defaultVaultDir, 'topics'), { recursive: true })
    const defaultNotePath = path.join(defaultVaultDir, 'topics', 'local-note.md')
    await writeFile(
      defaultNotePath,
      '---\ntitle: "Local Default Note"\ntags: ["local"]\n---\n\nDefault content.\n',
      'utf-8',
    )
    await utimes(defaultNotePath, 1_700_001_000, 1_700_001_000)
    await utimes(extNotePath, 1_700_005_000, 1_700_005_000)

    await env.app.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', {
      path: extVaultDir,
      id: 'handbook',
      label: 'Team Handbook',
    })

    const provider = findProvider(env.app, NOTES_PLUGIN_ID)!
    const hits = await provider.search({ query: 'Obsidian Sync', limit: 8 }, new AbortController().signal)
    assert.equal(hits.length, 1, 'node_modules note must be skipped')
    const hit = hits[0]!
    assert.equal(hit.id, 'note:handbook:guides/obsidian-sync.md')
    assert.ok(
      typeof hit.subtitle === 'string' &&
        hit.subtitle.startsWith('Team Handbook · guides/obsidian-sync.md'),
    )
    assert.equal(
      hit.target,
      `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}?vault=handbook&path=${encodeURIComponent('guides/obsidian-sync.md')}`,
    )

    const suggested = await provider.suggest!(
      { limit: 8, surface: { kind: 'screen', pluginId: NOTES_PLUGIN_ID, screenId: NOTES_SCREEN_ID } },
      new AbortController().signal,
    )
    assert.deepEqual(
      suggested.map((s) => s.id),
      ['note:handbook:guides/obsidian-sync.md', 'note:topics/local-note.md'],
    )

    // Creating a new note invalidates scan cache immediately via meta.rev bump
    await env.app.kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'create', {
      vault: 'handbook',
      title: 'Fresh Runbook',
      content: 'UniqueCacheInvalidationToken',
    })
    const afterCreate = await provider.search(
      { query: 'UniqueCacheInvalidationToken', limit: 8 },
      new AbortController().signal,
    )
    assert.equal(afterCreate.length, 1)
    assert.equal(afterCreate[0]!.title, 'Fresh Runbook')
  } finally {
    await env.close()
    await cleanupDir(extVaultDir)
  }
})
