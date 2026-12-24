import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'vitest'
import * as React from 'react'
import type { Profile, SkillSummary } from '@helmx/protocol/browser'
import {
  actClick, actKey, actType, ensureHappyDom, flushMacrotask, flushMicrotasks,
  mountDomRoot, resetHappyDom, waitForCondition, type MountedDomRoot,
} from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { makePlugin, makeSkill as makeBaseSkill } from './helpers/fixtures.js'
import { makeTestStore, type TestStoreOverrides } from './helpers/store.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { formatLocationHash } from '../src/lib/url-hash-model.js'
import { getStandbyDraft, resetStandbyDrafts, standbyDraftKey } from '../src/conversation/conversation-stores.js'
import {
  SKILL_FILE_PICKER_FLAT_MAX_FILES, buildSkillFileGroups, buildSkillFileList,
  filterSkillFileEntries, shouldUseGroupedSkillFilePicker, skillFileGroupItemMeta, summarizeSkillReferences,
} from '../src/skills/skill-reader-model.js'
import {
  buildSkillKitSyncDraft, getSkillKitBadge, indexSkillKitsBySkillId,
  isSkillKitPendingSync, resolveSkillKitSyncTarget,
} from '../src/skills/skill-center-model.js'
import { fetchSkillKits, parseSkillKitsResponse, type SkillKitStatusSummary, type SkillKitsTransport } from '../src/skills/skill-kits-api.js'

ensureHappyDom()

const { HostStoreProviders } = await import('./helpers/host-store.js')
const { SkillCard } = await import('../src/skills/SkillCard.js')
const { SkillCenter } = await import('../src/skills/SkillCenter.js')
const { SkillDetailDialog } = await import('../src/skills/SkillDetailDialog.js')
const { SkillPreviewModal } = await import('../src/skills/SkillPreviewModal.js')
const { AgentStandbyPane } = await import('../src/conversation/AgentStandbyPane.js')

const e = React.createElement
const enT = createWebTranslator('en')
const zhT = createWebTranslator('zh-CN')
const EMOJI_RE = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u
const mountedRoots: MountedDomRoot[] = []

const makeSkill = (partial: Partial<SkillSummary> & { id: string }): SkillSummary =>
  makeBaseSkill({ name: partial.name ?? partial.id, description: 'Skill description', references: [], ...partial })

const makeAssistantProfile = (): Profile => ({ id: 'assistant', name: 'Assistant', description: 'Default local assistant', tags: [] })

const LARGE_KIT_REFS: readonly string[] = [
  'references/overview.md', 'references/guides/security.md', 'workflows/pr-audit.js', 'workflows/release-check.js',
  'helmx/kit.json', 'helmx/profiles/code-reviewer/profile.json', 'helmx/profiles/code-reviewer/SYSTEM.md',
  'helmx/profiles/triage-bot/profile.json', 'helmx/profiles/triage-bot/SYSTEM.md', 'helmx/templates/templates.json',
  'helmx/plugins/review-panel/plugin.json', 'helmx/plugins/review-panel/index.mjs', 'helmx/plugins/review-panel/src/index.ts',
  'helmx/plugins/review-panel/src/rules.ts', 'helmx/plugins/review-panel/client/App.tsx',
  'helmx/plugins/review-panel/client/components/DiffBadge.tsx', 'helmx/plugins/review-panel/dist-client/manifest.json',
  'helmx/plugins/review-panel/dist-client/entry.mjs', 'helmx/plugins/metrics-card/plugin.json',
  'helmx/plugins/metrics-card/index.mjs', 'helmx/plugins/metrics-card/client/MetricsCard.tsx', 'scripts/lint.sh', 'NOTES.md',
]

const makeLargeKitSkill = (id = 'review-suite') =>
  makeSkill({ id, name: 'PR Review Suite', description: 'Companion kit with reviewer profiles, workflows, and review-panel plugin', references: [...LARGE_KIT_REFS], source: 'agents' })

const skillKitsPlugin = (enabled = true) =>
  makePlugin({ id: 'builtin:skill-kits', name: 'Skill Kits', version: '0.1.0', enabled, status: enabled ? 'active' : 'disabled' })

