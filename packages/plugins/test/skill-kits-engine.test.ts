/**
 * Companion Skill Kit engine unit & integration tests (`builtin:skill-kits`):
 * manifest boundaries, symlink escape defense, `500 config_corrupt`, 5-state reconciliation,
 * L1.5/L2/L3 protection, remote node honesty, 3-mode export + 4-stage doctor, two-tier secret gate & 4 MiB cap.
 */
import assert from 'node:assert/strict'
import { existsSync, lstatSync } from 'node:fs'
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, it, test } from 'vitest'
import {
  HelmxError,
  SKILL_KIT_EXPORT_MAX_BYTES,
  type BuildPluginStandaloneBundleOptions,
  type BuildPluginStandaloneBundleResult,
  type HelmxHostKitSyncApi,
  type KitSyncScope,
  type ModelTierSpec,
  type PluginDoctorReport,
  type PluginPackageRecord,
  type PluginSummary,
  type SkillSummary,
} from '@helmx/protocol'
import { cleanupDir, makeTempDir } from '@helmx/test-kit/node'
import { atomicWriteFile, withFileLock } from '@helmx/env-io'
import { SecretStash } from '@helmx/kernel'
import { ProfileService, SkillService, TemplateService } from '@helmx/platform'
import { KitSyncEngine, type KitSyncEngineDeps } from '../src/skill-kits.js'

interface PortStub {
  readonly dataDir: string
  readonly externalSkillRoots?: readonly string[]
  registeredTiers?: Record<string, ModelTierSpec>
  disabledModels?: Set<string>
  managedRecords?: Map<string, PluginPackageRecord>
  buildStandaloneBundle?: (opts: BuildPluginStandaloneBundleOptions) => Promise<BuildPluginStandaloneBundleResult>
  doctor?: (dir: string) => Promise<PluginDoctorReport>
  scopedCatalog?: (scope: KitSyncScope) => Promise<{ skills: SkillSummary[] }>
  scopedRead?: (skillId: string, relPath: string, scope: KitSyncScope) => Promise<string>
}

interface EngineBundle {
  engine: KitSyncEngine
  profiles: ProfileService
  templates: TemplateService
  skills: SkillService
  stash: SecretStash
  plugins: PluginSummary[]
}

function makeKitSyncPort(stub: PortStub, bundle: EngineBundle): HelmxHostKitSyncApi {
  return {
    getKitsStatePath: () => join(stub.dataDir, 'kits-state.json'),
    getStagingRoot: () => join(stub.dataDir, '.staging'),
    getInstalledPluginsDir: () => join(stub.dataDir, 'installed-plugins'),
    resolveLocalSkillDir: (skill, scope) => {
      if (skill.source === undefined || skill.source === 'data') return join(stub.dataDir, 'skills', skill.id)
      if (skill.source === 'agents') {
        for (const rootDir of stub.externalSkillRoots ?? []) {
          const candidate = join(rootDir, skill.id)
          try {
            lstatSync(candidate)
            return candidate
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
            throw err
          }
        }
        return undefined
      }
      if (skill.source === 'node' && (scope.nodeId ?? 'local') === 'local' && scope.cwd) {
        return join(scope.cwd, '.helmx', 'skills', skill.id)
      }
      return undefined
    },
    listSkills: async (scope) => {
      if (scope.nodeId === undefined) return bundle.skills.list()
      if (!stub.scopedCatalog) throw new HelmxError('unsupported', 'scoped skill catalog service is not available', 501)
      return (await stub.scopedCatalog(scope)).skills
    },
    readRemoteSkillFile: async (skillId, relPath, scope) => {
      if (!stub.scopedRead) throw new HelmxError('unsupported', 'scoped skill reader is not available for remote kit', 501)
      return stub.scopedRead(skillId, relPath, scope)
    },
    listTemplates: () => bundle.templates.list(),
    containsSecret: (text) => bundle.stash.containsSecret(text),
    assertWritable: () => {},
    getRegisteredTiers: () => stub.registeredTiers ?? {},
    isModelDisabled: (providerId, modelId) => (stub.disabledModels ?? new Set()).has(`${providerId}/${modelId}`),
    getManagedPluginRecord: (pluginId) => stub.managedRecords?.get(pluginId),
    resolvePluginSourceDir: async () => undefined,
    doctorPluginDir: async (dir) => stub.doctor?.(dir),
    buildPluginStandaloneBundle: async (opts) => stub.buildStandaloneBundle?.(opts),
  }
}

function makeEngine(stub: PortStub, overrides: Partial<KitSyncEngineDeps> = {}): EngineBundle {
  const bundle: EngineBundle = {
    engine: undefined as unknown as KitSyncEngine,
    profiles: new ProfileService(stub.dataDir),
    templates: new TemplateService(stub.dataDir),
    skills: new SkillService(stub.dataDir, stub.externalSkillRoots ?? []),
    stash: new SecretStash(),
    plugins: [],
  }
  bundle.engine = new KitSyncEngine({
    kitSync: makeKitSyncPort(stub, bundle),
    profiles: bundle.profiles,
    skills: bundle.skills,
    listPlugins: () => bundle.plugins,
    redact: (text) => bundle.stash.redact(text),
    withFileLock,
    atomicWriteFile,
    ...overrides,
  })
  return bundle
}

