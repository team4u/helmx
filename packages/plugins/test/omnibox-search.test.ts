/**
 * Omnibox metadata & dynamic `helmx.search` capability tests across built-in plugins:
 * `search-utils.ts`, enriched bilingual UI specs (zero Emoji), and `helmx.search` + `suggest()`
 * for workflow, triggers, tiers, port-forward, and notes (single & multi-vault) + HTTP `/api/omnibox/{search,suggest}`.
 */
import assert from 'node:assert/strict'
import { mkdir, symlink, utimes, writeFile } from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { test } from 'vitest'
import {
  HELMX_SEARCH_CAPABILITY_ID, parseNonEmptyLocalizedText, type LocalizedText,
  type OmniboxSearchResponse, type OmniboxSuggestResponse, type PluginSearchItem, type PluginSearchProvider,
} from '@helmx/protocol'
import { createHubHandler } from '@helmx/hub-http'
import { createPluginBuildProvider } from '@helmx/plugin-build'
import { createHelmx } from '../../hub/src/app.js'
import { CHANGES_PLUGIN_ID, CHANGES_SCREEN_ID } from '../src/changes.js'
import { MAGPIE_PLUGIN_ID } from '../src/magpie.js'
import { NOTES_PLUGIN_ID, NOTES_PROFILE_ID, NOTES_SCREEN_ID } from '../src/notes/contracts.js'
import { PORT_FORWARD_PLUGIN_ID, PORT_FORWARD_SCREEN_ID } from '../src/port-forward.js'
import { compactOneLine, descendingSuggestScore, rankSearchCandidates, scoreSearchFields } from '../src/search-utils.js'
import { TIERS_PLUGIN_ID, TIERS_SCREEN_ID } from '../src/tiers.js'
import { TRIGGERS_PLUGIN_ID, createTriggersPlugin } from '../src/triggers.js'
import { WORKFLOW_PLUGIN_ID } from '../src/workflow.js'
import { cleanupDir, makeFauxProvider, makeTempDir, openMinimalRuntime } from './helpers/plugin-test-env.js'

const EMOJI_RE = /\p{Extended_Pictographic}/u
const assertNoEmoji = (w: string, v: unknown) => assert.equal(EMOJI_RE.test(typeof v === 'string' ? v : JSON.stringify(v)), false, w)
function assertBilingual(w: string, v: unknown) {
  assert.ok(v && typeof v === 'object' && parseNonEmptyLocalizedText(v as LocalizedText) !== undefined, w)
  const r = v as Record<string, unknown>
  assert.ok(typeof r['en'] === 'string' && r['en'].trim().length > 0 && typeof r['zh-CN'] === 'string' && r['zh-CN'].trim().length > 0, w)
  assertNoEmoji(w, v)
}
const parseTargetQuery = (target: string, prefix: string) => { assert.ok(target.startsWith(`${prefix}?`), target); return new URLSearchParams(target.slice(prefix.length + 1)) }
const assertDescending = (items: readonly Pick<PluginSearchItem, 'score'>[]) =>
  items.forEach((it, i) => { assert.ok(typeof it.score === 'number' && it.score >= 1 && it.score <= 100); if (i > 0) assert.ok(items[i - 1]!.score! > it.score) })

async function openTestApp() {
  const dataDir = await makeTempDir('helmx-omnibox-plugins-')
  const faux = makeFauxProvider({ models: [{ id: 'fast', name: 'Fast', reasoning: true }, { id: 'flagship', name: 'Flagship', reasoning: true }] })
  const app = await createHelmx({ buildProvider: createPluginBuildProvider(), dataDir, cwd: dataDir, model: 'faux/fast', providers: [faux.provider] })
  const handler = createHubHandler(app.kernel)
  const cred = app.kernel.processTokens.createProcessToken()
  const fetchJson = async <T>(p: string, params: Record<string, string>) => {
    const token = cred.tokenForScope({ nodeId: 'local', conversationId: 1 })
    const res = await handler(new Request(`http://127.0.0.1:3202${p}?${new URLSearchParams(params)}`, { headers: { authorization: `Bearer ${token}` } }))
    assert.equal(res.status, 200)
    return (await res.json()) as T
  }
  return {
    dataDir, app,
    findProvider: (pid: string) => app.kernel.plugins.consumeCapability<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID).find((e) => e.pluginId === pid)?.impl,
    searchHttp: (q: string, limit = 10, extra: Record<string, string> = {}) => fetchJson<OmniboxSearchResponse>('/api/omnibox/search', { q, limit: String(limit), ...extra }),
    suggestHttp: (params: Record<string, string>) => fetchJson<OmniboxSuggestResponse>('/api/omnibox/suggest', params),
    close: async () => { cred.dispose(); try { await app.close() } finally { await cleanupDir(dataDir) } },
  }
}