async function mountWithStore(element: React.ReactElement, overrides: TestStoreOverrides = {}) {
  const store = makeTestStore({ locale: 'en', assetsLoaded: true, sseConnected: true, profiles: [makeAssistantProfile()], plugins: [skillKitsPlugin()], ...overrides })
  const mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, element))
  mountedRoots.push(mounted)
  await flushMicrotasks()
  return { store, ...mounted }
}

const cleanupMounts = () => {
  for (const root of mountedRoots.splice(0)) root.unmount()
  resetStandbyDrafts()
  resetHappyDom()
}

// 1. Pure model & API tests

describe('skill-reader-model, skill-kits-api & skill-center-model', () => {
  it('decides flat vs grouped picker, groups/filters multi-directory files, and summarizes reference counts', () => {
    const flatMax = buildSkillFileList(Array.from({ length: SKILL_FILE_PICKER_FLAT_MAX_FILES - 1 }, (_, i) => `references/doc-${i}.md`), enT)
    const overMax = buildSkillFileList(Array.from({ length: SKILL_FILE_PICKER_FLAT_MAX_FILES }, (_, i) => `references/doc-${i}.md`), enT)
    assert.deepEqual([flatMax.length, overMax.length], [SKILL_FILE_PICKER_FLAT_MAX_FILES, SKILL_FILE_PICKER_FLAT_MAX_FILES + 1])
    assert.deepEqual(
      [
        shouldUseGroupedSkillFilePicker(buildSkillFileList([], enT)),
        shouldUseGroupedSkillFilePicker(flatMax),
        shouldUseGroupedSkillFilePicker(overMax),
        shouldUseGroupedSkillFilePicker(buildSkillFileList(['references/guide.md', 'workflows/audit.js'], enT)),
        shouldUseGroupedSkillFilePicker(buildSkillFileList(['references/a.md', 'references/nested/b.md'], enT)),
      ],
      [false, false, true, true, true],
    )

    const files = buildSkillFileList(LARGE_KIT_REFS, enT)
    const grouped = buildSkillFileGroups(files, '')
    assert.equal(grouped.flatItems.length, 24)
    assert.deepEqual(grouped.groups.map((g) => g.key), [
      'SKILL.md', './', 'references/', 'workflows/', 'helmx/', 'helmx/profiles/',
      'helmx/templates/', 'helmx/plugins/metrics-card/', 'helmx/plugins/review-panel/', 'scripts/',
    ])
    assert.equal(skillFileGroupItemMeta(files.find((f) => f.path === 'helmx/profiles/code-reviewer/profile.json')!, 'helmx/profiles/'), 'code-reviewer/')
    assert.equal(skillFileGroupItemMeta(files.find((f) => f.path === 'helmx/kit.json')!, 'helmx/'), '')
    assert.equal(skillFileGroupItemMeta(files.find((f) => f.path === 'helmx/plugins/review-panel/client/components/DiffBadge.tsx')!, 'helmx/plugins/review-panel/'), 'client/components/')

    const tsMatches = buildSkillFileGroups(files, 'review-panel .ts')
    assert.deepEqual(tsMatches.groups.map((g) => g.key), ['helmx/plugins/review-panel/'])
    assert.deepEqual(tsMatches.flatItems.map((f) => f.path), [
      'helmx/plugins/review-panel/src/index.ts', 'helmx/plugins/review-panel/src/rules.ts',
      'helmx/plugins/review-panel/client/App.tsx', 'helmx/plugins/review-panel/client/components/DiffBadge.tsx',
    ])
    assert.equal(filterSkillFileEntries(files, 'nonexistent-xyz').length, 0)

    assert.deepEqual(summarizeSkillReferences(LARGE_KIT_REFS), { totalCount: 23, referenceCount: 4, workflowCount: 2, kitFileCount: 17, hasKit: true })
    assert.deepEqual(summarizeSkillReferences(['helmx/notes.md', 'workflows/run.js']), { totalCount: 2, referenceCount: 1, workflowCount: 1, kitFileCount: 0, hasKit: false })
    assert.deepEqual(summarizeSkillReferences([]), { totalCount: 0, referenceCount: 0, workflowCount: 0, kitFileCount: 0, hasKit: false })
  })

  it('validates kits API payloads, forwards scopes, and derives kit badges & sync draft prompts', async () => {
    const parsed = parseSkillKitsResponse({
      kits: [
        {
          skillId: 'review-suite', source: 'agents', version: '1.2.0', status: 'outdated',
          profiles: [{ id: 'code-reviewer', status: 'conflict', base: {}, local: {}, upstream: {} }],
          templates: [{ id: 'pr-checklist', status: 'clean_update' }],
          plugins: [{ id: 'review-panel', status: 'missing', resolvedSource: '/abs/path' }],
          extraFieldFromBackend: true,
        },
        { skillId: 'broken-kit', status: 'invalid_manifest', error: 'duplicate profile id', profiles: [], templates: [], plugins: [] },
      ],
    }, enT)
    assert.equal(parsed.kits.length, 2)
    assert.deepEqual(parsed.kits[0]!.profiles, [{ id: 'code-reviewer', status: 'conflict' }])
    assert.deepEqual([parsed.kits[1]!.status, parsed.kits[1]!.error], ['invalid_manifest', 'duplicate profile id'])

    const byId = indexSkillKitsBySkillId(parsed.kits)
    assert.deepEqual([byId.get('review-suite')?.version, isSkillKitPendingSync(byId.get('review-suite')), isSkillKitPendingSync(byId.get('broken-kit'))], ['1.2.0', true, false])

    const emptyKit = { skillId: 'x', status: 'outdated', profiles: [], templates: [], plugins: [] }
    for (const [payload, re] of [
      [null, /core:skills\.kits_status/], [[], /core:skills\.kits_status/], [{}, /kits must be an array/],
      [{ kits: [{ ...emptyKit, skillId: '' }] }, /skillId/], [{ kits: [{ ...emptyKit, status: 'unknown' }] }, /status/],
      [{ kits: [{ ...emptyKit, source: 'weird' }] }, /source/], [{ kits: [{ ...emptyKit, profiles: 'bad' }] }, /profiles/],
      [{ kits: [{ ...emptyKit, profiles: [{ id: '', status: 'ok' }] }] }, /profiles\[0\]/],
    ] as const) assert.throws(() => parseSkillKitsResponse(payload, enT), re)
    assert.throws(() => parseSkillKitsResponse({}, zhT), /core:skills\.kits_status 输出不合法/)

    const calls: Array<Parameters<SkillKitsTransport['listKits']>[0]> = []
    const transport: SkillKitsTransport = { listKits: async (scope) => { calls.push(scope); return { kits: [] } } }
    await fetchSkillKits(undefined, enT, transport)
    await fetchSkillKits({ nodeId: 'gpu-1', cwd: '/srv/app' }, enT, transport)
    await fetchSkillKits({ conversationId: 12 }, enT, transport)
    assert.deepEqual(calls, [undefined, { nodeId: 'gpu-1', cwd: '/srv/app' }, { conversationId: 12 }])

    assert.equal(getSkillKitBadge(false, undefined, zhT), null)
    assert.deepEqual([getSkillKitBadge(true, undefined, zhT)?.label, getSkillKitBadge(true, undefined, zhT)?.tone], ['套件', 'neutral'])
    const outdated: SkillKitStatusSummary = { skillId: 'review-suite', status: 'outdated', profiles: [{ id: 'reviewer', status: 'clean_update' }], templates: [], plugins: [{ id: 'review-panel', status: 'missing' }] }
    const pendingZh = getSkillKitBadge(true, outdated, zhT)
    assert.deepEqual([pendingZh?.label, pendingZh?.tone, pendingZh?.needsSync], ['套件 · 待同步', 'accent', true])
    const invalidZh = getSkillKitBadge(true, { skillId: 'bad-kit', status: 'invalid_manifest', error: 'bad json', profiles: [], templates: [], plugins: [] }, zhT)
    assert.deepEqual([invalidZh?.label, invalidZh?.tone, invalidZh?.icon, invalidZh?.needsSync], ['套件 · 清单异常', 'warn', 'alert-triangle', false])

    assert.equal(buildSkillKitSyncDraft('review-suite', zhT, { nodeId: 'code2' }), '请检查并同步 review-suite 的伴生套件。调用 core:skills.read、core:skills.kits_status 和 core:skills.kits_record 时使用作用域 {"nodeId":"code2"}。')
    assert.ok(buildSkillKitSyncDraft('review-suite', enT, { conversationId: 4 }).includes('{"conversationId":4}'))
    assert.deepEqual(resolveSkillKitSyncTarget(), { kind: 'agent', profileId: 'assistant' })
  })
})

