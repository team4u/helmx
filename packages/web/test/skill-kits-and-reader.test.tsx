import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'vitest'
import * as React from 'react'
import {
  actClick, actKey, actType, ensureHappyDom, flushMacrotask, flushMicrotasks,
  resetHappyDom, waitForCondition,
} from './helpers/dom-harness.js'
import { jsonOk, withFetchStub } from './helpers/fetch-stub.js'
import { deferred, makePlugin, makeSkill as makeBaseSkill } from './helpers/fixtures.js'
import type { MountedCenterHandle } from './helpers/center-harness.js'
import { type TestStoreOverrides } from './helpers/store.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { formatLocationHash } from '../src/lib/url-hash-model.js'
import {
  getStandbyDraft, resetStandbyDrafts, standbyDraftKey, updateStandbyDraft,
} from '../src/conversation/agent-standby/standby-drafts.js'
import {
  SKILL_FILE_PICKER_FLAT_MAX_FILES, buildSkillFileGroups, buildSkillFileList,
  filterSkillFileEntries, shouldUseGroupedSkillFilePicker, skillFileGroupItemMeta, countSkillReferences,
} from '../src/skills/skill-reader-model.js'
import { SKILL_BADGE_SLOT, SKILL_CATALOG_SLOT, SKILL_DETAIL_SECTION_SLOT, type PluginUiContribution, type Profile, type SkillSummary } from '@helmx/protocol/browser'
import { resetPluginClientCache, seedPluginClientModule } from '../src/lib/plugin-client.js'
import { importBuiltinClientModule } from './helpers/builtin-clients.js'

ensureHappyDom()

const { mountWithTestStore, EMOJI_RE } = await import('./helpers/center-harness.js')
const { SkillCenter } = await import('../src/skills/SkillCenter.js')
const { SkillDetailDialog } = await import('../src/skills/SkillDetailDialog.js')
const { SkillPreviewModal } = await import('../src/skills/SkillPreviewModal.js')
const { AgentStandbyPane } = await import('../src/conversation/AgentStandbyPane.js')

const e = React.createElement
const enT = createWebTranslator('en')
const mountedRoots: MountedCenterHandle[] = []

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

const pluginId = 'builtin:skill-kits'
const client = await importBuiltinClientModule(pluginId, 'client.tsx')
const kitPlugin = () => makePlugin({ id: pluginId, clientHashes: { 'client.tsx': 'seeded' } })
const workflowId = 'builtin:workflow'
const workflowClient = await importBuiltinClientModule(workflowId, 'skills.tsx')
const workflowPlugin = () => makePlugin({ id: workflowId, clientHashes: { 'skills.tsx': 'seeded' } })
const workflowSlots: PluginUiContribution[] = [
  { pluginId: workflowId, surface: 'plugin.slot', spec: { id: 'skill-files', target: SKILL_CATALOG_SLOT, client: { module: 'skills.tsx', export: 'WorkflowSkillFiles' } } },
  { pluginId: workflowId, surface: 'plugin.slot', spec: { id: 'skill-badge', target: SKILL_BADGE_SLOT, client: { module: 'skills.tsx', export: 'WorkflowSkillBadge' } } },
]
const uiContributions: PluginUiContribution[] = [
  { pluginId, surface: 'plugin.slot', spec: { id: 'status', target: SKILL_CATALOG_SLOT, client: { module: 'client.tsx', export: 'SkillKitsCatalog' } } },
  { pluginId, surface: 'plugin.slot', spec: { id: 'badge', target: SKILL_BADGE_SLOT, client: { module: 'client.tsx', export: 'SkillKitBadge' } } },
  { pluginId, surface: 'plugin.slot', spec: { id: 'details', target: SKILL_DETAIL_SECTION_SLOT, client: { module: 'client.tsx', export: 'SkillKitDetails' } } },
]

