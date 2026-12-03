/**
 * Companion skill kits, semantic reference counts, grouped searchable file
 * reader popover, and assistant standby sync draft handoff tests.
 */
import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'node:test'
import * as React from 'react'
import { act } from 'react'
import type { PluginSummary, Profile, SkillSummary } from '@helmx/protocol/browser'
import {
  ensureHappyDom,
  flushMacrotask,
  flushMicrotasks,
  mountDomRoot,
  resetHappyDom,
  typeIntoControl,
  waitForCondition,
  type MountedDomRoot,
} from './helpers/dom-harness.js'
import { makeTestStore, type TestStoreOverrides } from './helpers/store.js'
import { createWebTranslator } from '../src/i18n/catalog.js'
import { formatLocationHash } from '../src/lib/url-hash-model.js'
import {
  getStandbyDraft,
  resetStandbyDrafts,
  standbyDraftKey,
} from '../src/conversation/standby-model.js'
import {
  SKILL_FILE_PICKER_FLAT_MAX_FILES,
  buildSkillFileGroups,
  buildSkillFileList,
  filterSkillFileEntries,
  shouldUseGroupedSkillFilePicker,
  skillFileGroupItemMeta,
  summarizeSkillReferences,
} from '../src/skills/skill-reader-model.js'
import {
  buildSkillKitSyncDraft,
  getSkillKitBadge,
  indexSkillKitsBySkillId,
  isSkillKitPendingSync,
  resolveSkillKitSyncTarget,
} from '../src/skills/skill-center-model.js'
import {
  fetchSkillKits,
  parseSkillKitsResponse,
  type SkillKitStatusSummary,
  type SkillKitsTransport,
} from '../src/skills/skill-kits-api.js'

ensureHappyDom()

const { HostStoreProviders } = await import('./helpers/host-store.js')
const { SkillCard } = await import('../src/skills/SkillCard.js')
const { SkillCenter } = await import('../src/skills/SkillCenter.js')
const { SkillDetailDrawer } = await import('../src/skills/SkillDetailDrawer.js')
const { SkillPreviewModal } = await import('../src/skills/SkillPreviewModal.js')
const { AgentStandbyPane } = await import('../src/conversation/AgentStandbyPane.js')

const e = React.createElement
const enT = createWebTranslator('en')
const zhT = createWebTranslator('zh-CN')
const emojiRegex = /[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}]/u

const mountedRoots: MountedDomRoot[] = []

function makeSkill(partial: Partial<SkillSummary> & { id: string }): SkillSummary {
  return {
    name: partial.name ?? partial.id,
    description: partial.description ?? 'Skill description',
    references: partial.references ?? [],
    ...partial,
  }
}

function makeAssistantProfile(): Profile {
  return {
    id: 'assistant',
    name: 'Assistant',
    description: 'Default local assistant',
    tags: [],
  }
}

/** Realistic 24-file companion kit skill spanning 8 logical directory groups. */
const LARGE_KIT_REFERENCES: readonly string[] = [
  'references/overview.md',
  'references/guides/security.md',
  'workflows/pr-audit.js',
  'workflows/release-check.js',
  'helmx/kit.json',
  'helmx/profiles/code-reviewer/profile.json',
  'helmx/profiles/code-reviewer/SYSTEM.md',
  'helmx/profiles/triage-bot/profile.json',
  'helmx/profiles/triage-bot/SYSTEM.md',
  'helmx/templates/templates.json',
  'helmx/plugins/review-panel/plugin.json',
  'helmx/plugins/review-panel/index.mjs',
  'helmx/plugins/review-panel/src/index.ts',
  'helmx/plugins/review-panel/src/rules.ts',
  'helmx/plugins/review-panel/client/App.tsx',
  'helmx/plugins/review-panel/client/components/DiffBadge.tsx',
  'helmx/plugins/review-panel/dist-client/manifest.json',
  'helmx/plugins/review-panel/dist-client/entry.mjs',
  'helmx/plugins/metrics-card/plugin.json',
  'helmx/plugins/metrics-card/index.mjs',
  'helmx/plugins/metrics-card/client/MetricsCard.tsx',
  'scripts/lint.sh',
  'NOTES.md',
]

function makeLargeKitSkill(id = 'review-suite'): SkillSummary {
  return makeSkill({
    id,
    name: 'PR Review Suite',
    description: 'Companion kit with reviewer profiles, workflows, and review-panel plugin',
    references: [...LARGE_KIT_REFERENCES],
    source: 'agents',
  })
}

/** Active `builtin:skill-kits` summary: kit status is a plugin capability, so the store must advertise the plugin. */
function skillKitsPlugin(enabled = true): PluginSummary {
  return {
    id: 'builtin:skill-kits',
    name: 'Skill Kits',
    version: '0.1.0',
    enabled,
    status: enabled ? 'active' : 'disabled',
    hooks: [],
    actions: [],
    tools: [],
  }
}