// 2. Grouped searchable file picker (SkillDetailDialog & SkillPreviewModal)

describe('SkillReaderView grouped searchable file picker', () => {
  afterEach(cleanupMounts)

  it('filters 24 files via Popover SearchBox and switches TS/TSX source in ModalDialog and SkillPreviewModal', async () => {
    const readCalls: Array<{ id: string; path?: string }> = []
    const filesContent: Record<string, string> = {
      '': '# PR Review Suite\n\nMain instructions.',
      'helmx/plugins/review-panel/src/index.ts': 'export function registerReviewPanel() { return "ok" }',
      'helmx/plugins/review-panel/src/rules.ts': 'export const REVIEW_RULES = ["strict-types"] as const',
      'helmx/plugins/review-panel/client/App.tsx': 'export function ReviewPanelApp() { return <div>Ready</div> }',
    }
    const { host } = await mountWithStore(e(SkillDetailDialog, {
      skill: makeLargeKitSkill(), open: true, inline: true, onClose: () => {},
      readSkill: async (id, path) => { readCalls.push({ id, path }); return { text: filesContent[path ?? ''] ?? `// file: ${path ?? 'SKILL.md'}` } },
    }))

    await waitForCondition(() => Boolean(host.querySelector('.skill-reader-doc')?.textContent?.includes('Main instructions.')))
    const scroll = host.querySelector<HTMLElement>('.skill-reader-scroll')!
    assert.deepEqual([scroll.tabIndex, scroll.getAttribute('role')], [0, 'region'])
    assert.ok(host.querySelector('select') === null && host.querySelector('input[type="search"]') === null && host.querySelector('.skill-file-select') === null)
    assert.doesNotMatch(host.textContent ?? '', EMOJI_RE)

    const trigger = host.querySelector<HTMLButtonElement>('.skill-file-picker-trigger')!
    assert.ok(trigger.textContent?.includes('SKILL.md'))
    await actClick(trigger)

    const popover = host.querySelector<HTMLElement>('.skill-file-picker-popover')!
    const headers = [...popover.querySelectorAll('.skill-file-picker-group-label')].map((el) => el.textContent)
    for (const g of ['SKILL.md', 'references/', 'workflows/', 'helmx/profiles/', 'helmx/templates/', 'helmx/plugins/review-panel/', 'helmx/plugins/metrics-card/']) {
      assert.ok(headers.includes(g), g)
    }

    const searchInput = popover.querySelector<HTMLInputElement>('.search-box.search-box-sm input')!
    assert.equal(searchInput.getAttribute('type'), 'text')
    await actType(searchInput, 'review-panel src')

    const opts = [...popover.querySelectorAll<HTMLButtonElement>('[role="option"]')]
    assert.deepEqual(opts.map((o) => o.getAttribute('data-file-path')), ['helmx/plugins/review-panel/src/index.ts', 'helmx/plugins/review-panel/src/rules.ts'])
    assert.equal(popover.querySelector('.skill-file-picker-count')?.textContent, '2/24')

    await actKey(popover, 'ArrowDown')
    assert.ok(popover.querySelector('[role="option"][data-active="true"]') === opts[1])
    await actKey(popover, 'Enter')
    await waitForCondition(() => Boolean(host.querySelector('.skill-reader-code')?.textContent?.includes('REVIEW_RULES')))
    assert.deepEqual(readCalls.at(-1), { id: 'review-suite', path: 'helmx/plugins/review-panel/src/rules.ts' })
    assert.ok(host.querySelector('.skill-file-picker-popover') === null && host.querySelector('.skill-file-picker-trigger')?.textContent?.includes('rules.ts'))

    // SkillPreviewModal
    const preview = await mountWithStore(e(SkillPreviewModal, {
      skillId: 'review-suite', inline: true, onClose: () => {},
      readTransport: { readFile: async (_id, path) => ({ text: path === 'helmx/plugins/review-panel/client/App.tsx' ? filesContent[path]! : '# Preview Root' }) },
    }), { skills: [makeLargeKitSkill()] })
    await waitForCondition(() => Boolean(preview.host.querySelector('.skill-reader-doc')?.textContent?.includes('Preview Root')))
    await actClick(preview.host.querySelector<HTMLButtonElement>('.skill-file-picker-trigger')!)
    await actType(preview.host.querySelector<HTMLInputElement>('.skill-file-picker-popover input')!, 'App.tsx')
    await actClick(preview.host.querySelector<HTMLButtonElement>('[role="option"][data-file-path="helmx/plugins/review-panel/client/App.tsx"]')!)
    await waitForCondition(() => Boolean(preview.host.querySelector('.skill-reader-code')?.textContent?.includes('ReviewPanelApp')))
    assert.ok(preview.host.querySelector('.skill-file-picker-trigger')?.textContent?.includes('App.tsx'))
  })
})