async function mountWithStore(element: React.ReactElement, overrides: TestStoreOverrides = {}) {
  const mounted = await mountWithTestStore(element, { locale: 'en', assetsLoaded: true, sseConnected: true, profiles: [makeAssistantProfile()], ...overrides })
  mountedRoots.push(mounted)
  await flushMicrotasks()
  return mounted
}

const cleanupMounts = async () => {
  for (const root of mountedRoots.splice(0)) await root.unmount()
  resetPluginClientCache()
  resetStandbyDrafts()
  resetHappyDom()
}

// 1. Pure model & API tests

describe('skill-reader-model', () => {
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
      'SKILL.md', './', 'references/', 'helmx/', 'scripts/', 'workflows/',
    ])
    assert.equal(skillFileGroupItemMeta(files.find((f) => f.path === 'helmx/profiles/code-reviewer/profile.json')!, 'helmx/profiles/'), 'code-reviewer/')
    assert.equal(skillFileGroupItemMeta(files.find((f) => f.path === 'helmx/kit.json')!, 'helmx/'), '')
    assert.equal(skillFileGroupItemMeta(files.find((f) => f.path === 'helmx/plugins/review-panel/client/components/DiffBadge.tsx')!, 'helmx/plugins/review-panel/'), 'client/components/')

    const tsMatches = buildSkillFileGroups(files, 'review-panel .ts')
    assert.deepEqual(tsMatches.groups.map((g) => g.key), ['helmx/'])
    assert.deepEqual(tsMatches.flatItems.map((f) => f.path), [
      'helmx/plugins/review-panel/src/index.ts', 'helmx/plugins/review-panel/src/rules.ts',
      'helmx/plugins/review-panel/client/App.tsx', 'helmx/plugins/review-panel/client/components/DiffBadge.tsx',
    ])
    assert.equal(filterSkillFileEntries(files, 'nonexistent-xyz').length, 0)

    assert.equal(countSkillReferences(LARGE_KIT_REFS), 23)
    assert.equal(countSkillReferences([]), 0)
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
    for (const g of ['SKILL.md', 'references/', 'workflows/', 'helmx/']) {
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

    const previewCalls: string[] = []
    seedPluginClientModule(pluginId, 'client.tsx', client)
    const preview = await mountWithStore(e(SkillPreviewModal, {
      skillId: 'review-suite', inline: true, onClose: () => {},
      readTransport: { readFile: async (_id, path) => ({ text: path === 'helmx/plugins/review-panel/client/App.tsx' ? filesContent[path]! : '# Preview Root' }) },
    }), {
      skills: [makeLargeKitSkill()], plugins: [kitPlugin()], uiContributions,
      actionOverrides: { invokePluginAction: async (_, action) => { previewCalls.push(action) } },
    })
    await waitForCondition(() => Boolean(preview.host.querySelector('.skill-reader-doc')?.textContent?.includes('Preview Root')))
    await actClick(preview.host.querySelector<HTMLButtonElement>('.skill-file-picker-trigger')!)
    assert.ok(preview.host.querySelector('[data-group-key="helmx/plugins/review-panel/"]'))
    assert.deepEqual(previewCalls, [])
    await actType(preview.host.querySelector<HTMLInputElement>('.skill-file-picker-popover input')!, 'App.tsx')
    await actClick(preview.host.querySelector<HTMLButtonElement>('[role="option"][data-file-path="helmx/plugins/review-panel/client/App.tsx"]')!)
    await waitForCondition(() => Boolean(preview.host.querySelector('.skill-reader-code')?.textContent?.includes('ReviewPanelApp')))
    assert.ok(preview.host.querySelector('.skill-file-picker-trigger')?.textContent?.includes('App.tsx'))
  })
})

