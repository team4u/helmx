/**
 * Comprehensive unit & integration tests for companion Skill Kits (`helmx/kit.json`):
 * - Manifest boundary validation, path containment inside `helmx/`, duplicate asset IDs,
 *   forbidden profile fields, `assistant` lock, symlink escape defense, and single-kit isolation;
 * - `<dataDir>/kits-state.json` corruption detection (`500 config_corrupt`) & baseline lifecycle;
 * - Five-state reconciliation (`uninstalled`, `unmanaged_collision`, `deleted_locally`,
 *   `up_to_date`, `local_ahead`, `clean_update`, `conflict` with `{ base, local, upstream }`,
 *   `owned_by_other_kit`), L1.5 `tier/*` + `missingTier`, L2/L3 preservation, zero false conflicts
 *   on Web save round-trips, and embedded plugin `contentChanged` / `source_changed`;
 * - Remote node kits returning `remote_plugin_path_unsupported` honestly for embedded `path` plugins;
 * - `exportKit` sanitization, three plugin modes (`bundle` / `source` / `reference`), 4-stage doctor
 *   verification, two-tier secret gate (`SecretStash` hard red line + heuristic suspected gate),
 *   and 4 MiB total UTF-8 size limit;
 * - End-to-end `KernelRuntime` HTTP + `core:skills.kits_*` + `local-human-governance` auth guard.
 */
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import {
  HelmxError,
  SKILL_KIT_EXPORT_MAX_BYTES,
  type ModelTierSpec,
  type PluginBuildProvider,
  type PluginDoctorReport,
  type PluginPackageRecord,
  type PluginSummary,
  type SkillSummary,
} from '@helmx/protocol'
import { handleApi } from '../src/http/routes.js'
import { KernelRuntime } from '../src/runtime/index.js'
import { createPlatform } from '@helmx/platform'
import {
  KitSyncService,
  SecretStash,
  SkillService,
  type KitScopedSkillsPort,
  type StandalonePluginBundleOptions,
  type StandalonePluginBundleResult,
} from '../src/services/index.js'
import { ProfileService, TemplateService } from '@helmx/platform'
import { cleanupDir, makeFauxModels, makeTempDir } from './helpers.js'
import { createEnvFabric } from '@helmx/envfabric'

async function writeText(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  await writeFile(filePath, content, 'utf8')
}

async function writeSkillBundle(
  skillsRoot: string,
  skillId: string,
  files: Record<string, string>,
): Promise<string> {
  const dir = join(skillsRoot, skillId)
  await mkdir(dir, { recursive: true })
  if (!Object.hasOwn(files, 'SKILL.md')) {
    await writeText(
      join(dir, 'SKILL.md'),
      `---\nname: ${skillId}\ndescription: Test skill ${skillId}\n---\n# ${skillId}\n`,
    )
  }
  for (const [rel, content] of Object.entries(files)) {
    await writeText(join(dir, rel), content)
  }
  return dir
}

async function assertHelmxError(
  fn: () => Promise<unknown>,
  expectedCode: string,
  expectedStatus: number,
): Promise<HelmxError> {
  let caught: unknown
  try {
    await fn()
  } catch (err) {
    caught = err
  }
  assert.ok(
    caught instanceof HelmxError,
    `expected HelmxError(${expectedCode}/${expectedStatus}), got ${String(caught)}`,
  )
  assert.equal(caught.code, expectedCode, `unexpected HelmxError code: ${caught.message}`)
  assert.equal(caught.status, expectedStatus, `unexpected HTTP status: ${caught.message}`)
  return caught
}

let root: string

before(async () => {
  root = await makeTempDir('helmx-kit-sync-')
}, { timeout: 60_000 })

after(async () => {
  await cleanupDir(root)
}, { timeout: 60_000 })