async function bindEphemeralServer() {
  const s = net.createServer()
  await new Promise<void>((res, rej) => { s.once('error', rej); s.listen(0, '127.0.0.1', () => { s.removeListener('error', rej); res() }) })
  const addr = s.address() as net.AddressInfo
  return { port: addr.port, close: () => new Promise<void>((r) => s.close(() => r())) }
}

test('search-utils: scoring hierarchy, acronyms, quotes, multi-token, boost, limit, abort, and compaction', () => {
  assert.equal(scoreSearchFields('', { primary: ['alpha'] }), undefined)
  const exact = scoreSearchFields('release', { primary: ['release'] })!
  const prefix = scoreSearchFields('rel', { primary: ['release'] })!
  const sub = scoreSearchFields('eas', { primary: ['release'] })!
  const secPre = scoreSearchFields('deploy', { primary: ['job-1'], secondary: ['deploy production'] })!
  const secSub = scoreSearchFields('prod', { primary: ['job-1'], secondary: ['deploy production'] })!
  const kwExact = scoreSearchFields('cron', { primary: ['job-1'], keywords: ['cron', 'schedule'] })!
  assert.ok(exact > prefix && prefix > sub && sub > secPre && secPre > secSub && secSub > kwExact)

  const acExact = scoreSearchFields('pf', { primary: ['port-forward'] })!
  const acPre = scoreSearchFields('cd', { primary: ['CanaryDeployProd'] })!
  const fuzzy = scoreSearchFields('rls', { primary: ['release'] })!
  assert.ok(sub > acExact && acExact > acPre && acPre > secPre && fuzzy < secSub && fuzzy > kwExact)
  assert.equal(scoreSearchFields('xzq', { primary: ['alpha_x_middle_padding_z_trailing_padding_q'] }), undefined)
  assert.equal(scoreSearchFields('41174', { primary: ['4fa031a1-9427-4af0-9a1a-51fb0e766306'] }), undefined)
  assert.ok(scoreSearchFields('41174', { primary: ['Redis'], secondary: ['41174'] }) !== undefined)
  assert.ok(scoreSearchFields('"canary deploy"', { primary: ['Canary Deploy Pipeline'] }) !== undefined)
  assert.equal(scoreSearchFields('"canary deploy"', { primary: ['Canary Release Deploy'] }), undefined)
  assert.ok((scoreSearchFields('pf staging', { primary: ['port-forward'], secondary: ['Forward staging postgres'] }) ?? 0) > 50)
  assert.equal(scoreSearchFields('cron nightly nope', { primary: ['nightly-backup'], keywords: ['cron'] }), undefined)

  const items = [{ id: 'b-deploy', desc: 'secondary deploy' }, { id: 'deploy', desc: 'exact' }, { id: 'deploy-canary', desc: 'prefix' }]
  assert.deepEqual(rankSearchCandidates({ query: 'deploy', limit: 2, items, fields: (i) => ({ primary: [i.id], secondary: [i.desc] }), tieBreaker: (i) => i.id, toResult: (i) => i.id }), ['deploy', 'deploy-canary'])
  assert.deepEqual(rankSearchCandidates({ query: 'deploy', limit: 5, signal: AbortSignal.abort(), items, fields: (i) => ({ primary: [i.id] }), tieBreaker: (i) => i.id, toResult: (i) => i.id }), [])
  const ctrl = new AbortController()
  assert.deepEqual(rankSearchCandidates({ query: 'deploy', limit: 5, signal: ctrl.signal, items: { *[Symbol.iterator]() { yield { id: 'deploy-1' }; ctrl.abort(); yield { id: 'deploy-2' } } }, fields: (i) => ({ primary: [i.id] }), tieBreaker: (i) => i.id, toResult: (i) => i.id }), [])
  assert.deepEqual(rankSearchCandidates({ query: 'deploy', limit: 0, items, fields: (i) => ({ primary: [i.id] }), tieBreaker: (i) => i.id, toResult: (i) => i.id }), [])

  const boosted = rankSearchCandidates({ query: 'deploy', limit: 2, items: [{ id: 'alpha-deploy', boost: 0 }, { id: 'beta-deploy', boost: 6 }, { id: 'unrelated', boost: 50 }], fields: (i) => ({ primary: [i.id] }), tieBreaker: (i) => i.id, scoreBoost: (i) => i.boost, toResult: (i, s) => ({ id: i.id, s }) })
  assert.deepEqual(boosted, [{ id: 'beta-deploy', s: 84 }, { id: 'alpha-deploy', s: 78 }])
  assert.equal(rankSearchCandidates({ query: 'deploy', limit: 1, items: [{ id: 'deploy' }], fields: (i) => ({ primary: [i.id] }), tieBreaker: (i) => i.id, scoreBoost: () => 20, toResult: (_i, s) => s })[0], 100)
  assert.deepEqual([descendingSuggestScore(0), descendingSuggestScore(1), descendingSuggestScore(150)], [100, 99, 1])
  assert.deepEqual([compactOneLine('  hello \n\t  world  '), compactOneLine('   '), compactOneLine('abcdefghij', 6)], ['hello world', undefined, 'abcde…'])
})