async function mountCenter(skills: SkillSummary[], status: (input: unknown) => Promise<unknown>, overrides: TestStoreOverrides = {}) {
  const calls: unknown[] = []
  seedPluginClientModule(pluginId, 'client.tsx', client)
  seedPluginClientModule(workflowId, 'skills.tsx', workflowClient)
  const mounted = await mountWithStore(e(SkillCenter, { inlineDialog: true }), {
    skills, primaryTarget: { kind: 'skills' },
    plugins: [kitPlugin(), workflowPlugin()], uiContributions: [...uiContributions, ...workflowSlots],
    actionOverrides: {
      invokePluginAction: async (plugin, action, input, conversationId) => {
        calls.push([plugin, action, input, conversationId])
        return status(input)
      },
      refreshAssets: async () => {},
    },
    ...overrides,
  })
  return { ...mounted, calls }
}

describe('SkillCenter companion kits & assistant standby sync handoff', () => {
  afterEach(cleanupMounts)

  it('fetches kits, renders badges/counts, prefills assistant standby draft without auto-sending', async () => {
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
        if (method === 'GET' && parsed.pathname.startsWith('/api/skills/')) return jsonOk({ text: '# Review Suite\n\nBody.' })
        return jsonOk({ error: { code: 'not_found', message: `unexpected ${method} ${url}` } }, 404)
      },
      async () => {
        const { store, host, calls } = await mountCenter(skills, async () => ({
          kits: [
            { skillId: 'review-suite', source: 'agents', version: '1.1.0', status: 'outdated', profiles: [{ id: 'code-reviewer', status: 'clean_update' }], templates: [{ id: 'pr-checklist', status: 'up_to_date' }], plugins: [{ id: 'review-panel', status: 'missing' }] },
            { skillId: 'release-kit', source: 'agents', status: 'uninstalled', profiles: [{ id: 'release-bot', status: 'uninstalled' }], templates: [], plugins: [] },
            { skillId: 'synced-kit', status: 'up_to_date', profiles: [], templates: [{ id: 't1', status: 'up_to_date' }], plugins: [] },
            { skillId: 'broken-kit', status: 'invalid_manifest', error: 'kit_manifest_invalid: bad schemaVersion', profiles: [], templates: [], plugins: [] },
          ],
        }), { locale: 'zh-CN' })
        await waitForCondition(() => Boolean(host.querySelector('[data-skill-id="review-suite"] [data-kit-status="outdated"]')))

        assert.deepEqual(calls, [[pluginId, 'status', {}, undefined]])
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
        assert.equal(host.querySelector('.skill-detail-dialog [data-kit-status]')?.textContent, '套件 · 待同步')
        assert.match(host.querySelector('.skill-dialog-kit-bar')!.textContent!, /1 个角色 · 1 个模板 · 1 个插件/)
        await actClick(host.querySelector('.skill-file-picker-trigger'))
        assert.ok(host.querySelector('[data-group-key="helmx/plugins/review-panel/"]'))
        await actKey(host.querySelector('.skill-file-picker-popover')!, 'Escape')
        const syncBtn = host.querySelector<HTMLButtonElement>('.skill-dialog-kit-sync-btn')!
        assert.ok(syncBtn.textContent?.includes('交由助手同步') && !syncBtn.classList.contains('btn-primary'))
        await actClick(syncBtn)

        const nextTarget = store.getPrimaryTarget()
        const draftId = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
        assert.deepEqual(nextTarget, { kind: 'agent', profileId: 'assistant', draftId })
        assert.equal(formatLocationHash({ primaryTarget: nextTarget, rightFrame: null, activeModal: null }), `#/a/assistant?draft=${draftId}`)

        const draft = getStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'assistant' }))
        assert.deepEqual([draft.text, draft.sending, draft.conversationId], ['请检查并同步 review-suite 的伴生套件。调用 core:skills.read、builtin:skill-kits.status 和 builtin:skill-kits.record 时使用作用域 {"nodeId":"local"}。', false, undefined])
        assert.equal(calls.length, 1)
        assert.equal(fetchLog.filter((x) => x.method !== 'GET').length, 0)

        const standby = await mountWithStore(e(AgentStandbyPane, { profileId: 'assistant' }), { locale: 'zh-CN', primaryTarget: { kind: 'agent', profileId: 'assistant' }, profiles: [makeAssistantProfile()] })
        await waitForCondition(() => standby.host.querySelector('[data-composer-draft-managed="true"]') !== null)
        assert.equal(standby.host.querySelector<HTMLElement>('[data-composer-draft-managed="true"]')?.textContent, draft.text)
      },
    )
  })

  it('shares one query across filtering, retries errors and invalid responses, and refreshes once', async () => {
    let step = 0
    const { calls, host } = await mountCenter([makeLargeKitSkill()], async () => {
      if (++step === 1) throw new Error('HTTP 503 temporarily unavailable')
      if (step === 2) return { kits: [{}] }
      return { kits: [{ skillId: 'review-suite', status: step === 3 ? 'uninstalled' : 'up_to_date', profiles: [], templates: [], plugins: [] }] }
    })
    const card = host.querySelector<HTMLElement>('[data-skill-id="review-suite"]')!
    assert.equal(card.querySelector('[data-kit-status="manifest"]')?.textContent, 'Kit')
    assert.ok(card.textContent?.includes('2 workflows') && card.querySelector('[aria-label="4 reference files"]'))
    assert.match(host.textContent!, /HTTP 503 temporarily unavailable/)
    await actClick(host.querySelector('.skill-kits-diagnostics button'))
    assert.match(host.textContent!, /builtin:skill-kits.status invalid output/)
    await actClick(host.querySelector('.skill-kits-diagnostics button'))
    assert.ok(!host.querySelector('.skill-kits-diagnostics'))
    assert.equal(card.querySelector('[data-kit-status]')?.textContent, 'Kit · Sync pending')
    const search = host.querySelector<HTMLInputElement>('.search-box-toolbar input')!
    await actType(search, 'no matches')
    await actType(search, '')
    assert.ok(host.querySelector('[data-kit-status="uninstalled"]'))
    assert.equal(calls.length, 3)
    await actClick(host.querySelector('button[title="Refresh skill list"]'))
    assert.ok(host.querySelector('[data-kit-status="up_to_date"]'))
    assert.equal(calls.length, 4)
  })

  it('isolates node scopes from late hub results and sends only the scoped draft to standby', async () => {
    const skill = makeLargeKitSkill()
    const pending = deferred<unknown>()
    await withFetchStub(async input => {
      const path = new URL(String(input), 'http://localhost').pathname
      return path.endsWith('/catalog') ? jsonOk({ nodeId: 'code2', skills: [skill] }) : jsonOk({ text: '# Remote' })
    }, async () => {
      const { calls, store, host } = await mountCenter([skill], async input => Object.keys(input as object).length ? {
        kits: [{ skillId: skill.id, status: 'uninstalled', profiles: [], templates: [], plugins: [] }],
      } : pending.promise)
      await React.act(async () => store.actions.openTarget({ kind: 'skills', nodeId: 'code2', skillId: skill.id }))
      await waitForCondition(() => !!host.querySelector('.skill-dialog-kit-sync-btn'))
      await React.act(async () => pending.resolve({ kits: [] }))
      assert.deepEqual(calls, [[pluginId, 'status', {}, undefined], [pluginId, 'status', { nodeId: 'code2' }, undefined]])
      await actClick(host.querySelector('.skill-dialog-kit-sync-btn'))
      const draft = getStandbyDraft(standbyDraftKey({ panel: 'primary', profileId: 'assistant' }))
      assert.match(draft.text, /"nodeId":"code2"/)
      assert.equal(draft.sending, false)
    })
  })

  it('checks the latest baseline when a retained center becomes visible again', async () => {
    seedPluginClientModule(pluginId, 'client.tsx', client)
    const center = (mode: 'hidden' | 'visible') => <React.Activity mode={mode}><SkillCenter inlineDialog /></React.Activity>
    const skill = makeLargeKitSkill()
    let status = 'outdated'
    let loads = 0
    const { host, rerender } = await mountWithStore(center('visible'), {
      primaryTarget: { kind: 'skills' }, skills: [skill], plugins: [kitPlugin()], uiContributions,
      actionOverrides: { invokePluginAction: async () => {
        loads++
        return { kits: [{ skillId: skill.id, status, profiles: [], templates: [], plugins: [] }] }
      } },
    })
    await waitForCondition(() => !!host.querySelector('[data-kit-status="outdated"]'))
    await rerender(center('hidden'))
    status = 'up_to_date'
    await rerender(center('visible'))
    await waitForCondition(() => !!host.querySelector('[data-kit-status="up_to_date"]'))
    assert.equal(loads, 2)
  })

  it('keeps identical skill IDs isolated between the hub and a split node catalog', async () => {
    const skill = makeLargeKitSkill()
    const calls: unknown[] = []
    seedPluginClientModule(pluginId, 'client.tsx', client)
    await withFetchStub(async () => jsonOk({ nodeId: 'worker', skills: [skill] }), async () => {
      const { host } = await mountWithStore(<><SkillCenter inlineDialog /><SkillCenter inlineDialog isSplit /></>, {
        primaryTarget: { kind: 'skills' }, rightTarget: { kind: 'skills', nodeId: 'worker' },
        skills: [skill], plugins: [kitPlugin()], uiContributions,
        actionOverrides: {
          invokePluginAction: async (_, action, input) => {
            calls.push([action, input])
            const status = (input as { nodeId?: string }).nodeId ? 'outdated' : 'up_to_date'
            return { kits: [{ skillId: skill.id, status, profiles: [], templates: [], plugins: [] }] }
          },
        },
      })
      await waitForCondition(() => !!host.querySelector('.skill-center.is-split [data-kit-status="outdated"]'))
      assert.ok(host.querySelector('.skill-center:not(.is-split) [data-kit-status="up_to_date"]'))
      assert.deepEqual(calls, [['status', {}], ['status', { nodeId: 'worker' }]])
    })
  })

  it('preserves existing assistant drafts and removes contributions on disable even with details open', async () => {
    const skill = makeLargeKitSkill()
    await withFetchStub(async () => jsonOk({ text: '# Body' }), async () => {
      const { store, host, calls } = await mountCenter([skill], async () => ({
        kits: [{ skillId: skill.id, status: 'outdated', profiles: [], templates: [], plugins: [] }],
      }))
      await actClick(host.querySelector('.skill-card'))
      assert.ok(host.querySelector('.skill-dialog-kit-sync-btn'))
      const key = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
      updateStandbyDraft(key, { text: 'Unsent question' })
      await actClick(host.querySelector('.skill-dialog-kit-sync-btn'))
      assert.equal(getStandbyDraft(key).text, 'Unsent question')
      assert.equal(store.getPrimaryTarget().kind, 'skills')
      await React.act(async () => store.updateLive(s => ({ ...s, plugins: [workflowPlugin()], uiContributions: workflowSlots })))
      assert.ok(host.querySelector('.skill-reader-doc') && host.querySelector('[aria-label="21 reference files"]'))
      assert.ok(!host.querySelector('[data-kit-status], .skill-dialog-kit-sync-btn, .skill-kits-diagnostics'))
      assert.ok(host.querySelector('[aria-label="2 workflow scripts"]'))
      await React.act(async () => store.updateLive(s => ({ ...s, plugins: [], uiContributions: [] })))
      assert.ok(!host.querySelector('[aria-label="2 workflow scripts"]') && host.querySelector('[aria-label="23 reference files"]'))
      await actClick(host.querySelector('button[title="Refresh skill list"]'))
      assert.equal(calls.length, 1)
      seedPluginClientModule(pluginId, 'client.tsx', client)
      await React.act(async () => store.updateLive(s => ({ ...s, plugins: [kitPlugin()], uiContributions })))
      assert.ok(host.querySelector('.skill-dialog-kit-sync-btn') && host.querySelector('[aria-label="6 reference files"]'))
      assert.equal(calls.length, 2)
    })
  })
})