describe('KitSyncService manifest boundaries, symlink escape defense, and isolation', { timeout: 60_000 }, () => {
  it('validates helmx/kit.json boundaries, rejects escapes/forbidden fields/duplicates, and isolates broken kits', { timeout: 60_000 }, async () => {
    const dataDir = join(root, 'manifest-bounds')
    const extRoot = join(root, 'manifest-bounds-agents')
    const outsideDir = join(root, 'manifest-bounds-outside')
    await mkdir(outsideDir, { recursive: true })
    await writeText(join(outsideDir, 'profile.json'), JSON.stringify({ name: 'Escaped' }))
    await writeText(join(outsideDir, 'SYSTEM.md'), '# Escaped\n')
    await writeText(join(outsideDir, 'secret.txt'), 'outside-secret\n')

    const skills = new SkillService(dataDir, { externalRoots: [extRoot] })
    const profiles = new ProfileService(dataDir)
    const templates = new TemplateService(dataDir)
    const stash = new SecretStash()

    // 1. Valid sibling kit (must survive even when 9 broken kits coexist alongside it).
    await writeSkillBundle(extRoot, 'kit-valid', {
      'helmx/kit.json': JSON.stringify({
        schemaVersion: 1,
        version: '1.2.0',
        profiles: [{ id: 'reviewer', path: 'helmx/profiles/reviewer' }],
        templates: 'helmx/templates/templates.json',
        plugins: [{ id: 'review-ui', path: 'helmx/plugins/review-ui' }],
      }),
      'helmx/profiles/reviewer/profile.json': JSON.stringify({
        name: 'Reviewer',
        tags: ['code'],
        model: 'tier/reviewer',
        modelHint: 'openai/gpt-5',
      }),
      'helmx/profiles/reviewer/SYSTEM.md': '# Reviewer\n',
      'helmx/templates/templates.json': JSON.stringify({
        templates: [{ id: 'triage', label: 'Triage', prompt: 'Triage {{issue}}' }],
      }),
      'helmx/plugins/review-ui/plugin.json': JSON.stringify({ id: 'review-ui', main: 'index.mjs' }),
      'helmx/plugins/review-ui/index.mjs': 'export default { id: "review-ui", definePlugin() {} }\n',
    })

    // 2. Path traversal outside helmx/
    await writeSkillBundle(extRoot, 'kit-bad-traversal', {
      'helmx/kit.json': JSON.stringify({
        schemaVersion: 1,
        profiles: [{ id: 'p1', path: '../escape' }],
      }),
    })

    // 3. Path outside helmx/ subtree (safe relative path, but not under helmx/)
    await writeSkillBundle(extRoot, 'kit-bad-outside-helmx', {
      'helmx/kit.json': JSON.stringify({
        schemaVersion: 1,
        templates: 'references/templates.json',
      }),
    })

    // 4. Forbidden fields in companion profile.json (`nodeId`, `cwd`, `managedByPlugin`, `system`)
    for (const field of ['nodeId', 'cwd', 'managedByPlugin', 'system'] as const) {
      await writeSkillBundle(extRoot, `kit-forbidden-${field}`, {
        'helmx/kit.json': JSON.stringify({
          schemaVersion: 1,
          profiles: [{ id: 'bad-prof', path: 'helmx/profiles/bad-prof' }],
        }),
        'helmx/profiles/bad-prof/profile.json': JSON.stringify({
          name: 'Bad',
          [field]: 'forbidden-val',
        }),
        'helmx/profiles/bad-prof/SYSTEM.md': '# Body\n',
      })
    }

    // 5. Reserved default profile 'assistant'
    await writeSkillBundle(extRoot, 'kit-assistant-target', {
      'helmx/kit.json': JSON.stringify({
        schemaVersion: 1,
        profiles: [{ id: 'assistant', path: 'helmx/profiles/assistant' }],
      }),
    })

    // 6. Duplicate asset IDs (profile, plugin, template) -> 400 kit_duplicate_asset_id
    await writeSkillBundle(extRoot, 'kit-dup-profile', {
      'helmx/kit.json': JSON.stringify({
        schemaVersion: 1,
        profiles: [
          { id: 'dup-p', path: 'helmx/profiles/a' },
          { id: 'dup-p', path: 'helmx/profiles/b' },
        ],
      }),
    })
    await writeSkillBundle(extRoot, 'kit-dup-plugin', {
      'helmx/kit.json': JSON.stringify({
        schemaVersion: 1,
        plugins: [
          { id: 'dup-plug', source: 'npm:pkg-a' },
          { id: 'dup-plug', source: 'npm:pkg-b' },
        ],
      }),
    })
    await writeSkillBundle(extRoot, 'kit-dup-template', {
      'helmx/kit.json': JSON.stringify({
        schemaVersion: 1,
        templates: 'helmx/templates/templates.json',
      }),
      'helmx/templates/templates.json': JSON.stringify({
        templates: [
          { id: 'dup-t', label: 'One', prompt: 'One' },
          { id: 'dup-t', label: 'Two', prompt: 'Two' },
        ],
      }),
    })

    // 7. Reserved plugin namespace, colon/hyphen-prefixed invalid external plugin IDs, & local path in remote source
    await writeSkillBundle(extRoot, 'kit-bad-plugin-ns', {
      'helmx/kit.json': JSON.stringify({
        schemaVersion: 1,
        plugins: [{ id: 'builtin:memory', source: 'npm:spoof' }],
      }),
    })
    await writeSkillBundle(extRoot, 'kit-bad-plugin-colon', {
      'helmx/kit.json': JSON.stringify({
        schemaVersion: 1,
        plugins: [{ id: 'vendor:plug', source: 'npm:vendor-plug' }],
      }),
    })
    await writeSkillBundle(extRoot, 'kit-bad-plugin-dash', {
      'helmx/kit.json': JSON.stringify({
        schemaVersion: 1,
        plugins: [{ id: '-bad-plug', source: 'npm:bad-plug' }],
      }),
    })
    await writeSkillBundle(extRoot, 'kit-bad-plugin-source', {
      'helmx/kit.json': JSON.stringify({
        schemaVersion: 1,
        plugins: [{ id: 'my-plug', source: './local-escape' }],
      }),
    })

    // 8. Symlink profile dir & symlink inside embedded plugin dir & symlinked helmx/
    const symProfileDir = await writeSkillBundle(extRoot, 'kit-sym-profile', {
      'helmx/kit.json': JSON.stringify({
        schemaVersion: 1,
        profiles: [{ id: 'sym-p', path: 'helmx/profiles/sym-p' }],
      }),
    })
    await mkdir(join(symProfileDir, 'helmx', 'profiles'), { recursive: true })
    await symlink(outsideDir, join(symProfileDir, 'helmx', 'profiles', 'sym-p'))

    const symPluginDir = await writeSkillBundle(extRoot, 'kit-sym-plugin-file', {
      'helmx/kit.json': JSON.stringify({
        schemaVersion: 1,
        plugins: [{ id: 'sym-plug', path: 'helmx/plugins/sym-plug' }],
      }),
      'helmx/plugins/sym-plug/plugin.json': JSON.stringify({ id: 'sym-plug', main: 'index.mjs' }),
    })
    await symlink(join(outsideDir, 'secret.txt'), join(symPluginDir, 'helmx', 'plugins', 'sym-plug', 'leak.txt'))

    const symHelmxDir = await writeSkillBundle(extRoot, 'kit-sym-helmx', {})
    await symlink(outsideDir, join(symHelmxDir, 'helmx'))

    const kitSync = new KitSyncService({
      dataDir,
      externalSkillRoots: [extRoot],
      skills,
      profiles,
      templates,
      stash,
      listPlugins: () => [],
    })

    const res = await kitSync.listStatus()
    const byId = new Map(res.kits.map((k) => [k.skillId, k]))

    // Valid kit succeeded cleanly despite all broken sibling kits.
    const valid = byId.get('kit-valid')
    assert.ok(valid)
    assert.equal(valid.status, 'uninstalled')
    assert.equal(valid.version, '1.2.0')
    assert.equal(valid.profiles[0]?.id, 'reviewer')
    assert.equal(valid.profiles[0]?.missingTier, 'reviewer')
    assert.equal(valid.profiles[0]?.modelHint, 'openai/gpt-5')
    assert.equal(valid.templates[0]?.id, 'triage')
    assert.equal(valid.plugins[0]?.id, 'review-ui')
    assert.equal(valid.plugins[0]?.status, 'missing')
    assert.ok(valid.plugins[0]?.resolvedPath?.endsWith('review-ui'))

    // Every invalid kit is isolated with exact error codes.
    assert.equal(byId.get('kit-bad-traversal')?.status, 'invalid_manifest')
    assert.equal(byId.get('kit-bad-traversal')?.errorCode, 'kit_manifest_invalid')
    assert.equal(byId.get('kit-bad-outside-helmx')?.errorCode, 'kit_manifest_invalid')
    assert.equal(byId.get('kit-assistant-target')?.errorCode, 'kit_manifest_invalid')
    assert.equal(byId.get('kit-bad-plugin-ns')?.errorCode, 'kit_manifest_invalid')
    assert.equal(byId.get('kit-bad-plugin-colon')?.errorCode, 'kit_manifest_invalid')
    assert.equal(byId.get('kit-bad-plugin-dash')?.errorCode, 'kit_manifest_invalid')
    assert.equal(byId.get('kit-bad-plugin-source')?.errorCode, 'kit_manifest_invalid')
    for (const field of ['nodeId', 'cwd', 'managedByPlugin', 'system']) {
      assert.equal(byId.get(`kit-forbidden-${field}`)?.status, 'invalid_manifest')
      assert.equal(byId.get(`kit-forbidden-${field}`)?.errorCode, 'kit_manifest_invalid')
    }
    for (const dupId of ['kit-dup-profile', 'kit-dup-plugin', 'kit-dup-template']) {
      assert.equal(byId.get(dupId)?.status, 'invalid_manifest')
      assert.equal(byId.get(dupId)?.errorCode, 'kit_duplicate_asset_id')
    }
    for (const symId of ['kit-sym-profile', 'kit-sym-plugin-file', 'kit-sym-helmx']) {
      assert.equal(byId.get(symId)?.status, 'invalid_manifest')
      assert.equal(byId.get(symId)?.errorCode, 'skill_path_escape')
    }

    // Calling recordKit directly on broken kits surfaces exact HTTP status codes (400 / 403).
    await assertHelmxError(() => kitSync.recordKit({ id: 'kit-dup-profile' }), 'kit_duplicate_asset_id', 400)
    await assertHelmxError(() => kitSync.recordKit({ id: 'kit-forbidden-nodeId' }), 'kit_manifest_invalid', 400)
    await assertHelmxError(() => kitSync.recordKit({ id: 'kit-sym-profile' }), 'skill_path_escape', 403)
  })

  it('rejects corrupt kits-state.json explicitly with 500 config_corrupt without silent reset', { timeout: 60_000 }, async () => {
    const dataDir = join(root, 'corrupt-state')
    await mkdir(dataDir, { recursive: true })
    const skills = new SkillService(dataDir)
    const profiles = new ProfileService(dataDir)
    const templates = new TemplateService(dataDir)
    const stash = new SecretStash()
    const kitSync = new KitSyncService({
      dataDir,
      skills,
      profiles,
      templates,
      stash,
      listPlugins: () => [],
    })

    // Invalid JSON
    await writeFile(join(dataDir, 'kits-state.json'), '{not-json', 'utf8')
    await assertHelmxError(() => kitSync.listStatus(), 'config_corrupt', 500)

    // Wrong schemaVersion
    await writeFile(join(dataDir, 'kits-state.json'), JSON.stringify({ schemaVersion: 2, kits: {} }), 'utf8')
    await assertHelmxError(() => kitSync.listStatus(), 'config_corrupt', 500)

    // Corrupt nested profile record (missing baseDigest)
    await writeFile(
      join(dataDir, 'kits-state.json'),
      JSON.stringify({
        schemaVersion: 1,
        kits: {
          demo: {
            skillId: 'demo',
            syncedAt: 123,
            profiles: { p1: { base: { id: 'p1', system: 'hi' } } },
            templates: {},
            plugins: {},
          },
        },
      }),
      'utf8',
    )
    await assertHelmxError(() => kitSync.listStatus(), 'config_corrupt', 500)
    await assertHelmxError(() => kitSync.recordKit({ id: 'demo', remove: true }), 'config_corrupt', 500)
  })
})