async function mountWithStore(
  element: React.ReactElement,
  overrides: TestStoreOverrides = {},
) {
  const store = makeTestStore({
    locale: 'en',
    assetsLoaded: true,
    sseConnected: true,
    profiles: [makeAssistantProfile()],
    plugins: [skillKitsPlugin()],
    ...overrides,
  })
  const mounted = await mountDomRoot(e(HostStoreProviders, { value: store }, element))
  mountedRoots.push(mounted)
  await flushMicrotasks()
  return { store, ...mounted }
}

// ---------------------------------------------------------------------------
// 1. Pure model tests (skill-reader-model & skill-center-model & skill-kits-api)
// ---------------------------------------------------------------------------

describe('skill-reader-model: grouping, filtering and semantic reference counts', { timeout: 60_000 }, () => {
  it('decides flat Select vs grouped Popover accurately by count and directory breadth', { timeout: 60_000 }, () => {
    const single = buildSkillFileList([], enT)
    assert.equal(shouldUseGroupedSkillFilePicker(single), false)

    // <= 8 total files all inside a single directory stays flat
    const sevenRefs = Array.from({ length: SKILL_FILE_PICKER_FLAT_MAX_FILES - 1 }, (_, i) => `references/doc-${i}.md`)
    const flatMax = buildSkillFileList(sevenRefs, enT)
    assert.equal(flatMax.length, SKILL_FILE_PICKER_FLAT_MAX_FILES)
    assert.equal(shouldUseGroupedSkillFilePicker(flatMax), false)

    // > 8 total files upgrades to grouped popover even in one directory
    const eightRefs = Array.from({ length: SKILL_FILE_PICKER_FLAT_MAX_FILES }, (_, i) => `references/doc-${i}.md`)
    const overMax = buildSkillFileList(eightRefs, enT)
    assert.equal(overMax.length, SKILL_FILE_PICKER_FLAT_MAX_FILES + 1)
    assert.equal(shouldUseGroupedSkillFilePicker(overMax), true)

    // <= 8 files spanning multiple subdirectories upgrades to grouped popover
    const multiDir = buildSkillFileList(['references/guide.md', 'workflows/audit.js'], enT)
    assert.equal(shouldUseGroupedSkillFilePicker(multiDir), true)

    const nestedSubdir = buildSkillFileList(['references/a.md', 'references/nested/b.md'], enT)
    assert.equal(shouldUseGroupedSkillFilePicker(nestedSubdir), true)
  })

  it('builds deterministic directory groups and filters by multi-token path keywords', { timeout: 60_000 }, () => {
    const files = buildSkillFileList(LARGE_KIT_REFERENCES, enT)
    assert.equal(files.length, LARGE_KIT_REFERENCES.length + 1) // 24 files including SKILL.md

    const grouped = buildSkillFileGroups(files, '')
    assert.deepEqual(
      grouped.groups.map((g) => g.key),
      [
        'SKILL.md',
        './',
        'references/',
        'workflows/',
        'helmx/',
        'helmx/profiles/',
        'helmx/templates/',
        'helmx/plugins/metrics-card/',
        'helmx/plugins/review-panel/',
        'scripts/',
      ],
    )
    assert.equal(grouped.flatItems.length, 24)

    // Nested meta strips redundant group prefix while preserving nested dir context
    const reviewProfile = files.find((f) => f.path === 'helmx/profiles/code-reviewer/profile.json')!
    assert.equal(skillFileGroupItemMeta(reviewProfile, 'helmx/profiles/'), 'code-reviewer/')
    const kitJson = files.find((f) => f.path === 'helmx/kit.json')!
    assert.equal(skillFileGroupItemMeta(kitJson, 'helmx/'), '')
    const pluginTs = files.find((f) => f.path === 'helmx/plugins/review-panel/client/components/DiffBadge.tsx')!
    assert.equal(skillFileGroupItemMeta(pluginTs, 'helmx/plugins/review-panel/'), 'client/components/')

    // Multi-token path keyword filter narrows to matching plugin TS/TSX sources
    const tsMatches = buildSkillFileGroups(files, 'review-panel .ts')
    assert.deepEqual(
      tsMatches.groups.map((g) => g.key),
      ['helmx/plugins/review-panel/'],
    )
    assert.deepEqual(
      tsMatches.flatItems.map((f) => f.path),
      [
        'helmx/plugins/review-panel/src/index.ts',
        'helmx/plugins/review-panel/src/rules.ts',
        'helmx/plugins/review-panel/client/App.tsx',
        'helmx/plugins/review-panel/client/components/DiffBadge.tsx',
      ],
    )

    assert.equal(filterSkillFileEntries(files, 'nonexistent-xyz').length, 0)
  })

  it('summarizes semantic reference counts (docs, workflows, companion kit)', { timeout: 60_000 }, () => {
    assert.deepEqual(summarizeSkillReferences(LARGE_KIT_REFERENCES), {
      totalCount: 23,
      referenceCount: 4, // references/overview.md, references/guides/security.md, scripts/lint.sh, NOTES.md
      workflowCount: 2, // workflows/pr-audit.js, workflows/release-check.js
      kitFileCount: 17, // helmx/kit.json + profiles + templates + plugins
      hasKit: true,
    })

    // Without helmx/kit.json, files under helmx/ are treated as ordinary reference files
    assert.deepEqual(summarizeSkillReferences(['helmx/notes.md', 'workflows/run.js']), {
      totalCount: 2,
      referenceCount: 1,
      workflowCount: 1,
      kitFileCount: 0,
      hasKit: false,
    })

    assert.deepEqual(summarizeSkillReferences([]), {
      totalCount: 0,
      referenceCount: 0,
      workflowCount: 0,
      kitFileCount: 0,
      hasKit: false,
    })
  })
})