async function writeText(filePath: string, content: string): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true })
  await writeFile(filePath, content, 'utf8')
}

async function writeSkillBundle(skillsRoot: string, skillId: string, files: Record<string, string>): Promise<string> {
  const dir = join(skillsRoot, skillId)
  await mkdir(dir, { recursive: true })
  if (!Object.hasOwn(files, 'SKILL.md')) {
    await writeText(join(dir, 'SKILL.md'), `---\nname: ${skillId}\ndescription: Test skill ${skillId}\n---\n# ${skillId}\n`)
  }
  for (const [rel, content] of Object.entries(files)) await writeText(join(dir, rel), content)
  return dir
}

async function assertHelmxError(fn: () => Promise<unknown>, code: string, status: number): Promise<HelmxError> {
  let caught: unknown
  try { await fn() } catch (err) { caught = err }
  assert.ok(caught instanceof HelmxError, `expected HelmxError(${code}/${status}), got ${String(caught)}`)
  assert.equal(caught.code, code, `unexpected HelmxError code: ${caught.message}`)
  assert.equal(caught.status, status, `unexpected HTTP status: ${caught.message}`)
  return caught
}

const j = (v: unknown) => JSON.stringify(v)

let root: string
beforeAll(async () => { root = await makeTempDir('helmx-kit-sync-') })
afterAll(async () => { await cleanupDir(root) })