describe('KitSyncService 5-state reconciliation, L2/L3 protection, and cross-kit ownership', { timeout: 60_000 }, () => {
  it('handles full sync lifecycle, L2/L3 preservation, zero Web false conflicts, deleted_locally anti-resurrection, conflicts, and owned_by_other_kit', { timeout: 60_000 }, async () => {
    const dataDir = join(root, 'reconcile')
    const extRoot = join(root, 'reconcile-agents')
    const skills = new SkillService(dataDir, { externalRoots: [extRoot] })
    const profiles = new ProfileService(dataDir)
    const templates = new TemplateService(dataDir)
    const stash = new SecretStash()

    let pluginsSnapshot: PluginSummary[] = []
    const registeredTiers: Record<string, ModelTierSpec> = {
      fast: { model: 'faux/fast-1' },
      pro: { model: 'faux/pro-1' },
    }
    let disabledModels = new Set<string>()

    const kitDir = await writeSkillBundle(extRoot, 'kit-alpha', {
      'helmx/kit.json': JSON.stringify({
        schemaVersion: 1,
        version: '1.0.0',
        profiles: [
          { id: 'reviewer', path: 'helmx/profiles/reviewer' },
          { id: 'architect', path: 'helmx/profiles/architect' },
        ],
        templates: 'helmx/templates/templates.json',
        plugins: [
          { id: 'panel-a', path: 'helmx/plugins/panel-a' },
          { id: 'ext-b', source: 'npm:ext-b@^1.0.0' },
        ],
      }),
      'helmx/profiles/reviewer/profile.json': JSON.stringify({
        name: 'Code Reviewer',
        model: 'tier/fast',
        thinkingLevel: 'low',
        starters: [{ label: 'Audit', prompt: 'Audit diff', pinToEmpty: true }],
      }),
      'helmx/profiles/reviewer/SYSTEM.md': '# Reviewer v1\nFocus on correctness.\n',
      'helmx/profiles/architect/profile.json': JSON.stringify({
        name: 'Architect',
        model: 'tier/fast',
      }),
      'helmx/profiles/architect/SYSTEM.md': '# Architect v1\nDesign cleanly.\n',
      'helmx/templates/templates.json': JSON.stringify({
        templates: [
          { id: 'tpl-review', label: 'PR Review', prompt: 'Review PR v1', model: 'tier/fast', modelScope: 'nextTurn' },
          { id: 'tpl-notes', label: 'Notes', prompt: 'Summarize notes v1' },
        ],
      }),
      'helmx/plugins/panel-a/plugin.json': JSON.stringify({ id: 'panel-a', main: 'index.mjs' }),
      'helmx/plugins/panel-a/index.mjs': 'export default { id: "panel-a", version: "1", definePlugin() {} }\n',
    })

    // Pre-existing unmanaged template collision before first sync
    await templates.save('tpl-notes', { label: 'My Local Notes', prompt: 'My custom prompt' })

    const kitSync = new KitSyncService({
      dataDir,
      externalSkillRoots: [extRoot],
      skills,
      profiles,
      templates,
      stash,
      listPlugins: () => pluginsSnapshot,
      getRegisteredTiers: () => registeredTiers,
      isModelDisabled: (p, m) => disabledModels.has(`${p}/${m}`),
    })

    // Step 1: initial uninstalled state
    const initial = await kitSync.listStatus()
    assert.equal(initial.kits.length, 1)
    assert.equal(initial.kits[0]?.status, 'uninstalled')
    assert.equal(initial.kits[0]?.profiles.find((p) => p.id === 'reviewer')?.status, 'uninstalled')
    assert.equal(initial.kits[0]?.templates.find((t) => t.id === 'tpl-notes')?.status, 'unmanaged_collision')
    assert.equal(initial.kits[0]?.plugins.find((p) => p.id === 'panel-a')?.status, 'missing')

    // Simulate installing all assets + plugins locally and recording baseline
    await profiles.save({
      id: 'reviewer',
      name: 'Code Reviewer',
      model: 'tier/fast',
      thinkingLevel: 'low',
      starters: [{ label: 'Audit', prompt: 'Audit diff' }],
      system: '# Reviewer v1\nFocus on correctness.\n',
    })
    await profiles.save({
      id: 'architect',
      name: 'Architect',
      model: 'tier/fast',
      system: '# Architect v1\nDesign cleanly.\n',
    })
    await templates.save('tpl-review', {
      label: 'PR Review',
      prompt: 'Review PR v1',
      model: 'tier/fast',
      modelScope: 'nextTurn',
    })
    await templates.save('tpl-notes', { label: 'Notes', prompt: 'Summarize notes v1' })
    pluginsSnapshot = [
      { id: 'panel-a', name: 'Panel A', enabled: true, hooks: [], actions: [], tools: [] },
      {
        id: 'ext-b',
        name: 'Ext B',
        enabled: true,
        hooks: [],
        actions: [],
        tools: [],
        managed: {
          installId: 'ext-b',
          installedAt: 1,
          installedVersion: '1.0.0',
          source: { kind: 'npm', raw: 'npm:ext-b@^1.0.0', spec: 'ext-b@^1.0.0' },
        },
      },
    ]

    const recorded = await kitSync.recordKit({ id: 'kit-alpha' })
    assert.equal(recorded.ok, true)
    assert.ok(recorded.state?.profiles['reviewer'])
    assert.ok(recorded.state?.plugins['panel-a']?.embeddedDigest)

    // Step 2: simulate Web save round-trip with CRLF, empty tags: [], explicit pinToEmpty: true,
    // plus local L2 overrides (cwd, nodeId, concrete model) & L3 MEMORY.md on reviewer -> ZERO false conflict!
    await profiles.save({
      id: 'reviewer',
      name: 'Code Reviewer',
      model: 'openai/gpt-5',
      thinkingLevel: 'low',
      nodeId: 'dev-box',
      cwd: '/workspace/app',
      tags: [],
      restrictToCwd: false,
      starters: [{ label: 'Audit', prompt: 'Audit diff', pinToEmpty: true }],
      system: '# Reviewer v1\r\nFocus on correctness.\r\n',
    })
    await writeText(join(dataDir, 'profiles', 'reviewer', 'MEMORY.md'), '# Private Memory\nNever touch!\n')

    const afterWebSave = await kitSync.listStatus()
    assert.equal(afterWebSave.kits[0]?.status, 'up_to_date')
    assert.equal(afterWebSave.kits[0]?.profiles.find((p) => p.id === 'reviewer')?.status, 'up_to_date')

    // Step 3: Upstream updates reviewer SYSTEM.md & tier/pro, architect SYSTEM.md (while local architect ALSO edited -> conflict),
    // user deletes tpl-notes locally (while upstream updates tpl-notes -> deleted_locally),
    // and embedded plugin panel-a changes file content -> contentChanged: true!
    await profiles.updateSystem('architect', '# Architect v1\nMy local architectural rules.\n')
    await templates.delete('tpl-notes')

    await writeText(
      join(kitDir, 'helmx/profiles/reviewer/profile.json'),
      JSON.stringify({
        name: 'Code Reviewer',
        model: 'tier/pro',
        thinkingLevel: 'medium',
        starters: [{ label: 'Audit', prompt: 'Audit diff', pinToEmpty: true }],
      }),
    )
    await writeText(join(kitDir, 'helmx/profiles/reviewer/SYSTEM.md'), '# Reviewer v2\nFocus on correctness and security.\n')
    await writeText(join(kitDir, 'helmx/profiles/architect/SYSTEM.md'), '# Architect v2\nUpstream architecture rules.\n')
    await writeText(
      join(kitDir, 'helmx/templates/templates.json'),
      JSON.stringify({
        templates: [
          { id: 'tpl-review', label: 'PR Review', prompt: 'Review PR v1', model: 'tier/pro', modelScope: 'nextTurn' },
          { id: 'tpl-notes', label: 'Notes', prompt: 'Summarize notes v2' },
        ],
      }),
    )
    await writeText(
      join(kitDir, 'helmx/plugins/panel-a/index.mjs'),
      'export default { id: "panel-a", version: "2", definePlugin() {} }\n',
    )

    const diffRes = await kitSync.listStatus()
    const alpha = diffRes.kits[0]!
    assert.equal(alpha.status, 'outdated')

    // reviewer: clean_update (L1 changed upstream, local untouched), modelPresetSyncable=false (local concrete model protected!)
    const revItem = alpha.profiles.find((p) => p.id === 'reviewer')!
    assert.equal(revItem.status, 'clean_update')
    assert.equal(revItem.modelPresetSyncable, undefined)
    assert.equal(revItem.localModelPreset?.model, 'openai/gpt-5')
    assert.equal(revItem.upstreamModelPreset?.model, 'tier/pro')

    // architect: conflict with full { base, local, upstream } triple
    const archItem = alpha.profiles.find((p) => p.id === 'architect')!
    assert.equal(archItem.status, 'conflict')
    assert.equal(archItem.base?.system, '# Architect v1\nDesign cleanly.\n')
    assert.equal(archItem.local?.system, '# Architect v1\nMy local architectural rules.\n')
    assert.equal(archItem.upstream?.system, '# Architect v2\nUpstream architecture rules.\n')

    // tpl-review: L1 unchanged, but L1.5 model changed tier/fast -> tier/pro and local wasn't overridden -> clean_update + modelPresetSyncable!
    const tplReview = alpha.templates.find((t) => t.id === 'tpl-review')!
    assert.equal(tplReview.status, 'clean_update')
    assert.equal(tplReview.modelPresetSyncable, true)

    // tpl-notes: deleted_locally (must NOT resurrect!)
    const tplNotes = alpha.templates.find((t) => t.id === 'tpl-notes')!
    assert.equal(tplNotes.status, 'deleted_locally')

    // panel-a: installed + contentChanged: true
    const panelA = alpha.plugins.find((p) => p.id === 'panel-a')!
    assert.equal(panelA.status, 'installed')
    assert.equal(panelA.contentChanged, true)

    // Simulate Agent applying clean_update via partial update (preserving L2 cwd/nodeId/model and L3 MEMORY.md),
    // resolving conflict, updating tpl-review, and calling recordKit -> deleted_locally MUST stay deleted_locally!
    const revBefore = (await profiles.get('reviewer'))!
    await profiles.save({
      ...revBefore,
      system: revItem.upstream!.system,
    })
    await profiles.updateSystem('architect', '# Architect merged\nBoth local and upstream.\n')
    await templates.save('tpl-review', {
      label: 'PR Review',
      prompt: 'Review PR v1',
      model: 'tier/pro',
      modelScope: 'nextTurn',
    })
    await kitSync.recordKit({ id: 'kit-alpha' })

    const revAfter = (await profiles.get('reviewer'))!
    assert.equal(revAfter.cwd, '/workspace/app')
    assert.equal(revAfter.nodeId, 'dev-box')
    assert.equal(revAfter.model, 'openai/gpt-5')
    assert.equal(await readFile(join(dataDir, 'profiles', 'reviewer', 'MEMORY.md'), 'utf8'), '# Private Memory\nNever touch!\n')

    const afterResolve = await kitSync.listStatus()
    assert.equal(afterResolve.kits[0]?.status, 'up_to_date')
    assert.equal(afterResolve.kits[0]?.profiles.find((p) => p.id === 'architect')?.status, 'local_ahead')
    assert.equal(
      afterResolve.kits[0]?.templates.find((t) => t.id === 'tpl-notes')?.status,
      'deleted_locally',
      'deleted_locally baseline must be preserved across recordKit so deleted assets never resurrect',
    )

    // Step 4: plugin source_changed & disabled tier missingTier
    disabledModels = new Set(['faux/pro-1'])
    await writeText(
      join(kitDir, 'helmx/kit.json'),
      JSON.stringify({
        schemaVersion: 1,
        version: '1.1.0',
        profiles: [{ id: 'reviewer', path: 'helmx/profiles/reviewer' }],
        plugins: [{ id: 'ext-b', source: 'npm:ext-b@^2.0.0' }],
      }),
    )
    const afterSourceChange = await kitSync.listStatus()
    assert.equal(afterSourceChange.kits[0]?.status, 'outdated')
    assert.equal(afterSourceChange.kits[0]?.plugins.find((p) => p.id === 'ext-b')?.status, 'source_changed')
    assert.equal(afterSourceChange.kits[0]?.profiles.find((p) => p.id === 'reviewer')?.missingTier, 'pro')

    // Step 5: Second kit claiming same profile 'reviewer' -> owned_by_other_kit & 409 on explicit recordKit
    await writeSkillBundle(extRoot, 'kit-beta', {
      'helmx/kit.json': JSON.stringify({
        schemaVersion: 1,
        profiles: [{ id: 'reviewer', path: 'helmx/profiles/reviewer' }],
      }),
      'helmx/profiles/reviewer/profile.json': JSON.stringify({ name: 'Other Reviewer' }),
      'helmx/profiles/reviewer/SYSTEM.md': '# Rival\n',
    })
    const crossKit = await kitSync.listStatus()
    const beta = crossKit.kits.find((k) => k.skillId === 'kit-beta')!
    assert.equal(beta.profiles[0]?.status, 'owned_by_other_kit')
    assert.equal(beta.profiles[0]?.ownerSkillId, 'kit-alpha')
    await assertHelmxError(
      () => kitSync.recordKit({ id: 'kit-beta', profiles: ['reviewer'] }),
      'kit_asset_owned_by_other',
      409,
    )

    // Step 6: remove: true clears kit-alpha baseline cleanly
    const removed = await kitSync.recordKit({ id: 'kit-alpha', remove: true })
    assert.equal(removed.removed, true)
    const afterRemove = await kitSync.listStatus()
    assert.equal(afterRemove.kits.find((k) => k.skillId === 'kit-alpha')?.status, 'uninstalled')
  })

  it('flags remote node embedded path plugins as remote_plugin_path_unsupported while reconciling profiles, templates, and remote npm plugins', { timeout: 60_000 }, async () => {
    const dataDir = join(root, 'remote-kit')
    const skills = new SkillService(dataDir)
    const profiles = new ProfileService(dataDir)
    const templates = new TemplateService(dataDir)
    const stash = new SecretStash()

    const remoteFiles: Record<string, string> = {
      'helmx/kit.json': JSON.stringify({
        schemaVersion: 1,
        profiles: [{ id: 'ops-bot', path: 'helmx/profiles/ops-bot' }],
        templates: 'helmx/templates/templates.json',
        plugins: [
          { id: 'embedded-plug', path: 'helmx/plugins/embedded-plug' },
          { id: 'remote-npm-plug', source: 'npm:helmx-remote-plug@^1.0.0' },
        ],
      }),
      'helmx/profiles/ops-bot/profile.json': JSON.stringify({ name: 'Ops Bot' }),
      'helmx/profiles/ops-bot/SYSTEM.md': '# Ops Bot\n',
      'helmx/templates/templates.json': JSON.stringify({
        templates: [{ id: 'ops-check', label: 'Ops Check', prompt: 'Check services' }],
      }),
    }
    const remoteSkill: SkillSummary = {
      id: 'remote-ops-kit',
      name: 'Remote Ops Kit',
      source: 'node',
      references: Object.keys(remoteFiles),
    }

    const scopedSkills: KitScopedSkillsPort = {
      listCatalog: async ({ nodeId, cwd }) => ({
        nodeId: nodeId ?? 'remote-1',
        ...(cwd !== undefined ? { cwd } : {}),
        skills: [remoteSkill],
        shadowedNodeSkillIds: [],
      }),
      readScoped: async ({ skillId, path: relPath }) => {
        if (skillId !== 'remote-ops-kit' || relPath === undefined || !Object.hasOwn(remoteFiles, relPath)) {
          throw new HelmxError('not_found', `missing ${skillId}/${String(relPath)}`, 404)
        }
        return { text: remoteFiles[relPath]! }
      },
    }

    const kitSync = new KitSyncService({
      dataDir,
      skills,
      scopedSkills,
      profiles,
      templates,
      stash,
      listPlugins: () => [],
    })

    const res = await kitSync.listStatus({ nodeId: 'remote-1', cwd: '/srv/project' })
    assert.equal(res.kits.length, 1)
    const kit = res.kits[0]!
    assert.equal(kit.skillId, 'remote-ops-kit')
    assert.equal(kit.source, 'node')
    assert.equal(kit.profiles[0]?.id, 'ops-bot')
    assert.equal(kit.profiles[0]?.status, 'uninstalled')
    assert.equal(kit.templates[0]?.id, 'ops-check')
    assert.equal(kit.templates[0]?.status, 'uninstalled')

    const embedded = kit.plugins.find((p) => p.id === 'embedded-plug')!
    assert.equal(embedded.status, 'remote_plugin_path_unsupported')
    assert.equal(embedded.resolvedPath, undefined)
    assert.match(embedded.diagnostic ?? '', /remote node 'remote-1'/)

    const remoteNpm = kit.plugins.find((p) => p.id === 'remote-npm-plug')!
    assert.equal(remoteNpm.status, 'missing')
    assert.equal(remoteNpm.source, 'npm:helmx-remote-plug@^1.0.0')
  })
})