describe('skill-kits-api & skill-center-model: defensive parsing and badge derivation', { timeout: 60_000 }, () => {
  it('parses valid GET /api/skills/kits responses (preserving unknown backend diff fields) and rejects malformed payloads', { timeout: 60_000 }, async () => {
    const parsed = parseSkillKitsResponse(
      {
        kits: [
          {
            skillId: 'review-suite',
            source: 'agents',
            version: '1.2.0',
            status: 'outdated',
            profiles: [{ id: 'code-reviewer', status: 'conflict', base: {}, local: {}, upstream: {} }],
            templates: [{ id: 'pr-checklist', status: 'clean_update' }],
            plugins: [{ id: 'review-panel', status: 'missing', resolvedSource: '/abs/path' }],
            extraFieldFromBackend: true,
          },
          {
            skillId: 'broken-kit',
            status: 'invalid_manifest',
            error: 'duplicate profile id',
            profiles: [],
            templates: [],
            plugins: [],
          },
        ],
      },
      enT,
    )

    assert.equal(parsed.kits.length, 2)
    assert.equal(parsed.kits[0]!.skillId, 'review-suite')
    assert.equal(parsed.kits[0]!.status, 'outdated')
    assert.deepEqual(parsed.kits[0]!.profiles, [{ id: 'code-reviewer', status: 'conflict' }])
    assert.equal(parsed.kits[1]!.status, 'invalid_manifest')
    assert.equal(parsed.kits[1]!.error, 'duplicate profile id')

    const byId = indexSkillKitsBySkillId(parsed.kits)
    assert.equal(byId.get('review-suite')?.version, '1.2.0')
    assert.equal(isSkillKitPendingSync(byId.get('review-suite')), true)
    assert.equal(isSkillKitPendingSync(byId.get('broken-kit')), false)

    // Malformed outputs fail explicitly at boundary
    assert.throws(() => parseSkillKitsResponse(null, enT), /core:skills\.kits_status/)
    assert.throws(() => parseSkillKitsResponse([], enT), /core:skills\.kits_status/)
    assert.throws(() => parseSkillKitsResponse({}, enT), /kits must be an array/)
    assert.throws(() => parseSkillKitsResponse({ kits: [{ skillId: '', status: 'outdated', profiles: [], templates: [], plugins: [] }] }, enT), /skillId/)
    assert.throws(() => parseSkillKitsResponse({ kits: [{ skillId: 'x', status: 'unknown', profiles: [], templates: [], plugins: [] }] }, enT), /status/)
    assert.throws(() => parseSkillKitsResponse({ kits: [{ skillId: 'x', status: 'outdated', source: 'weird', profiles: [], templates: [], plugins: [] }] }, enT), /source/)
    assert.throws(() => parseSkillKitsResponse({ kits: [{ skillId: 'x', status: 'outdated', profiles: 'bad', templates: [], plugins: [] }] }, enT), /profiles/)
    assert.throws(() => parseSkillKitsResponse({ kits: [{ skillId: 'x', status: 'outdated', profiles: [{ id: '', status: 'ok' }], templates: [], plugins: [] }] }, enT), /profiles\[0\]/)
    assert.throws(() => parseSkillKitsResponse({}, zhT), /core:skills\.kits_status 输出不合法/)

    // Transport forwards scope cleanly
    const calls: Array<{ nodeId?: string; cwd?: string } | undefined> = []
    const transport: SkillKitsTransport = {
      listKits: async (scope) => {
        calls.push(scope)
        return { kits: [] }
      },
    }
    await fetchSkillKits(undefined, enT, transport)
    await fetchSkillKits({ nodeId: 'gpu-1', cwd: '/srv/app' }, enT, transport)
    assert.deepEqual(calls, [undefined, { nodeId: 'gpu-1', cwd: '/srv/app' }])
  })

  it('derives restrained kit badges and exact assistant sync draft prompts in zh-CN and en', { timeout: 60_000 }, () => {
    assert.equal(getSkillKitBadge(false, undefined, zhT), null)
    assert.equal(getSkillKitBadge(true, undefined, zhT)?.label, '套件')
    assert.equal(getSkillKitBadge(true, undefined, zhT)?.tone, 'neutral')

    const outdated: SkillKitStatusSummary = {
      skillId: 'review-suite',
      status: 'outdated',
      profiles: [{ id: 'reviewer', status: 'clean_update' }],
      templates: [],
      plugins: [{ id: 'review-panel', status: 'missing' }],
    }
    const pendingZh = getSkillKitBadge(true, outdated, zhT)
    assert.equal(pendingZh?.label, '套件 · 待同步')
    assert.equal(pendingZh?.tone, 'accent')
    assert.equal(pendingZh?.needsSync, true)

    const invalid: SkillKitStatusSummary = {
      skillId: 'bad-kit',
      status: 'invalid_manifest',
      error: 'bad json',
      profiles: [],
      templates: [],
      plugins: [],
    }
    const invalidZh = getSkillKitBadge(true, invalid, zhT)
    assert.equal(invalidZh?.label, '套件 · 清单异常')
    assert.equal(invalidZh?.tone, 'warn')
    assert.equal(invalidZh?.icon, 'alert-triangle')
    assert.equal(invalidZh?.needsSync, false)

    assert.equal(
      buildSkillKitSyncDraft('review-suite', zhT),
      '/skill:review-suite 请检查并同步该技能携带的伴生角色、模板与插件依赖',
    )
    assert.ok(buildSkillKitSyncDraft('review-suite', enT).startsWith('/skill:review-suite '))
    assert.deepEqual(resolveSkillKitSyncTarget(), { kind: 'agent', profileId: 'assistant' })
  })
})