// 3. SkillCenter companion kits, degradation, nodeId scope, disabled plugin & English card

describe('SkillCenter companion kits & assistant standby sync handoff', () => {
  afterEach(cleanupMounts)

  it('fetches kits, renders badges/counts, prefills assistant standby draft without auto-sending, and renders English card', async () => {
    const skills = [
      makeLargeKitSkill('review-suite'),
      makeSkill({ id: 'release-kit', name: '发布套件', description: '全新伴生套件', references: ['helmx/kit.json', 'helmx/profiles/release-bot/profile.json', 'helmx/profiles/release-bot/SYSTEM.md'], source: 'agents' }),
      makeSkill({ id: 'synced-kit', name: '已同步套件', description: '已就绪', references: ['helmx/kit.json', 'helmx/templates/templates.json'] }),
      makeSkill({ id: 'broken-kit', name: '异常清单套件', description: '清单损坏', references: ['helmx/kit.json'] }),
      makeSkill({ id: 'plain-docs', name: '普通文档技能', description: '无伴生套件', references: ['references/a.md', 'references/b.md'] }),
    ]
    const fetchLog: Array<{ method: string; url: string }> = []

    await withFetchStub(
      async (input, init) => {
        const url = String(input)
        const method = String(init?.method ?? 'GET').toUpperCase()
        fetchLog.push({ method, url })
        const parsed = new URL(url, 'http://localhost')
        if (method === 'GET' && parsed.pathname === '/api/skills/kits') {
          return jsonOk({
            kits: [
              { skillId: 'review-suite', source: 'agents', version: '1.1.0', status: 'outdated', profiles: [{ id: 'code-reviewer', status: 'clean_update' }], templates: [{ id: 'pr-checklist', status: 'up_to_date' }], plugins: [{ id: 'review-panel', status: 'missing' }] },
              { skillId: 'release-kit', source: 'agents', status: 'uninstalled', profiles: [{ id: 'release-bot', status: 'uninstalled' }], templates: [], plugins: [] },
              { skillId: 'synced-kit', status: 'up_to_date', profiles: [], templates: [{ id: 't1', status: 'up_to_date' }], plugins: [] },
              { skillId: 'broken-kit', status: 'invalid_manifest', error: 'kit_manifest_invalid: bad schemaVersion', profiles: [], templates: [], plugins: [] },
            ],
          })
        }
        if (method === 'GET' && parsed.pathname.startsWith('/api/skills/')) return jsonOk({ text: '# Review Suite\n\nBody.' })
        return jsonOk({ error: { code: 'not_found', message: `unexpected ${method} ${url}` } }, 404)
      },
      async () => {
        const { store, host } = await mountWithStore(e(SkillCenter, { inlineDialog: true }), { locale: 'zh-CN', skills, primaryTarget: { kind: 'skills' } })
        await waitForCondition(() => Boolean(host.querySelector('[data-skill-id="review-suite"] [data-kit-status="outdated"]')))

        assert.ok(fetchLog.some((x) => x.method === 'GET' && x.url === '/api/skills/kits'))
        assert.ok(host.querySelector('.skill-kits-diagnostics') === null)
        assert.doesNotMatch(host.textContent ?? '', EMOJI_RE)

        const reviewCard = host.querySelector<HTMLElement>('[data-skill-id="review-suite"]')!
        assert.ok(reviewCard.textContent?.includes('套件 · 待同步') && reviewCard.textContent?.includes('2 工作流') && reviewCard.querySelector('[aria-label="4 个参考文件"]') !== null)
        const releaseCard = host.querySelector<HTMLElement>('[data-skill-id="release-kit"]')!
        assert.ok(releaseCard.textContent?.includes('套件 · 待同步') && releaseCard.querySelector('[aria-label*="参考文件"]') === null)
        const syncedCard = host.querySelector<HTMLElement>('[data-skill-id="synced-kit"]')!
        assert.equal(syncedCard.querySelector('[data-kit-status="up_to_date"]')?.textContent, '套件')
        const brokenCard = host.querySelector<HTMLElement>('[data-skill-id="broken-kit"]')!
        const invalidBadge = brokenCard.querySelector<HTMLElement>('[data-kit-status="invalid_manifest"]')!
        assert.ok(invalidBadge.classList.contains('badge-warn') && invalidBadge.textContent?.includes('套件 · 清单异常'))
        const plainCard = host.querySelector<HTMLElement>('[data-skill-id="plain-docs"]')!
        assert.ok(plainCard.querySelector('[data-kit-status]') === null && plainCard.querySelector('[aria-label="2 个参考文件"]') !== null)

        await actClick(brokenCard); await flushMacrotask()
        assert.ok(host.querySelector('.skill-dialog-kit-warning')?.textContent?.includes('bad schemaVersion') && host.querySelector('.skill-dialog-kit-sync-btn') === null)
        await actClick(syncedCard); await flushMacrotask()
        assert.ok(host.querySelector('.skill-dialog-kit-sync-btn') === null)

        await actClick(reviewCard); await flushMacrotask()
        const syncBtn = host.querySelector<HTMLButtonElement>('.skill-dialog-kit-sync-btn')!
        assert.ok(syncBtn.textContent?.includes('交由助手同步') && !syncBtn.classList.contains('btn-primary'))
        await actClick(syncBtn)

        const nextTarget = store.getPrimaryTarget()
        assert.deepEqual(nextTarget, { kind: 'agent', profileId: 'assistant' })
        assert.equal(formatLocationHash({ primaryTarget: nextTarget, rightFrame: null, activeModal: null }), '#/a/assistant')

        const draft = getStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'assistant' }))
        assert.deepEqual([draft.text, draft.sending, draft.conversationId], [buildSkillKitSyncDraft('review-suite', zhT, { nodeId: 'local' }), false, undefined])
        assert.equal(fetchLog.filter((x) => x.method !== 'GET').length, 0)

        const standby = await mountWithStore(e(AgentStandbyPane, { profileId: 'assistant' }), { locale: 'zh-CN', primaryTarget: { kind: 'agent', profileId: 'assistant' }, profiles: [makeAssistantProfile()] })
        await waitForCondition(() => standby.host.querySelector('[data-composer-draft-managed="true"]') !== null)
        assert.equal(standby.host.querySelector<HTMLElement>('[data-composer-draft-managed="true"]')?.textContent, draft.text)
      },
    )

    const enCard = await mountWithStore(e(SkillCard, { skill: makeLargeKitSkill('review-suite'), selected: false, onSelect: () => {} }), { locale: 'en' })
    assert.ok(enCard.host.textContent?.includes('Kit') && enCard.host.textContent?.includes('2 workflows') && enCard.host.querySelector('[aria-label="4 reference files"]') !== null)
    assert.doesNotMatch(enCard.host.textContent ?? '', EMOJI_RE)
  })

  it('degrades non-blockingly with Retry, forwards nodeId scope, and stays silent when builtin:skill-kits is disabled', async () => {
    let shouldFail = true
    const transport: SkillKitsTransport = {
      listKits: async () => {
        if (shouldFail) throw new Error('HTTP 503 kits temporarily unavailable')
        return { kits: [{ skillId: 'review-suite', status: 'uninstalled', profiles: [{ id: 'code-reviewer', status: 'uninstalled' }], templates: [], plugins: [] }] }
      },
    }
    const { host } = await mountWithStore(e(SkillCenter, { inlineDialog: true, kitsTransport: transport }), { locale: 'en', skills: [makeLargeKitSkill('review-suite')], primaryTarget: { kind: 'skills' } })
    await waitForCondition(() => host.querySelector('.skill-kits-diagnostics') !== null)
    const card = host.querySelector<HTMLElement>('[data-skill-id="review-suite"]')!
    assert.equal(card.querySelector('[data-kit-status="manifest"]')?.textContent, 'Kit')
    assert.ok(host.querySelector('.skill-kits-diagnostics')?.textContent?.includes('HTTP 503 kits temporarily unavailable'))
    shouldFail = false
    await actClick(host.querySelector<HTMLButtonElement>('.skill-kits-diagnostics button')!)
    await waitForCondition(() => host.querySelector('.skill-kits-diagnostics') === null)
    assert.ok(card.querySelector('[data-kit-status="uninstalled"]')?.textContent?.includes('Kit · Sync pending'))

    // nodeId scope forwarding
    const nodeSkill = makeSkill({ id: 'remote-kit', name: 'Remote Kit', source: 'node', references: ['helmx/kit.json', 'helmx/profiles/remote-reviewer/SYSTEM.md'] })
    const seenKitUrls: string[] = []
    await withFetchStub(
      async (input) => {
        const parsed = new URL(String(input), 'http://localhost')
        if (parsed.pathname === '/api/skills/remote-kit') return jsonOk({ text: '# Remote Kit' })
        if (parsed.pathname === '/api/skills/scoped/catalog') return jsonOk({ nodeId: 'code2', skills: [nodeSkill], shadowedNodeSkillIds: [] })
        if (parsed.pathname === '/api/skills/kits') {
          seenKitUrls.push(`${parsed.pathname}${parsed.search}`)
          return jsonOk({ kits: [{ skillId: 'remote-kit', source: 'node', status: 'uninstalled', profiles: [{ id: 'remote-reviewer', status: 'uninstalled' }], templates: [], plugins: [] }] })
        }
        return jsonOk({ error: { code: 'not_found', message: `unexpected ${parsed.pathname}` } }, 404)
      },
      async () => {
        const remote = await mountWithStore(e(SkillCenter, { inlineDialog: true }), {
          locale: 'en', primaryTarget: { kind: 'skills', nodeId: 'code2' },
          nodes: [{ id: 'local', kind: 'local', online: true, hostname: 'hub', platform: 'linux' }, { id: 'code2', kind: 'byom', online: true, hostname: 'code2', platform: 'linux' }],
        })
        await waitForCondition(() => Boolean(remote.host.querySelector('[data-skill-id="remote-kit"] [data-kit-status="uninstalled"]')))
        assert.deepEqual(seenKitUrls, ['/api/skills/kits?nodeId=code2'])
        assert.ok(remote.host.querySelector('[data-skill-id="remote-kit"]')?.textContent?.includes('Kit · Sync pending'))
        await actClick(remote.host.querySelector('[data-skill-id="remote-kit"]'))
        await actClick(remote.host.querySelector('.skill-dialog-kit-sync-btn'))
        const draft = getStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'assistant' }))
        assert.match(draft.text, /"nodeId":"code2"/)
      },
    )

    // Disabled plugin: zero calls, no diagnostics, neutral manifest badge
    const calls: string[] = []
    await withFetchStub(
      async (input) => { calls.push(String(input)); return jsonOk({ error: { code: 'not_found', message: 'unexpected' } }, 404) },
      async () => {
        const disabled = await mountWithStore(
          e(SkillCenter, { inlineDialog: true, kitsTransport: { listKits: async () => { calls.push('injected-transport'); return { kits: [] } } } }),
          { locale: 'en', skills: [makeLargeKitSkill('review-suite')], primaryTarget: { kind: 'skills' }, plugins: [skillKitsPlugin(false)] },
        )
        await flushMicrotasks(); await flushMacrotask(20)
        assert.deepEqual(calls, [])
        assert.ok(disabled.host.querySelector('.skill-kits-diagnostics') === null)
        assert.equal(disabled.host.querySelector('[data-skill-id="review-suite"] [data-kit-status="manifest"]')?.textContent, 'Kit')
      },
    )
  })
})