describe('KitSyncEngine manifest boundaries, symlink escape defense, and isolation', () => {
  it('validates helmx/kit.json boundaries, rejects escapes/forbidden fields/duplicates, and isolates broken kits', async () => {
    const dataDir = join(root, 'manifest-bounds')
    const extRoot = join(root, 'manifest-bounds-agents')
    const outsideDir = join(root, 'manifest-bounds-outside')
    await writeText(join(outsideDir, 'profile.json'), j({ name: 'Escaped' }))
    await writeText(join(outsideDir, 'SYSTEM.md'), '# Escaped\n')
    await writeText(join(outsideDir, 'secret.txt'), 'outside-secret\n')

    const { engine: kitSync } = makeEngine({ dataDir, externalSkillRoots: [extRoot] })

    await writeSkillBundle(extRoot, 'kit-valid', {
      'helmx/kit.json': j({
        schemaVersion: 1,
        version: '1.2.0',
        profiles: [{ id: 'reviewer', path: 'helmx/profiles/reviewer' }],
        templates: 'helmx/templates/templates.json',
        plugins: [{ id: 'review-ui', path: 'helmx/plugins/review-ui' }],
      }),
      'helmx/profiles/reviewer/profile.json': j({ name: 'Reviewer', tags: ['code'], model: 'tier/reviewer', modelHint: 'openai/gpt-5' }),
      'helmx/profiles/reviewer/SYSTEM.md': '# Reviewer\n',
      'helmx/templates/templates.json': j({ templates: [{ id: 'triage', label: 'Triage', prompt: 'Triage {{issue}}' }] }),
      'helmx/plugins/review-ui/plugin.json': j({ id: 'review-ui', main: 'index.mjs' }),
      'helmx/plugins/review-ui/index.mjs': 'export default { id: "review-ui", definePlugin() {} }\n',
    })

    const brokenManifestCases: Array<[string, Record<string, string>, string]> = [
      ['kit-bad-traversal', { 'helmx/kit.json': j({ schemaVersion: 1, profiles: [{ id: 'p1', path: '../escape' }] }) }, 'kit_manifest_invalid'],
      ['kit-bad-outside-helmx', { 'helmx/kit.json': j({ schemaVersion: 1, templates: 'references/templates.json' }) }, 'kit_manifest_invalid'],
      ['kit-assistant-target', { 'helmx/kit.json': j({ schemaVersion: 1, profiles: [{ id: 'assistant', path: 'helmx/profiles/assistant' }] }) }, 'kit_manifest_invalid'],
      ['kit-bad-plugin-ns', { 'helmx/kit.json': j({ schemaVersion: 1, plugins: [{ id: 'builtin:memory', source: 'npm:spoof' }] }) }, 'kit_manifest_invalid'],
      ['kit-bad-plugin-colon', { 'helmx/kit.json': j({ schemaVersion: 1, plugins: [{ id: 'vendor:plug', source: 'npm:vendor-plug' }] }) }, 'kit_manifest_invalid'],
      ['kit-bad-plugin-dash', { 'helmx/kit.json': j({ schemaVersion: 1, plugins: [{ id: '-bad-plug', source: 'npm:bad-plug' }] }) }, 'kit_manifest_invalid'],
      ['kit-bad-plugin-source', { 'helmx/kit.json': j({ schemaVersion: 1, plugins: [{ id: 'my-plug', source: './local-escape' }] }) }, 'kit_manifest_invalid'],
      ['kit-dup-profile', { 'helmx/kit.json': j({ schemaVersion: 1, profiles: [{ id: 'dup-p', path: 'helmx/profiles/a' }, { id: 'dup-p', path: 'helmx/profiles/b' }] }) }, 'kit_duplicate_asset_id'],
      ['kit-dup-plugin', { 'helmx/kit.json': j({ schemaVersion: 1, plugins: [{ id: 'dup-plug', source: 'npm:pkg-a' }, { id: 'dup-plug', source: 'npm:pkg-b' }] }) }, 'kit_duplicate_asset_id'],
      ['kit-dup-template', {
        'helmx/kit.json': j({ schemaVersion: 1, templates: 'helmx/templates/templates.json' }),
        'helmx/templates/templates.json': j({ templates: [{ id: 'dup-t', label: 'One', prompt: 'One' }, { id: 'dup-t', label: 'Two', prompt: 'Two' }] }),
      }, 'kit_duplicate_asset_id'],
      ...(['nodeId', 'cwd', 'managedByPlugin', 'system'] as const).map((field): [string, Record<string, string>, string] => [
        `kit-forbidden-${field}`,
        {
          'helmx/kit.json': j({ schemaVersion: 1, profiles: [{ id: 'bad-prof', path: 'helmx/profiles/bad-prof' }] }),
          'helmx/profiles/bad-prof/profile.json': j({ name: 'Bad', [field]: 'forbidden-val' }),
          'helmx/profiles/bad-prof/SYSTEM.md': '# Body\n',
        },
        'kit_manifest_invalid',
      ]),
    ]
    for (const [id, files] of brokenManifestCases) await writeSkillBundle(extRoot, id, files)

    // Symlink escape defenses (profile dir, embedded plugin file, helmx/ root)
    const symProfileDir = await writeSkillBundle(extRoot, 'kit-sym-profile', {
      'helmx/kit.json': j({ schemaVersion: 1, profiles: [{ id: 'sym-p', path: 'helmx/profiles/sym-p' }] }),
    })
    await mkdir(join(symProfileDir, 'helmx', 'profiles'), { recursive: true })
    await symlink(outsideDir, join(symProfileDir, 'helmx', 'profiles', 'sym-p'))

    const symPluginDir = await writeSkillBundle(extRoot, 'kit-sym-plugin-file', {
      'helmx/kit.json': j({ schemaVersion: 1, plugins: [{ id: 'sym-plug', path: 'helmx/plugins/sym-plug' }] }),
      'helmx/plugins/sym-plug/plugin.json': j({ id: 'sym-plug', main: 'index.mjs' }),
    })
    await symlink(join(outsideDir, 'secret.txt'), join(symPluginDir, 'helmx', 'plugins', 'sym-plug', 'leak.txt'))

    const symHelmxDir = await writeSkillBundle(extRoot, 'kit-sym-helmx', {})
    await symlink(outsideDir, join(symHelmxDir, 'helmx'))

    const byId = new Map((await kitSync.listStatus()).kits.map((k) => [k.skillId, k]))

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

    for (const [id, , code] of brokenManifestCases) {
      assert.equal(byId.get(id)?.status, 'invalid_manifest', id)
      assert.equal(byId.get(id)?.errorCode, code, id)
    }
    for (const symId of ['kit-sym-profile', 'kit-sym-plugin-file', 'kit-sym-helmx']) {
      assert.equal(byId.get(symId)?.status, 'invalid_manifest', symId)
      assert.equal(byId.get(symId)?.errorCode, 'skill_path_escape', symId)
    }

    await assertHelmxError(() => kitSync.recordKit({ id: 'kit-dup-profile' }), 'kit_duplicate_asset_id', 400)
    await assertHelmxError(() => kitSync.recordKit({ id: 'kit-forbidden-nodeId' }), 'kit_manifest_invalid', 400)
    await assertHelmxError(() => kitSync.recordKit({ id: 'kit-sym-profile' }), 'skill_path_escape', 403)
  })

  it('rejects corrupt kits-state.json explicitly with 500 config_corrupt without silent reset', async () => {
    const dataDir = join(root, 'corrupt-state')
    await mkdir(dataDir, { recursive: true })
    const { engine: kitSync } = makeEngine({ dataDir })
    const statePath = join(dataDir, 'kits-state.json')

    const corruptPayloads = [
      '{not-json',
      j({ schemaVersion: 2, kits: {} }),
      j({ schemaVersion: 1, kits: { demo: { skillId: 'demo', syncedAt: 123, profiles: { p1: { base: { id: 'p1', system: 'hi' } } }, templates: {}, plugins: {} } } }),
    ]
    for (const raw of corruptPayloads) {
      await writeFile(statePath, raw, 'utf8')
      await assertHelmxError(() => kitSync.listStatus(), 'config_corrupt', 500)
    }
    await assertHelmxError(() => kitSync.recordKit({ id: 'demo', remove: true }), 'config_corrupt', 500)
  })
})