// ---------------------------------------------------------------------------
// 2. Happy DOM tests: Grouped Popover search/keyboard nav & SkillPreviewModal
// ---------------------------------------------------------------------------

describe('SkillReaderView grouped searchable file picker (DetailDrawer & SkillPreviewModal)', { timeout: 60_000 }, () => {
  afterEach(() => {
    for (const root of mountedRoots.splice(0)) {
      root.unmount()
    }
    resetStandbyDrafts()
    resetHappyDom()
  }, { timeout: 60_000 })

  it('filters 24 multi-directory files via Popover SearchBox and switches plugin TS source via keyboard nav', { timeout: 60_000 }, async () => {
    const skill = makeLargeKitSkill()
    const readCalls: Array<{ id: string; path?: string }> = []
    const filesContent: Record<string, string> = {
      '': '# PR Review Suite\n\nMain instructions.',
      'helmx/plugins/review-panel/src/index.ts': 'export function registerReviewPanel() { return "ok" }',
      'helmx/plugins/review-panel/src/rules.ts': 'export const REVIEW_RULES = ["strict-types"] as const',
      'helmx/plugins/review-panel/client/App.tsx': 'export function ReviewPanelApp() { return null }',
    }
    const readSkill = async (id: string, path?: string) => {
      readCalls.push({ id, path })
      return { text: filesContent[path ?? ''] ?? `// file: ${path ?? 'SKILL.md'}` }
    }

    const { host } = await mountWithStore(
      e(SkillDetailDrawer, {
        skill,
        open: true,
        inline: true,
        readSkill,
        onClose: () => {},
      }),
    )

    await waitForCondition(() => Boolean(host.querySelector('.skill-reader-doc')?.textContent?.includes('Main instructions.')))

    // Hygiene invariants: zero native <select>, zero <input type="search">, zero emoji
    assert.ok(host.querySelector('select') === null, 'must never render native <select>')
    assert.ok(host.querySelector('input[type="search"]') === null, 'must never render <input type="search">')
    assert.doesNotMatch(host.textContent ?? '', emojiRegex, 'drawer text must contain zero emoji')

    // Multi-dir 24-file skill uses grouped Popover trigger instead of flat Select
    assert.ok(host.querySelector('.skill-file-select') === null, 'large multi-dir skill must not render flat Select')
    const trigger = host.querySelector<HTMLButtonElement>('.skill-file-picker-trigger')
    assert.ok(trigger !== null, 'grouped file picker trigger must render')
    assert.ok(trigger.textContent?.includes('SKILL.md'))

    // Open grouped Popover
    await act(async () => {
      trigger.click()
    })

    const popover = host.querySelector<HTMLElement>('.skill-file-picker-popover')
    assert.ok(popover !== null, 'grouped Popover content must open')
    const groupHeaders = Array.from(popover.querySelectorAll('.skill-file-picker-group-label')).map((el) => el.textContent)
    assert.ok(groupHeaders.includes('SKILL.md'))
    assert.ok(groupHeaders.includes('references/'))
    assert.ok(groupHeaders.includes('workflows/'))
    assert.ok(groupHeaders.includes('helmx/profiles/'))
    assert.ok(groupHeaders.includes('helmx/templates/'))
    assert.ok(groupHeaders.includes('helmx/plugins/review-panel/'))
    assert.ok(groupHeaders.includes('helmx/plugins/metrics-card/'))

    // Search input is SearchBox(size="sm", type="text") — never type="search"
    const searchInput = popover.querySelector<HTMLInputElement>('.search-box.search-box-sm input')
    assert.ok(searchInput !== null, 'SearchBox(size="sm") input must render inside popover')
    assert.equal(searchInput.getAttribute('type'), 'text')

    // Filter down to review-panel TypeScript files
    await act(async () => {
      typeIntoControl(searchInput, 'review-panel src')
    })

    const filteredOptions = Array.from(popover.querySelectorAll<HTMLButtonElement>('[role="option"]'))
    assert.equal(filteredOptions.length, 2, 'must narrow to the 2 files under review-panel/src/')
    assert.equal(filteredOptions[0]!.getAttribute('data-file-path'), 'helmx/plugins/review-panel/src/index.ts')
    assert.equal(filteredOptions[1]!.getAttribute('data-file-path'), 'helmx/plugins/review-panel/src/rules.ts')
    assert.ok(popover.querySelector('.skill-file-picker-count')?.textContent === '2/24')

    // Keyboard navigation via useListKeyboardNav: ArrowDown to second option (rules.ts), then Enter to select
    await act(async () => {
      popover.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    })
    const activeAfterDown = popover.querySelector<HTMLButtonElement>('[role="option"][data-active="true"]')
    assert.ok(activeAfterDown !== null && activeAfterDown === filteredOptions[1], 'ArrowDown moves highlight to rules.ts')

    await act(async () => {
      popover.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    })

    await waitForCondition(() => Boolean(host.querySelector('.skill-reader-code')?.textContent?.includes('REVIEW_RULES')))
    assert.deepEqual(readCalls.at(-1), {
      id: 'review-suite',
      path: 'helmx/plugins/review-panel/src/rules.ts',
    })
    assert.ok(host.querySelector('.skill-file-picker-popover') === null, 'popover closes after Enter selection')
    assert.ok(host.querySelector('.skill-file-picker-trigger')?.textContent?.includes('rules.ts'))
  })

  it('works identically inside SkillPreviewModal for viewing embedded plugin TSX source', { timeout: 60_000 }, async () => {
    const skill = makeLargeKitSkill()
    const readTransport = {
      readFile: async (_id: string, path?: string) => ({
        text:
          path === 'helmx/plugins/review-panel/client/App.tsx'
            ? 'export function ReviewPanelApp() { return <div>Ready</div> }'
            : '# Preview Root',
      }),
    }

    const { host } = await mountWithStore(
      e(SkillPreviewModal, {
        skillId: 'review-suite',
        inline: true,
        onClose: () => {},
        readTransport,
      }),
      { skills: [skill] },
    )

    await waitForCondition(() => Boolean(host.querySelector('.skill-reader-doc')?.textContent?.includes('Preview Root')))

    const trigger = host.querySelector<HTMLButtonElement>('.skill-file-picker-trigger')
    assert.ok(trigger !== null, 'SkillPreviewModal renders grouped file picker for large skills')
    await act(async () => {
      trigger.click()
    })

    const searchInput = host.querySelector<HTMLInputElement>('.skill-file-picker-popover input')
    assert.ok(searchInput !== null)
    await act(async () => {
      typeIntoControl(searchInput, 'App.tsx')
    })

    const option = host.querySelector<HTMLButtonElement>('[role="option"][data-file-path="helmx/plugins/review-panel/client/App.tsx"]')
    assert.ok(option !== null, 'App.tsx must match search inside SkillPreviewModal')
    await act(async () => {
      option.click()
    })

    await waitForCondition(() => Boolean(host.querySelector('.skill-reader-code')?.textContent?.includes('ReviewPanelApp')))
    assert.ok(host.querySelector('.skill-file-picker-trigger')?.textContent?.includes('App.tsx'))
  })
})