test('enriched UI specs & all 5 helmx.search providers: metadata, search/suggest, secrets, HTTP aggregation, and disable cleanup', async () => {
  const env = await openTestApp()
  const blocker = await bindEphemeralServer()
  const outsideDir = await makeTempDir('helmx-omnibox-notes-out-')
  const extVaultDir = await makeTempDir('helmx-omnibox-ext-vault-')
  try {
    const { kernel } = env.app
    const contribs = kernel.plugins.listUi()
    const findUi = (pid: string, surface: string, id: string) =>
      contribs.find((c) => c.pluginId === pid && c.surface === surface && (c.spec as Record<string, unknown>)?.['id'] === id)?.spec as Record<string, unknown> | undefined

    // 1) Enriched screens/commands across built-in plugins (summary-only settings panels were removed as duplicate navigation)
    for (const pid of [TRIGGERS_PLUGIN_ID, TIERS_PLUGIN_ID, PORT_FORWARD_PLUGIN_ID, MAGPIE_PLUGIN_ID, 'builtin:acp']) {
      assert.equal(contribs.some((c) => c.pluginId === pid && c.surface === 'settings.panel'), false, `${pid} keeps a single navigation entry`)
    }
    for (const [pid, surface, id, kw, target, screenIds] of [
      [TRIGGERS_PLUGIN_ID, 'screen', 'manager', 'cron', undefined, undefined],
      [TRIGGERS_PLUGIN_ID, 'commandPalette', 'triggers-open-webhooks', undefined, `screen:${TRIGGERS_PLUGIN_ID}/manager?tab=webhook`, undefined],
      [TIERS_PLUGIN_ID, 'screen', TIERS_SCREEN_ID, 'tier', undefined, undefined],
      [TIERS_PLUGIN_ID, 'commandPalette', 'tiers-create', undefined, `screen:${TIERS_PLUGIN_ID}/${TIERS_SCREEN_ID}?create=1`, undefined],
      [PORT_FORWARD_PLUGIN_ID, 'screen', PORT_FORWARD_SCREEN_ID, 'tunnel', undefined, undefined],
      [PORT_FORWARD_PLUGIN_ID, 'commandPalette', 'port-forward-create', undefined, `screen:${PORT_FORWARD_PLUGIN_ID}/${PORT_FORWARD_SCREEN_ID}?create=1`, undefined],
      [CHANGES_PLUGIN_ID, 'screen', CHANGES_SCREEN_ID, 'diff', undefined, undefined],
      [WORKFLOW_PLUGIN_ID, 'screen', 'library', 'workflow', undefined, undefined],
      [WORKFLOW_PLUGIN_ID, 'commandPalette', 'view-definitions', undefined, `screen:${WORKFLOW_PLUGIN_ID}/library`, ['library']],
      [WORKFLOW_PLUGIN_ID, 'commandPalette', 'view-runs', undefined, `screen:${WORKFLOW_PLUGIN_ID}/library?tab=runs`, ['library']],
      [NOTES_PLUGIN_ID, 'screen', NOTES_SCREEN_ID, 'vault', undefined, undefined],
      [NOTES_PLUGIN_ID, 'commandPalette', 'open-library', undefined, `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}`, undefined],
      [NOTES_PLUGIN_ID, 'commandPalette', 'create-note', undefined, `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}?create=1`, undefined],
      [NOTES_PLUGIN_ID, 'commandPalette', 'view-all-notes', undefined, `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}`, [NOTES_SCREEN_ID]],
      [NOTES_PLUGIN_ID, 'commandPalette', 'view-inbox', undefined, `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}?folder=inbox`, [NOTES_SCREEN_ID]],
      [NOTES_PLUGIN_ID, 'commandPalette', 'open-assistant', undefined, `conversation:profile:${NOTES_PROFILE_ID}`, [NOTES_SCREEN_ID]],
    ] as const) {
      const spec = findUi(pid, surface, id)
      assert.ok(spec, `${pid} ${surface} ${id}`)
      assertBilingual(`${pid}.${id}.description`, spec['description'])
      if (surface === 'commandPalette') assertBilingual(`${pid}.${id}.title`, spec['title'])
      if (kw) assert.ok(Array.isArray(spec['keywords']) && (spec['keywords'] as string[]).includes(kw))
      if (target) assert.equal(spec['target'], target)
      if (screenIds) assert.deepEqual(spec['screenIds'], screenIds)
      assertNoEmoji(`${pid}.${id}`, spec)
    }
    const capCmd = findUi(NOTES_PLUGIN_ID, 'commandPalette', 'capture-conversation')!
    assert.deepEqual({ slash: capCmd['slash'], actionId: capCmd['actionId'], acceptsArgs: capCmd['acceptsArgs'], argField: capCmd['argField'], surfaces: capCmd['surfaces'] }, {
      slash: 'capture', actionId: 'capture_conversation', acceptsArgs: true, argField: 'hint', surfaces: ['conversation'],
    })

    for (const [pid, icon, surfaces] of [
      [NOTES_PLUGIN_ID, 'book-open', undefined], [WORKFLOW_PLUGIN_ID, 'git-branch', undefined],
      [TRIGGERS_PLUGIN_ID, 'clock', undefined], [TIERS_PLUGIN_ID, 'layers', ['models']],
      [PORT_FORWARD_PLUGIN_ID, 'network', ['nodes']],
    ] as const) {
      const p = env.findProvider(pid)
      assert.ok(p?.meta && typeof p.suggest === 'function')
      assertBilingual(`${pid}.meta.label`, p.meta.label)
      assert.equal(p.meta.icon, icon)
      assert.deepEqual(p.meta.surfaces, surfaces)
    }

    // 2) builtin:workflow search & suggest
    const wfSec = 'sk-wf-secret-7788'; kernel.stash.addRedaction(wfSec)
    for (const [name, desc] of [['release-pipeline', `Canary (${wfSec})`], ['alpha-lint', 'Hygiene'], ['release-notes', 'Changelog']]) {
      await kernel.plugins.invokeAction(WORKFLOW_PLUGIN_ID, 'save', { script: `export const meta = { name: "${name}", description: "${desc}" }\nreturn { ok: true }` })
    }
    const wfProv = env.findProvider(WORKFLOW_PLUGIN_ID)!
    const wfHits = await wfProv.search({ query: 'canary', limit: 8 }, new AbortController().signal)
    assert.ok(wfHits.length === 1 && parseTargetQuery(wfHits[0]!.target, `screen:${WORKFLOW_PLUGIN_ID}/library`).get('wf') === 'release-pipeline' && !JSON.stringify(wfHits).includes(wfSec))
    assert.equal((await wfProv.search({ query: 'release', limit: 1 }, new AbortController().signal)).length, 1)
    assert.deepEqual(await wfProv.search({ query: 'release', limit: 8 }, AbortSignal.abort()), [])
    const wfSug = await wfProv.suggest!({ limit: 8, surface: { kind: 'screen', pluginId: WORKFLOW_PLUGIN_ID, screenId: 'library' } }, new AbortController().signal)
    assert.deepEqual(wfSug.map((i) => i.id), ['workflow:alpha-lint', 'workflow:release-notes', 'workflow:release-pipeline'])
    assertDescending(wfSug)
    assert.ok((await env.searchHttp('canary')).pluginItems.some((i) => i.pluginId === WORKFLOW_PLUGIN_ID))
    assert.equal((await env.suggestHttp({ surface: 'screen', pluginId: WORKFLOW_PLUGIN_ID, screenId: 'library' })).items[0]!.contextMatch, 'primary')

    // 3) builtin:triggers search & suggest + ZERO secret leaks
    const whSec = 'whsec_secret_987654'
    await kernel.plugins.invokeAction(TRIGGERS_PLUGIN_ID, 'cron_create', { id: 'weekly-digest', description: 'Weekly', schedule: '30 9 * * 1', text: 'Summarize', enabled: false })
    await kernel.plugins.invokeAction(TRIGGERS_PLUGIN_ID, 'cron_create', { id: 'nightly-audit', description: 'Nightly', schedule: '0 2 * * *', text: `Audit ${whSec}`, enabled: true })
    await kernel.plugins.invokeAction(TRIGGERS_PLUGIN_ID, 'cron_create', { id: 'daily-backup', description: 'Daily', schedule: '0 1 * * *', text: 'Backup', enabled: true })
    await kernel.plugins.invokeAction(TRIGGERS_PLUGIN_ID, 'webhook_create', { id: 'github-deploy', description: 'Deploy hook', secret: whSec })
    const trigProv = env.findProvider(TRIGGERS_PLUGIN_ID)!
    assert.equal(parseTargetQuery((await trigProv.search({ query: 'nightly', limit: 8 }, new AbortController().signal))[0]!.target, `screen:${TRIGGERS_PLUGIN_ID}/manager`).get('trigger'), 'cron:nightly-audit')
    assert.equal(parseTargetQuery((await trigProv.search({ query: 'github-deploy', limit: 8 }, new AbortController().signal))[0]!.target, `screen:${TRIGGERS_PLUGIN_ID}/manager`).get('tab'), 'webhook')
    assert.deepEqual(await trigProv.search({ query: whSec, limit: 8 }, new AbortController().signal), [])
    assert.equal(JSON.stringify(await trigProv.search({ query: 'trigger', limit: 10 }, new AbortController().signal)).includes(whSec), false)
    const trigSug = await trigProv.suggest!({ limit: 8, surface: { kind: 'screen', pluginId: TRIGGERS_PLUGIN_ID, screenId: 'manager' } }, new AbortController().signal)
    assert.deepEqual(trigSug.map((i) => i.id), ['cron:daily-backup', 'cron:nightly-audit', 'webhook:github-deploy', 'cron:weekly-digest'])
    assertDescending(trigSug)
    assert.equal(JSON.stringify(trigSug).includes(whSec), false)

    // 4) builtin:tiers search & suggest + models surface affinity
    const tierSec = 'sk-tier-secret-4455'; kernel.stash.addRedaction(tierSec)
    await kernel.plugins.invokeAction(TIERS_PLUGIN_ID, 'set', { id: 'scout', model: 'faux/fast', description: `Explore (${tierSec})` })
    await kernel.plugins.invokeAction(TIERS_PLUGIN_ID, 'set', { id: 'architect', model: 'faux/flagship', description: 'Deep planning' })
    await kernel.plugins.invokeAction(TIERS_PLUGIN_ID, 'save_template', { id: 'eng-backup', name: 'Backup', tiers: { scout: { model: 'faux/fast' } } })
    await kernel.plugins.invokeAction(TIERS_PLUGIN_ID, 'save_template', { id: 'eng-default', name: `Daily Eng (${tierSec})` })
    const tierProv = env.findProvider(TIERS_PLUGIN_ID)!
    assert.equal(parseTargetQuery((await tierProv.search({ query: 'architect', limit: 8 }, new AbortController().signal))[0]!.target, `screen:${TIERS_PLUGIN_ID}/${TIERS_SCREEN_ID}`).get('edit'), 'architect')
    assert.deepEqual(await tierProv.search({ query: tierSec, limit: 8 }, new AbortController().signal), [])
    const tierSug = await tierProv.suggest!({ limit: 8, surface: { kind: 'models' } }, new AbortController().signal)
    assert.deepEqual(tierSug.map((i) => i.id), ['template:eng-default', 'tier:architect', 'tier:scout'])
    assert.deepEqual((await env.suggestHttp({ surface: 'models' })).items.filter((i) => i.pluginId === TIERS_PLUGIN_ID).map((i) => `${i.itemId}:${i.contextMatch}`), ['template:eng-default:domain', 'tier:architect:domain', 'tier:scout:domain'])

    // 5) builtin:port-forward search & suggest (error -> listening -> stopped & active nodeId boost)
    const pfSec = 'sk-pf-secret-1122'; kernel.stash.addRedaction(pfSec)
    const freeSrv = await bindEphemeralServer(); const livePort = freeSrv.port; await freeSrv.close()
    const rStop = (await kernel.plugins.invokeAction(PORT_FORWARD_PLUGIN_ID, 'create', { name: `Postgres West (${pfSec})`, nodeId: 'gpu-west-1', listenHost: '127.0.0.1', listenPort: 15432, targetHost: '10.0.0.12', targetPort: 5432, enabled: false })) as { item: { id: string } }
    const rLive = (await kernel.plugins.invokeAction(PORT_FORWARD_PLUGIN_ID, 'create', { name: 'Redis West', nodeId: 'gpu-west-1', listenHost: '127.0.0.1', listenPort: livePort, targetHost: '127.0.0.1', targetPort: 6379, enabled: true })) as { item: { id: string } }
    const rErr = (await kernel.plugins.invokeAction(PORT_FORWARD_PLUGIN_ID, 'create', { name: 'Postgres East', nodeId: 'gpu-east-2', listenHost: '127.0.0.1', listenPort: blocker.port, targetHost: '10.0.0.22', targetPort: 5432, enabled: false })) as { item: { id: string } }
    await assert.rejects(() => kernel.plugins.invokeAction(PORT_FORWARD_PLUGIN_ID, 'start', { id: rErr.item.id }))
    const pfProv = env.findProvider(PORT_FORWARD_PLUGIN_ID)!
    assert.deepEqual(await pfProv.search({ query: pfSec, limit: 8 }, new AbortController().signal), [])
    assert.deepEqual((await pfProv.search({ query: 'Postgres', limit: 8, surface: { kind: 'nodes', entityId: 'gpu-west-1' } }, new AbortController().signal)).map((h) => h.id), [`rule:${rStop.item.id}`, `rule:${rErr.item.id}`])
    assert.deepEqual((await pfProv.suggest!({ limit: 8, surface: { kind: 'nodes' } }, new AbortController().signal)).map((i) => i.id), [`rule:${rErr.item.id}`, `rule:${rLive.item.id}`, `rule:${rStop.item.id}`])
    assert.deepEqual((await pfProv.suggest!({ limit: 8, surface: { kind: 'nodes', entityId: 'gpu-west-1' } }, new AbortController().signal)).map((i) => i.id), [`rule:${rLive.item.id}`, `rule:${rStop.item.id}`, `rule:${rErr.item.id}`])
    assert.equal((await env.searchHttp('Postgres', 10, { surface: 'nodes', entityId: 'gpu-west-1' })).pluginItems.find((i) => i.pluginId === PORT_FORWARD_PLUGIN_ID)?.contextMatch, 'domain')

    // 6) builtin:notes single & multi-vault search/suggest, symlink/hidden skip, folder boost, cache invalidation
    const noteSec = 'sk-notes-sec-9988'; kernel.stash.addRedaction(noteSec)
    const vDir = path.join(env.dataDir, 'notes')
    await Promise.all([path.join(vDir, 'inbox/2026-04'), path.join(vDir, 'topics'), path.join(vDir, '.git'), path.join(extVaultDir, 'guides'), path.join(extVaultDir, 'node_modules/dep')].map((d) => mkdir(d, { recursive: true })))
    const capOld = 'inbox/2026-04/Kubernetes 排障笔记.md'; const capNew = 'inbox/2026-04/Architecture Capture.md'
    const docOld = 'topics/SQLite WAL 性能调优.md'; const docNew = 'topics/Architecture Document.md'
    await writeFile(path.join(vDir, capOld), '使用 kubectl 定位 CrashLoopBackOff。\n')
    await writeFile(path.join(vDir, capNew), `Shared blueprint keyword ${noteSec}.\n`)
    await writeFile(path.join(vDir, docOld), '开启 WAL 模式调优 sqlite。\n')
    await writeFile(path.join(vDir, docNew), 'Shared blueprint keyword doc.\n')
    await writeFile(path.join(vDir, '.git/hidden.md'), '# Kubernetes hidden\n')
    await writeFile(path.join(outsideDir, 'leak.md'), '# Kubernetes leak\n')
    await symlink(path.join(outsideDir, 'leak.md'), path.join(vDir, 'topics/leak-link.md'))
    await utimes(path.join(vDir, docOld), 1_700_001_000, 1_700_001_000)
    await utimes(path.join(vDir, capOld), 1_700_002_000, 1_700_002_000)
    await utimes(path.join(vDir, capNew), 1_700_003_000, 1_700_003_000)
    await utimes(path.join(vDir, docNew), 1_700_004_000, 1_700_004_000)

    const notesProv = env.findProvider(NOTES_PLUGIN_ID)!
    assert.equal(parseTargetQuery((await notesProv.search({ query: 'CrashLoopBackOff', limit: 8 }, new AbortController().signal))[0]!.target, `screen:${NOTES_PLUGIN_ID}/${NOTES_SCREEN_ID}`).get('path'), capOld)
    assert.equal((await notesProv.search({ query: '调优', limit: 8 }, new AbortController().signal))[0]!.id, `note:${docOld}`)
    assert.deepEqual(await notesProv.search({ query: noteSec, limit: 8 }, new AbortController().signal), [])
    assert.equal((await notesProv.search({ query: 'Kubernetes', limit: 10 }, new AbortController().signal)).length, 1)
    assert.deepEqual((await notesProv.search({ query: 'blueprint', limit: 8, surface: { kind: 'screen', pluginId: NOTES_PLUGIN_ID, screenId: NOTES_SCREEN_ID, params: { folder: 'inbox' } } }, new AbortController().signal)).map((h) => h.id), [`note:${capNew}`, `note:${docNew}`])
    assert.deepEqual((await notesProv.suggest!({ limit: 4, surface: { kind: 'screen', pluginId: NOTES_PLUGIN_ID, screenId: NOTES_SCREEN_ID, params: { folder: 'inbox' } } }, new AbortController().signal)).map((i) => i.id), [`note:${capNew}`, `note:${capOld}`, `note:${docNew}`, `note:${docOld}`])

    // Multi-vault + cache invalidation
    await writeFile(path.join(extVaultDir, 'guides/obsidian-sync.md'), 'Multi-vault sync workflow.\n')
    await writeFile(path.join(extVaultDir, 'node_modules/dep/ignored.md'), '# Obsidian Sync Ignored\n')
    await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'add_vault', { path: extVaultDir, id: 'handbook', label: 'Team Handbook' })
    const extHits = await notesProv.search({ query: 'Obsidian Sync', limit: 8 }, new AbortController().signal)
    assert.ok(extHits.length === 1 && extHits[0]!.target.includes('vault=handbook'))
    await kernel.plugins.invokeAction(NOTES_PLUGIN_ID, 'create', { vault: 'handbook', title: 'Fresh Runbook', content: 'UniqueCacheInvalidationToken' })
    assert.equal((await notesProv.search({ query: 'UniqueCacheInvalidationToken', limit: 8 }, new AbortController().signal))[0]!.title, 'Fresh Runbook')

    // Disable releases all providers cleanly
    for (const pid of [WORKFLOW_PLUGIN_ID, TRIGGERS_PLUGIN_ID, TIERS_PLUGIN_ID, PORT_FORWARD_PLUGIN_ID, NOTES_PLUGIN_ID]) {
      await kernel.plugins.disable(pid, { force: true })
      assert.equal(env.findProvider(pid), undefined)
    }
  } finally {
    await blocker.close(); await env.close(); await cleanupDir(outsideDir); await cleanupDir(extVaultDir)
  }
})