describe('KitSyncService exportKit sanitization, 3 plugin modes, secret gates, and size cap', { timeout: 60_000 }, () => {
  it('sanitizes L2/L3 fields, converts concrete models to modelHint, supports bundle/source/reference modes, and runs 4-stage doctor', { timeout: 60_000 }, async () => {
    const dataDir = join(root, 'export-modes')
    const skills = new SkillService(dataDir)
    const profiles = new ProfileService(dataDir)
    const templates = new TemplateService(dataDir)
    const stash = new SecretStash()

    // Seed custom referenced skill & managed core skill
    await skills.saveCustomSkill('helper-skill', {
      skillMd: '---\nname: helper-skill\ndescription: Custom helper\n---\n# Helper\n',
      references: { 'references/tips.md': 'Tip 1\n' },
    })
    await skills.ensureSkill({
      id: 'core-demo',
      skillMd: '---\nname: core-demo\ndescription: Managed\nmanagedByPlugin: core:skills\n---\n# Core\n',
      references: {},
    })

    // Seed profiles (concrete model + cwd/nodeId/MEMORY.md, plus tier/* model)
    await profiles.save({
      id: 'reviewer',
      name: 'Reviewer',
      model: 'openai/gpt-5',
      thinkingLevel: 'medium',
      nodeId: 'workstation',
      cwd: '/Users/alice/secret-repo',
      tags: ['review'],
      skills: ['helper-skill', 'core-demo'],
      restrictToCwd: true,
      starters: [
        { label: 'Concrete', prompt: 'Check PR', model: 'openai/gpt-5', modelScope: 'nextTurn' },
        { label: 'Tiered', prompt: 'Fast check', model: 'tier/fast', modelScope: 'session' },
      ],
      system: '# Reviewer\r\nBe thorough.\r\n',
    })
    await writeText(join(dataDir, 'profiles', 'reviewer', 'MEMORY.md'), 'Alice private memory token-should-never-export')

    await profiles.save({
      id: 'tiered-prof',
      name: 'Tiered',
      model: 'tier/reviewer',
      system: '# Tiered\n',
    })

    await templates.save('tpl-a', {
      label: 'Concrete Tpl',
      prompt: 'Run check',
      model: 'anthropic/claude-opus',
      modelScope: 'nextTurn',
    })
    await templates.save('tpl-b', {
      label: 'Tier Tpl',
      prompt: 'Run fast',
      model: 'tier/fast',
      thinkingLevel: 'low',
      modelScope: 'session',
    })

    // Seed 3 installed plugins under <dataDir>/installed-plugins/
    const srcPluginDir = join(dataDir, 'installed-plugins', 'src-plug')
    await writeText(join(srcPluginDir, 'plugin.json'), JSON.stringify({ id: 'src-plug', main: 'index.ts' }))
    await writeText(join(srcPluginDir, 'index.ts'), 'export default { id: "src-plug", definePlugin() {} }\n')
    await writeText(join(srcPluginDir, 'node_modules', 'dep', 'index.js'), 'ignored\n')
    await writeText(join(srcPluginDir, 'dist-client', 'index.mjs'), 'ignored\n')
    await writeText(join(srcPluginDir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    await writeText(join(srcPluginDir, '.env'), 'SHOULD_BE_EXCLUDED=1\n')

    const bundlePluginDir = join(dataDir, 'installed-plugins', 'bundle-plug')
    await writeText(join(bundlePluginDir, 'plugin.json'), JSON.stringify({ id: 'bundle-plug', main: 'index.ts' }))
    await writeText(join(bundlePluginDir, 'index.ts'), 'export default { id: "bundle-plug", definePlugin() {} }\n')

    const managedRecords = new Map<string, PluginPackageRecord>([
      [
        'ref-plug',
        {
          id: 'ref-plug',
          pluginId: 'ref-plug',
          source: { kind: 'npm', raw: 'npm:helmx-ref-plug@^1.0.0', spec: 'helmx-ref-plug@^1.0.0' },
          installPath: join(dataDir, 'installed-plugins', 'ref-plug'),
          version: '1.0.0',
          installedAt: 1,
          updatedAt: 1,
        },
      ],
      [
        'local-only-plug',
        {
          id: 'local-only-plug',
          pluginId: 'local-only-plug',
          source: { kind: 'local', raw: '/tmp/local', path: '/tmp/local' },
          installPath: join(dataDir, 'installed-plugins', 'local-only-plug'),
          version: '1.0.0',
          installedAt: 1,
          updatedAt: 1,
        },
      ],
    ])

    let bundleCalls: StandalonePluginBundleOptions[] = []
    let doctorCalls: string[] = []
    let doctorShouldFail = false
    let buildProvider: (PluginBuildProvider & {
      buildPluginStandaloneBundle?: (opts: StandalonePluginBundleOptions) => Promise<StandalonePluginBundleResult>
    }) | undefined

    const makeService = () =>
      new KitSyncService({
        dataDir,
        skills,
        profiles,
        templates,
        stash,
        listPlugins: () => [],
        getManagedPluginRecord: (id) => managedRecords.get(id),
        getBuildProvider: () => buildProvider,
        doctorPluginDir: async (dir): Promise<PluginDoctorReport> => {
          doctorCalls.push(dir)
          return doctorShouldFail
            ? {
                dir,
                ok: false,
                checks: [{ id: 'register', label: 'Register', error: { code: 'bad_plugin', message: 'boom' } }],
              }
            : { dir, ok: true, checks: [{ id: 'manifest', label: 'Manifest' }] }
        },
      })

    // 1. Reference mode without remote source -> 400 plugin_missing_remote_source
    await assertHelmxError(
      () =>
        makeService().exportKit({
          skillId: 'share-kit',
          plugins: [{ id: 'local-only-plug', mode: 'reference' }],
        }),
      'plugin_missing_remote_source',
      400,
    )

    // 2. Bundle mode when buildProvider.buildPluginStandaloneBundle is unwired -> 501 unsupported_plugin_bundle
    await assertHelmxError(
      () =>
        makeService().exportKit({
          skillId: 'share-kit',
          plugins: [{ id: 'bundle-plug', mode: 'bundle' }],
        }),
      'unsupported_plugin_bundle',
      501,
    )

    // 3. Wire mock buildPluginStandaloneBundle and verify doctor failure -> 422 plugin_bundle_doctor_failed + staging cleanup
    buildProvider = {
      compileClientModule: async () => {
        throw new Error('unused')
      },
      transformBackendTs: (t) => t.source,
      buildPluginStandaloneBundle: async (opts) => {
        bundleCalls.push(opts)
        await writeText(
          join(opts.outDir, 'plugin.json'),
          JSON.stringify({ id: opts.pluginId ?? 'bundle-plug', main: 'index.mjs', clientDist: './dist-client' }),
        )
        await writeText(join(opts.outDir, 'index.mjs'), 'export default { id: "bundle-plug", definePlugin() {} }\n')
        await writeText(join(opts.outDir, 'dist-client', 'manifest.json'), JSON.stringify({ version: 1, modules: {} }))
        return {
          pluginId: opts.pluginId ?? 'bundle-plug',
          outDir: opts.outDir,
          files: ['plugin.json', 'index.mjs', 'dist-client/manifest.json'],
          totalBytes: 180,
          hasClient: true,
          sizeWarning: 'bundle-plug exceeds 512 KiB (simulated)',
        }
      },
    }

    doctorShouldFail = true
    await assertHelmxError(
      () =>
        makeService().exportKit({
          skillId: 'share-kit',
          plugins: [{ id: 'bundle-plug', mode: 'bundle' }],
        }),
      'plugin_bundle_doctor_failed',
      422,
    )
    const stagingDir = join(dataDir, '.staging')
    if (existsSync(stagingDir)) {
      assert.deepEqual(await readdir(stagingDir), [], 'staging directory must be cleaned up after failed bundle doctor')
    }

    // 4. Full successful 3-mode export
    doctorShouldFail = false
    bundleCalls = []
    doctorCalls = []
    const exported = await makeService().exportKit({
      skillId: 'share-kit',
      version: '2.0.0',
      profiles: ['reviewer', 'tiered-prof'],
      includeReferencedSkills: true,
      templates: ['tpl-a', 'tpl-b'],
      plugins: [
        { id: 'bundle-plug', mode: 'bundle' },
        { id: 'src-plug', mode: 'source' },
        { id: 'ref-plug', mode: 'reference' },
      ],
    })

    assert.equal(bundleCalls.length, 1)
    assert.equal(bundleCalls[0]?.emitGzip, false)
    assert.equal(doctorCalls.length, 1)
    assert.ok(exported.warnings.some((w) => w.includes('exceeds 512 KiB')))

    // Verify L2/L3 stripped, modelHint set, tier/* preserved
    const reviewerJson = JSON.parse(exported.files['helmx/profiles/reviewer/profile.json']!) as Record<string, unknown>
    assert.equal(reviewerJson['nodeId'], undefined)
    assert.equal(reviewerJson['cwd'], undefined)
    assert.equal(reviewerJson['managedByPlugin'], undefined)
    assert.equal(reviewerJson['system'], undefined)
    assert.equal(reviewerJson['model'], undefined)
    assert.equal(reviewerJson['modelHint'], 'openai/gpt-5')
    assert.equal(reviewerJson['restrictToCwd'], true)
    const starters = reviewerJson['starters'] as Array<Record<string, unknown>>
    assert.equal(starters[0]?.['model'], undefined)
    assert.equal(starters[0]?.['modelScope'], undefined, 'dangling modelScope must be stripped when concrete model is stripped')
    assert.equal(starters[1]?.['model'], 'tier/fast')
    assert.equal(starters[1]?.['modelScope'], 'session')
    assert.equal(
      Object.values(exported.files).some((v) => v.includes('Alice private memory')),
      false,
      'L3 MEMORY.md must never be read or exported',
    )

    const tieredJson = JSON.parse(exported.files['helmx/profiles/tiered-prof/profile.json']!) as Record<string, unknown>
    assert.equal(tieredJson['model'], 'tier/reviewer')
    assert.equal(tieredJson['modelHint'], undefined)

    const templatesDoc = JSON.parse(exported.files['helmx/templates/templates.json']!) as {
      templates: Array<Record<string, unknown>>
    }
    assert.equal(templatesDoc.templates[0]?.['model'], undefined)
    assert.equal(templatesDoc.templates[0]?.['modelHint'], 'anthropic/claude-opus')
    assert.equal(templatesDoc.templates[0]?.['modelScope'], undefined)
    assert.equal(templatesDoc.templates[1]?.['model'], 'tier/fast')
    assert.equal(templatesDoc.templates[1]?.['modelScope'], 'session')

    // Referenced custom skill bundled, managed core skill skipped
    assert.ok(exported.files['references/included-skills/helper-skill/SKILL.md'])
    assert.ok(exported.files['references/included-skills/helper-skill/references/tips.md'])
    assert.equal(exported.files['references/included-skills/core-demo/SKILL.md'], undefined)

    // Source plugin excludes node_modules / dist-client / .git / .env
    assert.ok(exported.files['helmx/plugins/src-plug/index.ts'])
    assert.equal(exported.files['helmx/plugins/src-plug/node_modules/dep/index.js'], undefined)
    assert.equal(exported.files['helmx/plugins/src-plug/dist-client/index.mjs'], undefined)
    assert.equal(exported.files['helmx/plugins/src-plug/.env'], undefined)

    // Bundle plugin includes plugin.json, index.mjs, dist-client/manifest.json
    assert.ok(exported.files['helmx/plugins/bundle-plug/index.mjs'])
    assert.ok(exported.files['helmx/plugins/bundle-plug/dist-client/manifest.json'])

    // Manifest lists all 3 plugins properly
    const manifest = JSON.parse(exported.files['helmx/kit.json']!) as {
      plugins: Array<{ id: string; source?: string; path?: string }>
    }
    assert.deepEqual(manifest.plugins, [
      { id: 'bundle-plug', path: 'helmx/plugins/bundle-plug' },
      { id: 'src-plug', path: 'helmx/plugins/src-plug' },
      { id: 'ref-plug', source: 'npm:helmx-ref-plug@^1.0.0' },
    ])
  })

  it('enforces two-tier secret gate (SecretStash unbypassable + heuristic bypassable) and 4 MiB total cap', { timeout: 60_000 }, async () => {
    const dataDir = join(root, 'export-secrets')
    const skills = new SkillService(dataDir)
    const profiles = new ProfileService(dataDir)
    const templates = new TemplateService(dataDir)
    const stash = new SecretStash()

    const liveSecret = 'LIVE_SUPER_SECRET_CREDENTIAL_987654321'
    stash.addRedaction(liveSecret)

    await profiles.save({
      id: 'has-live-secret',
      name: 'Leak',
      system: `# Prompt\nUse token ${liveSecret} here.\n`,
    })
    await profiles.save({
      id: 'has-example-secret',
      name: 'Example',
      system: '# Example\nSet API_KEY=sk-xxx in your env.\n',
    })
    await profiles.save({
      id: 'huge-profile',
      name: 'Huge',
      system: 'x'.repeat(SKILL_KIT_EXPORT_MAX_BYTES + 1024),
    })

    const kitSync = new KitSyncService({
      dataDir,
      skills,
      profiles,
      templates,
      stash,
      listPlugins: () => [],
    })

    // Tier 1: SecretStash live credential -> 422 kit_export_secret_detected (NEVER echoes secret; CANNOT bypass!)
    const err1 = await assertHelmxError(
      () => kitSync.exportKit({ skillId: 'leak-kit', profiles: ['has-live-secret'] }),
      'kit_export_secret_detected',
      422,
    )
    assert.equal(err1.message.includes(liveSecret), false, 'error message must never echo secret value')
    assert.ok(err1.message.includes('helmx/profiles/has-live-secret/SYSTEM.md'))

    const err1Bypass = await assertHelmxError(
      () =>
        kitSync.exportKit({
          skillId: 'leak-kit',
          profiles: ['has-live-secret'],
          allowSuspectedSecrets: true,
        }),
      'kit_export_secret_detected',
      422,
    )
    assert.equal(err1Bypass.message.includes(liveSecret), false)

    // Tier 1 filename match: registered secret embedded in an exported file path must be redacted in error & details
    await skills.saveCustomSkill('filename-leak-skill', {
      skillMd: '---\nname: filename-leak-skill\ndescription: test\n---\n# Body\n',
      references: { [`references/${liveSecret}.md`]: 'innocent content\n' },
    })
    await profiles.save({
      id: 'refs-filename-leak',
      name: 'Refs Leak',
      skills: ['filename-leak-skill'],
      system: '# Clean prompt\n',
    })
    const errPathLeak = await assertHelmxError(
      () =>
        kitSync.exportKit({
          skillId: 'path-leak-kit',
          profiles: ['refs-filename-leak'],
          includeReferencedSkills: true,
        }),
      'kit_export_secret_detected',
      422,
    )
    assert.equal(errPathLeak.message.includes(liveSecret), false, 'error message must redact secret in file path')
    assert.equal(JSON.stringify(errPathLeak.details).includes(liveSecret), false, 'error details must redact secret in file path')
    assert.ok(errPathLeak.message.includes('[REDACTED].md'))

    // Export rejects colon/leading-hyphen external plugin IDs cleanly
    await assertHelmxError(
      () => kitSync.exportKit({ skillId: 'bad-plug-id', plugins: [{ id: 'vendor:plug', mode: 'source' }] }),
      'validation_error',
      400,
    )
    await assertHelmxError(
      () => kitSync.exportKit({ skillId: 'bad-plug-id', plugins: [{ id: '-bad', mode: 'source' }] }),
      'validation_error',
      400,
    )

    // Tier 2: heuristic sk-xxx -> 422 kit_export_secret_suspected by default, allowed with allowSuspectedSecrets: true
    const err2 = await assertHelmxError(
      () => kitSync.exportKit({ skillId: 'example-kit', profiles: ['has-example-secret'] }),
      'kit_export_secret_suspected',
      422,
    )
    assert.ok(err2.message.includes('helmx/profiles/has-example-secret/SYSTEM.md:2'))

    const allowed = await kitSync.exportKit({
      skillId: 'example-kit',
      profiles: ['has-example-secret'],
      allowSuspectedSecrets: true,
    })
    assert.ok(allowed.files['helmx/profiles/has-example-secret/SYSTEM.md'])
    assert.ok(allowed.warnings.some((w) => w.includes('allowSuspectedSecrets')))

    // Size cap > 4 MiB -> 413 kit_export_too_large
    await assertHelmxError(
      () => kitSync.exportKit({ skillId: 'huge-kit', profiles: ['huge-profile'] }),
      'kit_export_too_large',
      413,
    )
  })
})

describe('KernelRuntime HTTP + core:skills.kits_* integration & processAuth parity', { timeout: 60_000 }, () => {
  it('exposes /api/skills/kits*, core:skills.kits_*, bootstraps skill-kits, and allows process tokens across conversations', { timeout: 60_000 }, async () => {
    const dir = join(root, 'runtime-e2e')
    const extRoot = join(root, 'runtime-e2e-agents')
    await writeSkillBundle(extRoot, 'demo-kit', {
      'helmx/kit.json': JSON.stringify({
        schemaVersion: 1,
        version: '0.1.0',
        profiles: [{ id: 'kit-helper', path: 'helmx/profiles/kit-helper' }],
      }),
      'helmx/profiles/kit-helper/profile.json': JSON.stringify({ name: 'Kit Helper' }),
      'helmx/profiles/kit-helper/SYSTEM.md': '# Kit Helper\n',
    })

    const { models } = makeFauxModels()
    const runtime = await KernelRuntime.open({
      execution: createEnvFabric,
      platform: createPlatform,
      dataDir: dir,
      cwd: dir,
      model: 'faux/faux-1',
      models,
      externalSkillRoots: [extRoot],
    })
    try {
      // 1. Core managed skill `skill-kits` is bootstrapped on disk with managedByPlugin: core:skills
      const skillList = await runtime.skills.list()
      const skillKits = skillList.find((s) => s.id === 'skill-kits')
      assert.ok(skillKits, 'skill-kits core skill must be bootstrapped')
      assert.equal(skillKits.managedByPlugin, 'core:skills')

      // 2. HTTP GET /api/skills/kits works for user auth
      const statusRes = await handleApi(new Request('http://hub/api/skills/kits'), runtime as never)
      assert.equal(statusRes.status, 200)
      const statusBody = (await statusRes.json()) as { kits: Array<{ skillId: string; status: string }> }
      assert.equal(statusBody.kits.length, 1)
      assert.equal(statusBody.kits[0]?.skillId, 'demo-kit')
      assert.equal(statusBody.kits[0]?.status, 'uninstalled')

      // 3. Process tokens from both child/helmx-owned and top-level human conversations are permitted
      const child = await runtime.conversations.createConversation({
        title: 'child',
        parentConversationId: 1,
        ownedBy: 'helmx',
      })
      const okChildProcessRes = await handleApi(
        new Request('http://hub/api/skills/kits'),
        runtime as never,
        undefined,
        { authKind: 'process', processScope: { nodeId: 'local', conversationId: child.id } },
      )
      assert.equal(okChildProcessRes.status, 200)

      const okProcessRes = await handleApi(
        new Request('http://hub/api/skills/kits'),
        runtime as never,
        undefined,
        { authKind: 'process', processScope: { nodeId: 'local', conversationId: 1 } },
      )
      assert.equal(okProcessRes.status, 200)

      // 4. Create profile + POST /api/skills/kits/demo-kit/record + POST /api/skills/kits/export
      await runtime.profiles.save({ id: 'kit-helper', name: 'Kit Helper', system: '# Kit Helper\n' })
      const recRes = await handleApi(
        new Request('http://hub/api/skills/kits/demo-kit/record', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({}),
        }),
        runtime as never,
      )
      assert.equal(recRes.status, 200)
      const recBody = (await recRes.json()) as { ok: boolean; skillId: string }
      assert.equal(recBody.ok, true)
      assert.equal(recBody.skillId, 'demo-kit')

      const exportRes = await handleApi(
        new Request('http://hub/api/skills/kits/export', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ skillId: 'exported-demo', profiles: ['kit-helper'] }),
        }),
        runtime as never,
      )
      assert.equal(exportRes.status, 200)
      const exportBody = (await exportRes.json()) as { files: Record<string, string>; totalBytes: number; warnings: string[] }
      assert.ok(exportBody.files['helmx/kit.json'])
      assert.ok(exportBody.files['helmx/profiles/kit-helper/SYSTEM.md'])
      assert.ok(exportBody.totalBytes > 0)

      // 5. Invoke via core:skills.kits_status action API
      const actionRes = await handleApi(
        new Request(`http://hub/api/actions/${encodeURIComponent('core:skills')}/kits_status`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ input: {}, conversationId: 1 }),
        }),
        runtime as never,
      )
      assert.equal(actionRes.status, 200)
      const actionBody = (await actionRes.json()) as { kits: Array<{ skillId: string; status: string }> }
      assert.equal(actionBody.kits[0]?.status, 'up_to_date')
    } finally {
      await runtime.close()
    }
  })
})