// ---------------------------------------------------------------------------
// 3. Happy DOM tests: SkillCenter kits fetch, semantic badges, assistant sync
// ---------------------------------------------------------------------------

describe('SkillCenter companion kits, badges, non-blocking degradation and assistant sync handoff', { timeout: 60_000 }, () => {
  afterEach(() => {
    for (const root of mountedRoots.splice(0)) {
      root.unmount()
    }
    resetStandbyDrafts()
    resetHappyDom()
  }, { timeout: 60_000 })

  it('fetches builtin:skill-kits.status, renders semantic counts & kit badges, and prefills assistant standby draft without auto-sending', { timeout: 60_000 }, async () => {
    const outdatedSkill = makeLargeKitSkill('review-suite')
    const uninstalledSkill = makeSkill({
      id: 'release-kit',
      name: '发布套件',
      description: '全新伴生套件',
      references: ['helmx/kit.json', 'helmx/profiles/release-bot/profile.json', 'helmx/profiles/release-bot/SYSTEM.md'],
      source: 'agents',
    })
    const upToDateSkill = makeSkill({
      id: 'synced-kit',
      name: '已同步套件',
      description: '已就绪',
      references: ['helmx/kit.json', 'helmx/templates/templates.json'],
    })
    const invalidKitSkill = makeSkill({
      id: 'broken-kit',
      name: '异常清单套件',
      description: '清单损坏',
      references: ['helmx/kit.json'],
    })
    const plainSkill = makeSkill({
      id: 'plain-docs',
      name: '普通文档技能',
      description: '无伴生套件',
      references: ['references/a.md', 'references/b.md'],
    })

    const originalFetch = globalThis.fetch
    const fetchLog: Array<{ method: string; url: string }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = String(init?.method ?? 'GET').toUpperCase()
      fetchLog.push({ method, url })
      const parsed = new URL(url, 'http://localhost')
      if (method === 'POST' && parsed.pathname === '/api/actions/builtin%3Askill-kits/status') {
        return new Response(
          JSON.stringify({
            kits: [
              {
                skillId: 'review-suite',
                source: 'agents',
                version: '1.1.0',
                status: 'outdated',
                profiles: [{ id: 'code-reviewer', status: 'clean_update' }],
                templates: [{ id: 'pr-checklist', status: 'up_to_date' }],
                plugins: [{ id: 'review-panel', status: 'missing' }],
              },
              {
                skillId: 'release-kit',
                source: 'agents',
                status: 'uninstalled',
                profiles: [{ id: 'release-bot', status: 'uninstalled' }],
                templates: [],
                plugins: [],
              },
              {
                skillId: 'synced-kit',
                status: 'up_to_date',
                profiles: [],
                templates: [{ id: 't1', status: 'up_to_date' }],
                plugins: [],
              },
              {
                skillId: 'broken-kit',
                status: 'invalid_manifest',
                error: 'kit_manifest_invalid: bad schemaVersion',
                profiles: [],
                templates: [],
                plugins: [],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (method === 'GET' && parsed.pathname.startsWith('/api/skills/')) {
        return new Response(JSON.stringify({ text: '# Review Suite\n\nBody.' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ error: { code: 'not_found', message: `unexpected ${method} ${url}` } }), {
        status: 404,
      })
    }) as typeof fetch

    try {
      const { store, host } = await mountWithStore(
        e(SkillCenter, { inlineDrawer: true }),
        {
          locale: 'zh-CN',
          skills: [outdatedSkill, uninstalledSkill, upToDateSkill, invalidKitSkill, plainSkill],
          primaryTarget: { kind: 'skills' },
        },
      )

      await waitForCondition(() =>
        Boolean(host.querySelector('[data-skill-id="review-suite"] [data-kit-status="outdated"]')),
      )

      // 1. Verify the plugin action was called and zero diagnostics banner shown on success
      assert.ok(fetchLog.some((entry) => entry.method === 'POST' && entry.url === '/api/actions/builtin%3Askill-kits/status'))
      assert.ok(host.querySelector('.skill-kits-diagnostics') === null)
      assert.doesNotMatch(host.textContent ?? '', emojiRegex, 'SkillCenter must contain zero emoji')

      // 2. Verify semantic counts & kit badges on every card
      const reviewCard = host.querySelector<HTMLElement>('[data-skill-id="review-suite"]')
      assert.ok(reviewCard !== null)
      assert.ok(reviewCard.textContent?.includes('套件 · 待同步'), 'outdated kit card shows 套件 · 待同步')
      assert.ok(reviewCard.textContent?.includes('2 工作流'), 'workflow count rendered semantically')
      assert.ok(
        reviewCard.querySelector('[aria-label="4 个参考文件"]') !== null,
        'reference count excludes workflows and helmx/ kit files (4 docs, not 23)',
      )

      const releaseCard = host.querySelector<HTMLElement>('[data-skill-id="release-kit"]')
      assert.ok(releaseCard !== null)
      assert.ok(releaseCard.textContent?.includes('套件 · 待同步'), 'uninstalled kit card shows 套件 · 待同步')
      assert.ok(releaseCard.querySelector('[aria-label*="参考文件"]') === null, 'kit-only skill omits reference count badge')

      const syncedCard = host.querySelector<HTMLElement>('[data-skill-id="synced-kit"]')
      assert.ok(syncedCard !== null)
      const syncedBadge = syncedCard.querySelector<HTMLElement>('[data-kit-status="up_to_date"]')
      assert.ok(syncedBadge !== null && syncedBadge.textContent === '套件', 'up_to_date kit shows calm 套件 badge')

      const brokenCard = host.querySelector<HTMLElement>('[data-skill-id="broken-kit"]')
      assert.ok(brokenCard !== null)
      const invalidBadge = brokenCard.querySelector<HTMLElement>('[data-kit-status="invalid_manifest"]')
      assert.ok(invalidBadge !== null && invalidBadge.classList.contains('badge-warn'), 'invalid_manifest shows warning badge')
      assert.ok(invalidBadge.textContent?.includes('套件 · 清单异常'))

      const plainCard = host.querySelector<HTMLElement>('[data-skill-id="plain-docs"]')
      assert.ok(plainCard !== null)
      assert.ok(plainCard.querySelector('[data-kit-status]') === null, 'plain skill renders no kit badge')
      assert.ok(plainCard.querySelector('[aria-label="2 个参考文件"]') !== null)

      // 3. Open broken-kit drawer: shows invalid_manifest warning, omits sync button
      await act(async () => {
        brokenCard.click()
      })
      await act(async () => {
        await flushMacrotask()
      })
      assert.ok(host.querySelector('.skill-drawer-kit-warning')?.textContent?.includes('bad schemaVersion'))
      assert.ok(host.querySelector('.skill-drawer-kit-sync-btn') === null, 'invalid_manifest must not offer sync button')

      // 4. Open synced-kit drawer: omits sync button
      await act(async () => {
        syncedCard.click()
      })
      await act(async () => {
        await flushMacrotask()
      })
      assert.ok(host.querySelector('.skill-drawer-kit-sync-btn') === null, 'up_to_date kit must not offer sync button')

      // 5. Open outdated review-suite drawer -> click「交由助手同步」
      await act(async () => {
        reviewCard.click()
      })
      await act(async () => {
        await flushMacrotask()
      })
      const syncBtn = host.querySelector<HTMLButtonElement>('.skill-drawer-kit-sync-btn')
      assert.ok(syncBtn !== null, 'outdated kit drawer must render sync button')
      assert.ok(syncBtn.textContent?.includes('交由助手同步'))
      assert.ok(!syncBtn.classList.contains('btn-primary'), 'sync button must stay secondary, never primary')

      await act(async () => {
        syncBtn.click()
      })

      // Verify unique Hash navigation target -> #/a/assistant
      const nextTarget = store.getPrimaryTarget()
      assert.deepEqual(nextTarget, { kind: 'agent', profileId: 'assistant' })
      assert.equal(
        formatLocationHash({ primaryTarget: nextTarget, rightFrame: null, activeModal: null }),
        '#/a/assistant',
      )

      // Verify draft is prefilled accurately in standby store AND NOT auto-submitted
      const assistantDraftKey = standbyDraftKey({ panel: 'primary', profileId: 'assistant' })
      const draft = getStandbyDraft(assistantDraftKey)
      assert.equal(
        draft.text,
        '/skill:review-suite 请检查并同步该技能携带的伴生角色、模板与插件依赖',
      )
      assert.equal(draft.sending, false, 'must never auto-send standby draft')
      assert.equal(draft.conversationId, undefined, 'must never auto-create conversation')
      assert.equal(
        fetchLog.filter((entry) => entry.method !== 'GET' && entry.url !== '/api/actions/builtin%3Askill-kits/status').length,
        0,
        'clicking sync must issue zero mutation requests (the read-only status action is the only POST)',
      )

      // Verify AgentStandbyPane actually displays the prefilled draft in its composer textarea
      const standbyMounted = await mountWithStore(
        e(AgentStandbyPane, { profileId: 'assistant' }),
        {
          locale: 'zh-CN',
          primaryTarget: { kind: 'agent', profileId: 'assistant' },
          profiles: [makeAssistantProfile()],
        },
      )
      const textarea = standbyMounted.host.querySelector<HTMLTextAreaElement>('textarea.composer-textarea')
      assert.ok(textarea !== null, 'AgentStandbyPane composer textarea must render')
      assert.equal(
        textarea.value,
        '/skill:review-suite 请检查并同步该技能携带的伴生角色、模板与插件依赖',
      )
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('degrades non-blockingly when builtin:skill-kits.status fails and recovers on Retry', { timeout: 60_000 }, async () => {
    const kitSkill = makeLargeKitSkill('review-suite')
    let shouldFail = true
    const transport: SkillKitsTransport = {
      listKits: async () => {
        if (shouldFail) {
          throw new Error('HTTP 503 kits temporarily unavailable')
        }
        return {
          kits: [
            {
              skillId: 'review-suite',
              status: 'uninstalled',
              profiles: [{ id: 'code-reviewer', status: 'uninstalled' }],
              templates: [],
              plugins: [],
            },
          ],
        }
      },
    }

    const { host } = await mountWithStore(
      e(SkillCenter, { inlineDrawer: true, kitsTransport: transport }),
      {
        locale: 'en',
        skills: [kitSkill],
        primaryTarget: { kind: 'skills' },
      },
    )

    await waitForCondition(() => host.querySelector('.skill-kits-diagnostics') !== null)

    // Catalog stays fully browsable and card still renders fallback neutral Kit badge from helmx/kit.json
    const card = host.querySelector<HTMLElement>('[data-skill-id="review-suite"]')
    assert.ok(card !== null, 'skill card remains browsable when kits fetch fails')
    const fallbackBadge = card.querySelector<HTMLElement>('[data-kit-status="manifest"]')
    assert.ok(fallbackBadge !== null && fallbackBadge.textContent === 'Kit')
    assert.ok(
      host.querySelector('.skill-kits-diagnostics')?.textContent?.includes('HTTP 503 kits temporarily unavailable'),
    )

    // Click Retry after service recovers -> warning disappears and badge upgrades to pending sync
    shouldFail = false
    const retryBtn = host.querySelector<HTMLButtonElement>('.skill-kits-diagnostics button')
    assert.ok(retryBtn !== null)
    await act(async () => {
      retryBtn.click()
    })

    await waitForCondition(() => host.querySelector('.skill-kits-diagnostics') === null)
    const syncedBadge = card.querySelector<HTMLElement>('[data-kit-status="uninstalled"]')
    assert.ok(syncedBadge !== null && syncedBadge.textContent?.includes('Kit · Sync pending'))
  })

  it('forwards nodeId scope to builtin:skill-kits.status when viewing a remote node in SkillCenter', { timeout: 60_000 }, async () => {
    const nodeSkill = makeSkill({
      id: 'remote-kit',
      name: 'Remote Kit',
      source: 'node',
      references: ['helmx/kit.json', 'helmx/profiles/remote-reviewer/SYSTEM.md'],
    })
    const originalFetch = globalThis.fetch
    const seenKitCalls: Array<{ url: string; body: unknown }> = []
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const parsed = new URL(url, 'http://localhost')
      if (parsed.pathname === '/api/skills/scoped/catalog') {
        return new Response(
          JSON.stringify({ nodeId: 'code2', skills: [nodeSkill], shadowedNodeSkillIds: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (parsed.pathname === '/api/actions/builtin%3Askill-kits/status') {
        seenKitCalls.push({ url: `${parsed.pathname}${parsed.search}`, body: JSON.parse(String(init?.body ?? 'null')) })
        return new Response(
          JSON.stringify({
            kits: [
              {
                skillId: 'remote-kit',
                source: 'node',
                status: 'uninstalled',
                profiles: [{ id: 'remote-reviewer', status: 'uninstalled' }],
                templates: [],
                plugins: [],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ error: { code: 'not_found', message: `unexpected ${url}` } }), { status: 404 })
    }) as typeof fetch

    try {
      const { host } = await mountWithStore(
        e(SkillCenter, { inlineDrawer: true }),
        {
          locale: 'en',
          primaryTarget: { kind: 'skills', nodeId: 'code2' },
          nodes: [
            { id: 'local', kind: 'local', online: true, hostname: 'hub', platform: 'linux' },
            { id: 'code2', kind: 'byom', online: true, hostname: 'code2', platform: 'linux' },
          ],
        },
      )

      await waitForCondition(() =>
        Boolean(host.querySelector('[data-skill-id="remote-kit"] [data-kit-status="uninstalled"]')),
      )
      assert.deepEqual(seenKitCalls, [
        { url: '/api/actions/builtin%3Askill-kits/status', body: { input: { nodeId: 'code2' } } },
      ])
      assert.ok(host.querySelector('[data-skill-id="remote-kit"]')?.textContent?.includes('Kit · Sync pending'))
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('never calls the kit action and shows no kit diagnostics while builtin:skill-kits is disabled (no phantom UI)', { timeout: 60_000 }, async () => {
    const kitSkill = makeLargeKitSkill('review-suite')
    const originalFetch = globalThis.fetch
    const calls: string[] = []
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input))
      return new Response(JSON.stringify({ error: { code: 'not_found', message: 'unexpected' } }), { status: 404 })
    }) as typeof fetch
    try {
      const { host } = await mountWithStore(
        e(SkillCenter, {
          inlineDrawer: true,
          kitsTransport: {
            listKits: async () => {
              calls.push('injected-transport')
              return { kits: [] }
            },
          },
        }),
        {
          locale: 'en',
          skills: [kitSkill],
          primaryTarget: { kind: 'skills' },
          plugins: [skillKitsPlugin(false)],
        },
      )
      await flushMicrotasks()
      await new Promise((resolve) => setTimeout(resolve, 20))
      assert.deepEqual(calls, [], 'no kit request may be issued while the plugin is disabled')
      assert.ok(host.querySelector('.skill-kits-diagnostics') === null, 'no diagnostics without the plugin')
      // Cards still render the neutral fallback Kit badge derived from helmx/kit.json on disk.
      const card = host.querySelector<HTMLElement>('[data-skill-id="review-suite"]')
      assert.ok(card !== null)
      const fallbackBadge = card.querySelector<HTMLElement>('[data-kit-status="manifest"]')
      assert.ok(fallbackBadge !== null && fallbackBadge.textContent === 'Kit')
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it('renders English sync CTA & neutral SkillCard SSR without kitStatus', { timeout: 60_000 }, async () => {
    const kitSkill = makeLargeKitSkill('review-suite')
    const { host } = await mountWithStore(
      e(SkillCard, {
        skill: kitSkill,
        selected: false,
        onSelect: () => {},
      }),
      { locale: 'en' },
    )
    assert.ok(host.textContent?.includes('Kit'))
    assert.ok(host.textContent?.includes('2 workflows'))
    assert.ok(host.querySelector('[aria-label="4 reference files"]') !== null)
    assert.doesNotMatch(host.textContent ?? '', emojiRegex)
  })
})