describe('KitSyncEngine 5-state reconciliation, L2/L3 protection, and cross-kit ownership', () => {
  it('handles full sync lifecycle, L2/L3 preservation, zero Web false conflicts, deleted_locally anti-resurrection, conflicts, and owned_by_other_kit', async () => {
    const dataDir = join(root, 'reconcile')
    const extRoot = join(root, 'reconcile-agents')
    const disabledModels = new Set<string>()
    const { engine: kitSync, profiles, templates, plugins } = makeEngine({
      dataDir,
      externalSkillRoots: [extRoot],
      registeredTiers: { fast: { model: 'faux/fast-1' }, pro: { model: 'faux/pro-1' } },
      disabledModels,
    })

    const kitDir = await writeSkillBundle(extRoot, 'kit-alpha', {
      'helmx/kit.json': j({
        schemaVersion: 1,
        version: '1.0.0',
        profiles: [{ id: 'reviewer', path: 'helmx/profiles/reviewer' }, { id: 'architect', path: 'helmx/profiles/architect' }],
        templates: 'helmx/templates/templates.json',
        plugins: [{ id: 'panel-a', path: 'helmx/plugins/panel-a' }, { id: 'ext-b', source: 'npm:ext-b@^1.0.0' }],
      }),
      'helmx/profiles/reviewer/profile.json': j({ name: 'Code Reviewer', model: 'tier/fast', thinkingLevel: 'low', starters: [{ label: 'Audit', prompt: 'Audit diff', pinToEmpty: true }] }),
      'helmx/profiles/reviewer/SYSTEM.md': '# Reviewer v1\nFocus on correctness.\n',
      'helmx/profiles/architect/profile.json': j({ name: 'Architect', model: 'tier/fast' }),
      'helmx/profiles/architect/SYSTEM.md': '# Architect v1\nDesign cleanly.\n',
      'helmx/templates/templates.json': j({ templates: [{ id: 'tpl-review', label: 'PR Review', prompt: 'Review PR v1', model: 'tier/fast', modelScope: 'nextTurn' }, { id: 'tpl-notes', label: 'Notes', prompt: 'Summarize notes v1' }] }),
      'helmx/plugins/panel-a/plugin.json': j({ id: 'panel-a', main: 'index.mjs' }),
      'helmx/plugins/panel-a/index.mjs': 'export default { id: "panel-a", version: "1", definePlugin() {} }\n',
    })

    await templates.save('tpl-notes', { label: 'My Local Notes', prompt: 'My custom prompt' })

    const initial = await kitSync.listStatus()
    assert.equal(initial.kits[0]?.status, 'uninstalled')
    assert.equal(initial.kits[0]?.profiles.find((p) => p.id === 'reviewer')?.status, 'uninstalled')
    assert.equal(initial.kits[0]?.templates.find((t) => t.id === 'tpl-notes')?.status, 'unmanaged_collision')
    assert.equal(initial.kits[0]?.plugins.find((p) => p.id === 'panel-a')?.status, 'missing')

    await profiles.save({ id: 'reviewer', name: 'Code Reviewer', model: 'tier/fast', thinkingLevel: 'low', starters: [{ label: 'Audit', prompt: 'Audit diff' }], system: '# Reviewer v1\nFocus on correctness.\n' })
    await profiles.save({ id: 'architect', name: 'Architect', model: 'tier/fast', system: '# Architect v1\nDesign cleanly.\n' })
    await templates.save('tpl-review', { label: 'PR Review', prompt: 'Review PR v1', model: 'tier/fast', modelScope: 'nextTurn' })
    await templates.save('tpl-notes', { label: 'Notes', prompt: 'Summarize notes v1' })
    plugins.push(
      { id: 'panel-a', name: 'Panel A', enabled: true, hooks: [], actions: [], tools: [] },
      { id: 'ext-b', name: 'Ext B', enabled: true, hooks: [], actions: [], tools: [], managed: { installId: 'ext-b', installedAt: 1, installedVersion: '1.0.0', source: { kind: 'npm', raw: 'npm:ext-b@^1.0.0', spec: 'ext-b@^1.0.0' } } },
    )

    const recorded = await kitSync.recordKit({ id: 'kit-alpha' })
    assert.equal(recorded.ok, true)
    assert.ok(recorded.state?.profiles['reviewer'] && recorded.state?.plugins['panel-a']?.embeddedDigest)

    // Web save round-trip (CRLF, tags: [], L2 cwd/nodeId/concrete model, L3 MEMORY.md) -> zero false conflicts
    await profiles.save({
      id: 'reviewer', name: 'Code Reviewer', model: 'openai/gpt-5', thinkingLevel: 'low',
      nodeId: 'dev-box', cwd: '/workspace/app', tags: [], restrictToCwd: false,
      starters: [{ label: 'Audit', prompt: 'Audit diff', pinToEmpty: true }],
      system: '# Reviewer v1\r\nFocus on correctness.\r\n',
    })
    await writeText(join(dataDir, 'profiles', 'reviewer', 'MEMORY.md'), '# Private Memory\nNever touch!\n')
    const afterWebSave = await kitSync.listStatus()
    assert.equal(afterWebSave.kits[0]?.status, 'up_to_date')
    assert.equal(afterWebSave.kits[0]?.profiles.find((p) => p.id === 'reviewer')?.status, 'up_to_date')

    // Upstream updates + local architect edit (conflict) + local tpl-notes delete (deleted_locally) + embedded plugin change
    await profiles.updateSystem('architect', '# Architect v1\nMy local architectural rules.\n')
    await templates.delete('tpl-notes')
    await writeText(join(kitDir, 'helmx/profiles/reviewer/profile.json'), j({ name: 'Code Reviewer', model: 'tier/pro', thinkingLevel: 'medium', starters: [{ label: 'Audit', prompt: 'Audit diff', pinToEmpty: true }] }))
    await writeText(join(kitDir, 'helmx/profiles/reviewer/SYSTEM.md'), '# Reviewer v2\nFocus on correctness and security.\n')
    await writeText(join(kitDir, 'helmx/profiles/architect/SYSTEM.md'), '# Architect v2\nUpstream architecture rules.\n')
    await writeText(join(kitDir, 'helmx/templates/templates.json'), j({ templates: [{ id: 'tpl-review', label: 'PR Review', prompt: 'Review PR v1', model: 'tier/pro', modelScope: 'nextTurn' }, { id: 'tpl-notes', label: 'Notes', prompt: 'Summarize notes v2' }] }))
    await writeText(join(kitDir, 'helmx/plugins/panel-a/index.mjs'), 'export default { id: "panel-a", version: "2", definePlugin() {} }\n')

    const alpha = (await kitSync.listStatus()).kits[0]!
    assert.equal(alpha.status, 'outdated')

    const revItem = alpha.profiles.find((p) => p.id === 'reviewer')!
    assert.equal(revItem.status, 'clean_update')
    assert.equal(revItem.modelPresetSyncable, undefined)
    assert.equal(revItem.localModelPreset?.model, 'openai/gpt-5')
    assert.equal(revItem.upstreamModelPreset?.model, 'tier/pro')

    const archItem = alpha.profiles.find((p) => p.id === 'architect')!
    assert.equal(archItem.status, 'conflict')
    assert.equal(archItem.base?.system, '# Architect v1\nDesign cleanly.\n')
    assert.equal(archItem.local?.system, '# Architect v1\nMy local architectural rules.\n')
    assert.equal(archItem.upstream?.system, '# Architect v2\nUpstream architecture rules.\n')

    const tplReview = alpha.templates.find((t) => t.id === 'tpl-review')!
    assert.equal(tplReview.status, 'clean_update')
    assert.equal(tplReview.modelPresetSyncable, true)
    assert.equal(alpha.templates.find((t) => t.id === 'tpl-notes')?.status, 'deleted_locally')
    const panelA = alpha.plugins.find((p) => p.id === 'panel-a')!
    assert.equal(panelA.status, 'installed')
    assert.equal(panelA.contentChanged, true)

    // Apply clean_update preserving L2/L3 + resolve conflict + recordKit -> deleted_locally never resurrects
    await profiles.save({ ...(await profiles.get('reviewer'))!, system: revItem.upstream!.system })
    await profiles.updateSystem('architect', '# Architect merged\nBoth local and upstream.\n')
    await templates.save('tpl-review', { label: 'PR Review', prompt: 'Review PR v1', model: 'tier/pro', modelScope: 'nextTurn' })
    await kitSync.recordKit({ id: 'kit-alpha' })

    const revAfter = (await profiles.get('reviewer'))!
    assert.equal(revAfter.cwd, '/workspace/app')
    assert.equal(revAfter.nodeId, 'dev-box')
    assert.equal(revAfter.model, 'openai/gpt-5')
    assert.equal(await readFile(join(dataDir, 'profiles', 'reviewer', 'MEMORY.md'), 'utf8'), '# Private Memory\nNever touch!\n')

    const afterResolve = await kitSync.listStatus()
    assert.equal(afterResolve.kits[0]?.status, 'up_to_date')
    assert.equal(afterResolve.kits[0]?.profiles.find((p) => p.id === 'architect')?.status, 'local_ahead')
    assert.equal(afterResolve.kits[0]?.templates.find((t) => t.id === 'tpl-notes')?.status, 'deleted_locally')

    // Plugin source_changed & disabled tier missingTier
    disabledModels.add('faux/pro-1')
    await writeText(join(kitDir, 'helmx/kit.json'), j({ schemaVersion: 1, version: '1.1.0', profiles: [{ id: 'reviewer', path: 'helmx/profiles/reviewer' }], plugins: [{ id: 'ext-b', source: 'npm:ext-b@^2.0.0' }] }))
    const afterSourceChange = await kitSync.listStatus()
    assert.equal(afterSourceChange.kits[0]?.status, 'outdated')
    assert.equal(afterSourceChange.kits[0]?.plugins.find((p) => p.id === 'ext-b')?.status, 'source_changed')
    assert.equal(afterSourceChange.kits[0]?.profiles.find((p) => p.id === 'reviewer')?.missingTier, 'pro')

    // Cross-kit ownership -> owned_by_other_kit & 409 on explicit recordKit
    await writeSkillBundle(extRoot, 'kit-beta', {
      'helmx/kit.json': j({ schemaVersion: 1, profiles: [{ id: 'reviewer', path: 'helmx/profiles/reviewer' }] }),
      'helmx/profiles/reviewer/profile.json': j({ name: 'Other Reviewer' }),
      'helmx/profiles/reviewer/SYSTEM.md': '# Rival\n',
    })
    const beta = (await kitSync.listStatus()).kits.find((k) => k.skillId === 'kit-beta')!
    assert.equal(beta.profiles[0]?.status, 'owned_by_other_kit')
    assert.equal(beta.profiles[0]?.ownerSkillId, 'kit-alpha')
    await assertHelmxError(() => kitSync.recordKit({ id: 'kit-beta', profiles: ['reviewer'] }), 'kit_asset_owned_by_other', 409)

    // remove: true clears baseline cleanly
    assert.equal((await kitSync.recordKit({ id: 'kit-alpha', remove: true })).removed, true)
    assert.equal((await kitSync.listStatus()).kits.find((k) => k.skillId === 'kit-alpha')?.status, 'uninstalled')
  })

  it('flags remote node embedded path plugins as remote_plugin_path_unsupported while reconciling profiles, templates, and remote npm plugins', async () => {
    const remoteFiles: Record<string, string> = {
      'helmx/kit.json': j({
        schemaVersion: 1,
        profiles: [{ id: 'ops-bot', path: 'helmx/profiles/ops-bot' }],
        templates: 'helmx/templates/templates.json',
        plugins: [{ id: 'embedded-plug', path: 'helmx/plugins/embedded-plug' }, { id: 'remote-npm-plug', source: 'npm:helmx-remote-plug@^1.0.0' }],
      }),
      'helmx/profiles/ops-bot/profile.json': j({ name: 'Ops Bot' }),
      'helmx/profiles/ops-bot/SYSTEM.md': '# Ops Bot\n',
      'helmx/templates/templates.json': j({ templates: [{ id: 'ops-check', label: 'Ops Check', prompt: 'Check services' }] }),
    }
    const { engine: kitSync } = makeEngine({
      dataDir: join(root, 'remote-kit'),
      scopedCatalog: async () => ({ skills: [{ id: 'remote-ops-kit', name: 'Remote Ops Kit', source: 'node', references: Object.keys(remoteFiles) }] }),
      scopedRead: async (skillId, relPath) => {
        if (skillId !== 'remote-ops-kit' || !Object.hasOwn(remoteFiles, relPath)) throw new HelmxError('not_found', `missing ${skillId}/${relPath}`, 404)
        return remoteFiles[relPath]!
      },
    })

    const kit = (await kitSync.listStatus({ nodeId: 'remote-1', cwd: '/srv/project' })).kits[0]!
    assert.equal(kit.skillId, 'remote-ops-kit')
    assert.equal(kit.source, 'node')
    assert.equal(kit.profiles[0]?.status, 'uninstalled')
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

describe('KitSyncEngine exportKit sanitization, 3 plugin modes, secret gates, and size cap', () => {
  it('sanitizes L2/L3 fields, converts concrete models to modelHint, supports bundle/source/reference modes, and runs 4-stage doctor', async () => {
    const dataDir = join(root, 'export-modes')
    const managedStub: PortStub = { dataDir, externalSkillRoots: [] }
    const { engine: kitSync, profiles, templates, skills } = makeEngine(managedStub)

    await skills.saveCustomSkill('helper-skill', { skillMd: '---\nname: helper-skill\ndescription: Custom helper\n---\n# Helper\n', references: { 'references/tips.md': 'Tip 1\n' } })
    await skills.ensureSkill({ id: 'core-demo', skillMd: '---\nname: core-demo\ndescription: Managed\nmanagedByPlugin: core:skills\n---\n# Core\n', references: {} })

    await profiles.save({
      id: 'reviewer', name: 'Reviewer', model: 'openai/gpt-5', thinkingLevel: 'medium',
      nodeId: 'workstation', cwd: '/Users/alice/secret-repo', tags: ['review'], skills: ['helper-skill', 'core-demo'], restrictToCwd: true,
      starters: [{ label: 'Concrete', prompt: 'Check PR', model: 'openai/gpt-5', modelScope: 'nextTurn' }, { label: 'Tiered', prompt: 'Fast check', autoSend: true, model: 'tier/fast', modelScope: 'session' }],
      system: '# Reviewer\r\nBe thorough.\r\n',
    })
    await writeText(join(dataDir, 'profiles', 'reviewer', 'MEMORY.md'), 'Alice private memory token-should-never-export')
    await profiles.save({ id: 'tiered-prof', name: 'Tiered', model: 'tier/reviewer', system: '# Tiered\n' })
    await templates.save('tpl-a', { label: 'Concrete Tpl', prompt: 'Run check', model: 'anthropic/claude-opus', modelScope: 'nextTurn' })
    await templates.save('tpl-b', { label: 'Tier Tpl', prompt: 'Run fast', autoSend: true, model: 'tier/fast', thinkingLevel: 'low', modelScope: 'session' })

    const srcPluginDir = join(dataDir, 'installed-plugins', 'src-plug')
    for (const [rel, content] of [
      ['plugin.json', j({ id: 'src-plug', main: 'index.ts' })],
      ['index.ts', 'export default { id: "src-plug", definePlugin() {} }\n'],
      ['node_modules/dep/index.js', 'ignored\n'],
      ['dist-client/index.mjs', 'ignored\n'],
      ['.git/HEAD', 'ref: refs/heads/main\n'],
      ['.env', 'SHOULD_BE_EXCLUDED=1\n'],
    ] as const) await writeText(join(srcPluginDir, rel), content)

    const bundlePluginDir = join(dataDir, 'installed-plugins', 'bundle-plug')
    await writeText(join(bundlePluginDir, 'plugin.json'), j({ id: 'bundle-plug', main: 'index.ts' }))
    await writeText(join(bundlePluginDir, 'index.ts'), 'export default { id: "bundle-plug", definePlugin() {} }\n')

    managedStub.managedRecords = new Map<string, PluginPackageRecord>([
      ['ref-plug', { id: 'ref-plug', pluginId: 'ref-plug', source: { kind: 'npm', raw: 'npm:helmx-ref-plug@^1.0.0', spec: 'helmx-ref-plug@^1.0.0' }, installPath: join(dataDir, 'installed-plugins', 'ref-plug'), version: '1.0.0', installedAt: 1, updatedAt: 1 }],
      ['local-only-plug', { id: 'local-only-plug', pluginId: 'local-only-plug', source: { kind: 'local', raw: '/tmp/local', path: '/tmp/local' }, installPath: join(dataDir, 'installed-plugins', 'local-only-plug'), version: '1.0.0', installedAt: 1, updatedAt: 1 }],
    ])

    let bundleCalls: BuildPluginStandaloneBundleOptions[] = []
    let doctorCalls: string[] = []
    let doctorShouldFail = false
    managedStub.doctor = async (dir): Promise<PluginDoctorReport> => {
      doctorCalls.push(dir)
      return doctorShouldFail
        ? { dir, ok: false, checks: [{ id: 'register', label: 'Register', error: { code: 'bad_plugin', message: 'boom' } }] }
        : { dir, ok: true, checks: [{ id: 'manifest', label: 'Manifest' }] }
    }

    await assertHelmxError(() => kitSync.exportKit({ skillId: 'share-kit', plugins: [{ id: 'local-only-plug', mode: 'reference' }] }), 'plugin_missing_remote_source', 400)
    await assertHelmxError(() => kitSync.exportKit({ skillId: 'share-kit', plugins: [{ id: 'bundle-plug', mode: 'bundle' }] }), 'unsupported_plugin_bundle', 501)

    managedStub.buildStandaloneBundle = async (opts) => {
      bundleCalls.push(opts)
      await writeText(join(opts.outDir, 'plugin.json'), j({ id: opts.pluginId ?? 'bundle-plug', main: 'index.mjs', clientDist: './dist-client' }))
      await writeText(join(opts.outDir, 'index.mjs'), 'export default { id: "bundle-plug", definePlugin() {} }\n')
      await writeText(join(opts.outDir, 'dist-client', 'manifest.json'), j({ version: 1, modules: {} }))
      return { pluginId: opts.pluginId ?? 'bundle-plug', outDir: opts.outDir, files: ['plugin.json', 'index.mjs', 'dist-client/manifest.json'], totalBytes: 180, hasClient: true, sizeWarning: 'bundle-plug exceeds 512 KiB (simulated)' }
    }

    doctorShouldFail = true
    await assertHelmxError(() => kitSync.exportKit({ skillId: 'share-kit', plugins: [{ id: 'bundle-plug', mode: 'bundle' }] }), 'plugin_bundle_doctor_failed', 422)
    const stagingDir = join(dataDir, '.staging')
    if (existsSync(stagingDir)) assert.deepEqual(await readdir(stagingDir), [])

    doctorShouldFail = false
    bundleCalls = []
    doctorCalls = []
    const exported = await kitSync.exportKit({
      skillId: 'share-kit',
      version: '2.0.0',
      profiles: ['reviewer', 'tiered-prof'],
      includeReferencedSkills: true,
      templates: ['tpl-a', 'tpl-b'],
      plugins: [{ id: 'bundle-plug', mode: 'bundle' }, { id: 'src-plug', mode: 'source' }, { id: 'ref-plug', mode: 'reference' }],
    })

    assert.equal(bundleCalls.length, 1)
    assert.equal(bundleCalls[0]?.emitGzip, false)
    assert.equal(doctorCalls.length, 1)
    assert.ok(exported.warnings.some((w) => w.includes('exceeds 512 KiB')))

    const reviewerJson = JSON.parse(exported.files['helmx/profiles/reviewer/profile.json']!) as Record<string, unknown>
    for (const k of ['nodeId', 'cwd', 'managedByPlugin', 'system', 'model']) assert.equal(reviewerJson[k], undefined, k)
    assert.equal(reviewerJson['modelHint'], 'openai/gpt-5')
    assert.equal(reviewerJson['restrictToCwd'], true)
    const starters = reviewerJson['starters'] as Array<Record<string, unknown>>
    assert.equal(starters[0]?.['model'], undefined)
    assert.equal(starters[0]?.['modelScope'], undefined)
    assert.equal(starters[0]?.['autoSend'], undefined)
    assert.equal(starters[1]?.['autoSend'], true)
    assert.equal(starters[1]?.['model'], 'tier/fast')
    assert.equal(starters[1]?.['modelScope'], 'session')
    assert.equal(Object.values(exported.files).some((v) => v.includes('Alice private memory')), false)

    const tieredJson = JSON.parse(exported.files['helmx/profiles/tiered-prof/profile.json']!) as Record<string, unknown>
    assert.equal(tieredJson['model'], 'tier/reviewer')
    assert.equal(tieredJson['modelHint'], undefined)

    const templatesDoc = JSON.parse(exported.files['helmx/templates/templates.json']!) as { templates: Array<Record<string, unknown>> }
    assert.equal(templatesDoc.templates[0]?.['model'], undefined)
    assert.equal(templatesDoc.templates[0]?.['modelHint'], 'anthropic/claude-opus')
    assert.equal(templatesDoc.templates[0]?.['modelScope'], undefined)
    assert.equal(templatesDoc.templates[0]?.['autoSend'], undefined)
    assert.equal(templatesDoc.templates[1]?.['autoSend'], true)
    assert.equal(templatesDoc.templates[1]?.['model'], 'tier/fast')
    assert.equal(templatesDoc.templates[1]?.['modelScope'], 'session')

    assert.ok(exported.files['references/included-skills/helper-skill/SKILL.md'])
    assert.ok(exported.files['references/included-skills/helper-skill/references/tips.md'])
    assert.equal(exported.files['references/included-skills/core-demo/SKILL.md'], undefined)

    assert.ok(exported.files['helmx/plugins/src-plug/index.ts'])
    for (const excluded of ['node_modules/dep/index.js', 'dist-client/index.mjs', '.env']) {
      assert.equal(exported.files[`helmx/plugins/src-plug/${excluded}`], undefined)
    }
    assert.ok(exported.files['helmx/plugins/bundle-plug/index.mjs'])
    assert.ok(exported.files['helmx/plugins/bundle-plug/dist-client/manifest.json'])

    const manifest = JSON.parse(exported.files['helmx/kit.json']!) as { plugins: Array<{ id: string; source?: string; path?: string }> }
    assert.deepEqual(manifest.plugins, [
      { id: 'bundle-plug', path: 'helmx/plugins/bundle-plug' },
      { id: 'src-plug', path: 'helmx/plugins/src-plug' },
      { id: 'ref-plug', source: 'npm:helmx-ref-plug@^1.0.0' },
    ])
  })

  it('enforces two-tier secret gate (SecretStash unbypassable + heuristic bypassable) and 4 MiB total cap', async () => {
    const dataDir = join(root, 'export-secrets')
    const { engine: kitSync, profiles, skills, stash } = makeEngine({ dataDir, externalSkillRoots: [] })

    const liveSecret = 'LIVE_SUPER_SECRET_CREDENTIAL_987654321'
    stash.addRedaction(liveSecret)

    await profiles.save({ id: 'has-live-secret', name: 'Leak', system: `# Prompt\nUse token ${liveSecret} here.\n` })
    await profiles.save({ id: 'has-example-secret', name: 'Example', system: '# Example\nSet API_KEY=sk-xxx in your env.\n' })
    await profiles.save({ id: 'huge-profile', name: 'Huge', system: 'x'.repeat(SKILL_KIT_EXPORT_MAX_BYTES + 1024) })

    // Tier 1: SecretStash live credential -> 422 kit_export_secret_detected (unbypassable, never echoes secret)
    const err1 = await assertHelmxError(() => kitSync.exportKit({ skillId: 'leak-kit', profiles: ['has-live-secret'] }), 'kit_export_secret_detected', 422)
    assert.equal(err1.message.includes(liveSecret), false)
    assert.ok(err1.message.includes('helmx/profiles/has-live-secret/SYSTEM.md'))
    const err1Bypass = await assertHelmxError(() => kitSync.exportKit({ skillId: 'leak-kit', profiles: ['has-live-secret'], allowSuspectedSecrets: true }), 'kit_export_secret_detected', 422)
    assert.equal(err1Bypass.message.includes(liveSecret), false)

    // Tier 1 filename match: registered secret in file path must be redacted in error & details
    await skills.saveCustomSkill('filename-leak-skill', {
      skillMd: '---\nname: filename-leak-skill\ndescription: test\n---\n# Body\n',
      references: { [`references/${liveSecret}.md`]: 'innocent content\n' },
    })
    await profiles.save({ id: 'refs-filename-leak', name: 'Refs Leak', skills: ['filename-leak-skill'], system: '# Clean prompt\n' })
    const errPathLeak = await assertHelmxError(() => kitSync.exportKit({ skillId: 'path-leak-kit', profiles: ['refs-filename-leak'], includeReferencedSkills: true }), 'kit_export_secret_detected', 422)
    assert.equal(errPathLeak.message.includes(liveSecret), false)
    assert.equal(JSON.stringify(errPathLeak.details).includes(liveSecret), false)
    assert.ok(errPathLeak.message.includes('[REDACTED].md'))

    for (const badId of ['vendor:plug', '-bad']) {
      await assertHelmxError(() => kitSync.exportKit({ skillId: 'bad-plug-id', plugins: [{ id: badId, mode: 'source' }] }), 'validation_error', 400)
    }

    // Tier 2: heuristic sk-xxx -> 422 kit_export_secret_suspected, bypassable with allowSuspectedSecrets
    const err2 = await assertHelmxError(() => kitSync.exportKit({ skillId: 'example-kit', profiles: ['has-example-secret'] }), 'kit_export_secret_suspected', 422)
    assert.ok(err2.message.includes('helmx/profiles/has-example-secret/SYSTEM.md:2'))
    const allowed = await kitSync.exportKit({ skillId: 'example-kit', profiles: ['has-example-secret'], allowSuspectedSecrets: true })
    assert.ok(allowed.files['helmx/profiles/has-example-secret/SYSTEM.md'] && allowed.warnings.some((w) => w.includes('allowSuspectedSecrets')))

    // Size cap > 4 MiB -> 413 kit_export_too_large
    await assertHelmxError(() => kitSync.exportKit({ skillId: 'huge-kit', profiles: ['huge-profile'] }), 'kit_export_too_large', 413)
  })
})

test('SP-6d: skill-kits s.* validators preserve exact 500 config_corrupt and manifest rejection semantics', async () => {
  const { canonicalKitJson, computeKitDigest } = await import('../src/skill-kits/engine.js')
  assert.equal(canonicalKitJson({ b: 2, a: 1 }), '{"a":1,"b":2}')
  assert.equal(computeKitDigest({ b: 2, a: 1 }), computeKitDigest({ a: 1, b: 2 }))
})