test('builtin:triggers suggest(): prioritizes errored crons ahead of healthy enabled crons, webhooks, and disabled crons', async () => {
  const rt = await openMinimalRuntime([], { prefix: 'helmx-omnibox-triggers-err-' })
  try {
    const fut = Date.now() + 3_600_000
    rt.kernel.documentStore.set(`${TRIGGERS_PLUGIN_ID}:crons`, {
      version: 1,
      jobs: [
        { id: 'zeta-disabled', rev: 'r1', schedule: '0 4 * * *', timezone: 'UTC', text: 'd', enabled: false, catchUp: false, mode: 'isolated', keepLast: 10 },
        { id: 'alpha-healthy', rev: 'r2', schedule: '0 3 * * *', timezone: 'UTC', text: 'h', enabled: true, catchUp: false, mode: 'isolated', keepLast: 10, nextRunAt: fut },
        { id: 'z-broken-enabled', rev: 'r3', schedule: '0 2 * * *', timezone: 'UTC', text: 'b', enabled: true, catchUp: false, mode: 'isolated', keepLast: 10, nextRunAt: fut, lastError: 'timeout' },
        { id: 'b-broken-disabled', rev: 'r4', schedule: '0 5 * * *', timezone: 'UTC', text: 'bd', enabled: false, catchUp: false, mode: 'isolated', keepLast: 10, lastError: 'missing' },
      ],
    })
    rt.kernel.documentStore.set(`${TRIGGERS_PLUGIN_ID}:webhooks`, { webhooks: [{ id: 'alpha-hook', rev: 'rh1', hasSecret: true, description: 'hook', mode: 'isolated', keepLast: 10, createdAt: 1_700_000_000_000 }] })
    await rt.kernel.documentStore.flush()
    await rt.kernel.plugins.register(createTriggersPlugin())

    const prov = rt.kernel.plugins.consumeCapability<PluginSearchProvider>(HELMX_SEARCH_CAPABILITY_ID).find((e) => e.pluginId === TRIGGERS_PLUGIN_ID)!.impl
    const items = await prov.suggest!({ limit: 10, surface: { kind: 'screen', pluginId: TRIGGERS_PLUGIN_ID, screenId: 'manager' } }, new AbortController().signal)
    assert.deepEqual(items.map((i) => i.id), ['cron:z-broken-enabled', 'cron:b-broken-disabled', 'cron:alpha-healthy', 'webhook:alpha-hook', 'cron:zeta-disabled'])
    assert.deepEqual(items[0]!.badge, { en: 'Error', 'zh-CN': '异常' })
    assert.deepEqual(items[4]!.badge, { en: 'Disabled', 'zh-CN': '停用' })
    assertDescending(items)
  } finally { await rt.close() }
})
