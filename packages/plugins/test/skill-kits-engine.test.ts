import assert from 'node:assert/strict'
import { existsSync, lstatSync } from 'node:fs'
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, it, test } from 'vitest'
import {
  HelmxError, SKILL_KIT_EXPORT_MAX_BYTES,
  type BuildPluginStandaloneBundleOptions, type BuildPluginStandaloneBundleResult, type HelmxHostKitSyncApi,
  type KitSyncScope, type ModelTierSpec, type PluginDoctorReport, type PluginPackageRecord, type PluginSummary, type SkillSummary,
} from '@helmx/protocol'
import { cleanupDir, makeTempDir } from '@helmx/test-kit/node'
import { atomicWriteFile, withFileLock } from '@helmx/env-io'
import { SecretStash } from '@helmx/kernel'
import { ProfileService, SkillService, TemplateService } from '@helmx/platform'
import { KitSyncEngine, type KitSyncEngineDeps } from '../src/skill-kits.js'
import { canonicalKitJson, computeKitDigest } from '../src/skill-kits/engine.js'
import { assertRejectsCode } from './helpers/plugin-test-env.js'

interface PortStub {
  readonly dataDir: string; readonly externalSkillRoots?: readonly string[]
  registeredTiers?: Record<string, ModelTierSpec>; disabledModels?: Set<string>
  managedRecords?: Map<string, PluginPackageRecord>
  buildStandaloneBundle?: (o: BuildPluginStandaloneBundleOptions) => Promise<BuildPluginStandaloneBundleResult>
  doctor?: (dir: string) => Promise<PluginDoctorReport>
  scopedCatalog?: (scope: KitSyncScope) => Promise<{ skills: SkillSummary[] }>
  scopedRead?: (skillId: string, relPath: string, scope: KitSyncScope) => Promise<string>
}

interface EngineBundle { engine: KitSyncEngine; profiles: ProfileService; templates: TemplateService; skills: SkillService; stash: SecretStash; plugins: PluginSummary[] }

function makeEngine(stub: PortStub, overrides: Partial<KitSyncEngineDeps> = {}): EngineBundle {
  const b: EngineBundle = {
    engine: undefined as unknown as KitSyncEngine, profiles: new ProfileService(stub.dataDir),
    templates: new TemplateService(stub.dataDir), skills: new SkillService(stub.dataDir, stub.externalSkillRoots ?? []),
    stash: new SecretStash(), plugins: [],
  }
  const kitSync: HelmxHostKitSyncApi = {
    getKitsStatePath: () => join(stub.dataDir, 'kits-state.json'),
    getStagingRoot: () => join(stub.dataDir, '.staging'),
    getInstalledPluginsDir: () => join(stub.dataDir, 'installed-plugins'),
    resolveLocalSkillDir: (skill, scope) => {
      if (skill.origin?.resolvedDirectory !== undefined) return skill.origin.resolvedDirectory
      if (!skill.source || skill.source === 'data') return join(stub.dataDir, 'skills', skill.id)
      if (skill.source === 'agents') {
        for (const r of stub.externalSkillRoots ?? []) {
          const c = join(r, skill.id)
          try { lstatSync(c); return c } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue; throw e }
        }
        return undefined
      }
      return skill.source === 'node' && (scope.nodeId ?? 'local') === 'local' && scope.cwd ? join(scope.cwd, '.helmx', 'skills', skill.id) : undefined
    },
    listSkills: async (scope) => {
      if (scope.nodeId === undefined) return b.skills.list()
      if (!stub.scopedCatalog) throw new HelmxError('unsupported', 'scoped catalog unavailable', 501)
      return (await stub.scopedCatalog(scope)).skills
    },
    readRemoteSkillFile: async (sid, rel, scope) => {
      if (!stub.scopedRead) throw new HelmxError('unsupported', 'scoped reader unavailable', 501)
      return stub.scopedRead(sid.id, rel, scope)
    },
    listTemplates: () => b.templates.list(), containsSecret: (t) => b.stash.containsSecret(t), assertWritable: () => {},
    getRegisteredTiers: () => stub.registeredTiers ?? {}, isModelDisabled: (p, m) => (stub.disabledModels ?? new Set()).has(`${p}/${m}`),
    getManagedPluginRecord: (id) => stub.managedRecords?.get(id), resolvePluginSourceDir: async () => undefined,
    doctorPluginDir: async (d) => stub.doctor?.(d), buildPluginStandaloneBundle: async (o) => stub.buildStandaloneBundle?.(o),
  }
  b.engine = new KitSyncEngine({ kitSync, profiles: b.profiles, listPlugins: () => b.plugins, redact: (t) => b.stash.redact(t), withFileLock, atomicWriteFile, ...overrides })
  return b
}

const writeText = async (p: string, c: string) => { await mkdir(dirname(p), { recursive: true }); await writeFile(p, c, 'utf8') }
async function writeSkillBundle(rootDir: string, skillId: string, files: Record<string, string>) {
  const dir = join(rootDir, skillId)
  await mkdir(dir, { recursive: true })
  if (!Object.hasOwn(files, 'SKILL.md')) await writeText(join(dir, 'SKILL.md'), `---\nname: ${skillId}\ndescription: Test ${skillId}\n---\n# ${skillId}\n`)
  for (const [rel, c] of Object.entries(files)) await writeText(join(dir, rel), c)
  return dir
}
const j = (v: unknown) => JSON.stringify(v)

let root: string
beforeAll(async () => { root = await makeTempDir('helmx-kit-sync-') })
afterAll(async () => { await cleanupDir(root) })

describe('KitSyncEngine manifest boundaries, symlink escape defense, and corrupt state', () => {
  it('validates helmx/kit.json boundaries, rejects escapes/forbidden fields/duplicates, isolates broken kits, and rejects corrupt state', async () => {
    const dataDir = join(root, 'manifest-bounds'), extRoot = join(root, 'manifest-bounds-agents'), outsideDir = join(root, 'manifest-bounds-outside')
    await writeText(join(outsideDir, 'profile.json'), j({ name: 'Escaped' }))
    await writeText(join(outsideDir, 'SYSTEM.md'), '# Escaped\n')
    await writeText(join(outsideDir, 'secret.txt'), 'outside-secret\n')
    const { engine: kitSync } = makeEngine({ dataDir, externalSkillRoots: [extRoot] })

    await writeSkillBundle(extRoot, 'kit-valid', {
      'helmx/kit.json': j({ schemaVersion: 1, version: '1.2.0', profiles: [{ id: 'reviewer', path: 'helmx/profiles/reviewer' }], templates: 'helmx/templates/templates.json', plugins: [{ id: 'review-ui', path: 'helmx/plugins/review-ui' }] }),
      'helmx/profiles/reviewer/profile.json': j({ name: 'Reviewer', tags: ['code'], model: 'tier/reviewer', modelHint: 'openai/gpt-5' }),
      'helmx/profiles/reviewer/SYSTEM.md': '# Reviewer\n',
      'helmx/templates/templates.json': j({ templates: [{ id: 'triage', label: 'Triage', prompt: 'Triage {{issue}}' }] }),
      'helmx/plugins/review-ui/plugin.json': j({ id: 'review-ui', main: 'index.mjs' }),
      'helmx/plugins/review-ui/index.mjs': 'export default { id: "review-ui", definePlugin() {} }\n',
    })

    const broken: Array<[string, Record<string, string>, string]> = [
      ['kit-bad-traversal', { 'helmx/kit.json': j({ schemaVersion: 1, profiles: [{ id: 'p1', path: '../escape' }] }) }, 'kit_manifest_invalid'],
      ['kit-bad-outside-helmx', { 'helmx/kit.json': j({ schemaVersion: 1, templates: 'references/templates.json' }) }, 'kit_manifest_invalid'],
      ['kit-assistant-target', { 'helmx/kit.json': j({ schemaVersion: 1, profiles: [{ id: 'assistant', path: 'helmx/profiles/assistant' }] }) }, 'kit_manifest_invalid'],
      ['kit-bad-plugin-ns', { 'helmx/kit.json': j({ schemaVersion: 1, plugins: [{ id: 'builtin:memory', source: 'npm:spoof' }] }) }, 'kit_manifest_invalid'],
      ['kit-bad-plugin-colon', { 'helmx/kit.json': j({ schemaVersion: 1, plugins: [{ id: 'vendor:plug', source: 'npm:vendor-plug' }] }) }, 'kit_manifest_invalid'],
      ['kit-bad-plugin-dash', { 'helmx/kit.json': j({ schemaVersion: 1, plugins: [{ id: '-bad-plug', source: 'npm:bad-plug' }] }) }, 'kit_manifest_invalid'],
      ['kit-bad-plugin-source', { 'helmx/kit.json': j({ schemaVersion: 1, plugins: [{ id: 'my-plug', source: './local-escape' }] }) }, 'kit_manifest_invalid'],
      ['kit-dup-profile', { 'helmx/kit.json': j({ schemaVersion: 1, profiles: [{ id: 'dup-p', path: 'helmx/profiles/a' }, { id: 'dup-p', path: 'helmx/profiles/b' }] }) }, 'kit_duplicate_asset_id'],
      ['kit-dup-plugin', { 'helmx/kit.json': j({ schemaVersion: 1, plugins: [{ id: 'dup-plug', source: 'npm:pkg-a' }, { id: 'dup-plug', source: 'npm:pkg-b' }] }) }, 'kit_duplicate_asset_id'],
      ['kit-dup-template', { 'helmx/kit.json': j({ schemaVersion: 1, templates: 'helmx/templates/templates.json' }), 'helmx/templates/templates.json': j({ templates: [{ id: 'dup-t', label: 'One', prompt: 'One' }, { id: 'dup-t', label: 'Two', prompt: 'Two' }] }) }, 'kit_duplicate_asset_id'],
      ...(['nodeId', 'cwd', 'managedByPlugin', 'system'] as const).map((field): [string, Record<string, string>, string] => [
        `kit-forbidden-${field}`,
        { 'helmx/kit.json': j({ schemaVersion: 1, profiles: [{ id: 'bad-prof', path: 'helmx/profiles/bad-prof' }] }), 'helmx/profiles/bad-prof/profile.json': j({ name: 'Bad', [field]: 'forbidden-val' }), 'helmx/profiles/bad-prof/SYSTEM.md': '# Body\n' },
        'kit_manifest_invalid',
      ]),
    ]
    for (const [id, files] of broken) await writeSkillBundle(extRoot, id, files)

    const symP = await writeSkillBundle(extRoot, 'kit-sym-profile', { 'helmx/kit.json': j({ schemaVersion: 1, profiles: [{ id: 'sym-p', path: 'helmx/profiles/sym-p' }] }) })
    await mkdir(join(symP, 'helmx', 'profiles'), { recursive: true })
    await symlink(outsideDir, join(symP, 'helmx', 'profiles', 'sym-p'))
    const symPlug = await writeSkillBundle(extRoot, 'kit-sym-plugin-file', { 'helmx/kit.json': j({ schemaVersion: 1, plugins: [{ id: 'sym-plug', path: 'helmx/plugins/sym-plug' }] }), 'helmx/plugins/sym-plug/plugin.json': j({ id: 'sym-plug', main: 'index.mjs' }) })
    await symlink(join(outsideDir, 'secret.txt'), join(symPlug, 'helmx', 'plugins', 'sym-plug', 'leak.txt'))
    await symlink(outsideDir, join(await writeSkillBundle(extRoot, 'kit-sym-helmx', {}), 'helmx'))

    const byId = new Map((await kitSync.listStatus()).kits.map((k) => [k.skillId, k]))
    const valid = byId.get('kit-valid')!
    assert.deepEqual({ status: valid.status, version: valid.version, pId: valid.profiles[0]?.id, mt: valid.profiles[0]?.missingTier, mh: valid.profiles[0]?.modelHint, tId: valid.templates[0]?.id, plId: valid.plugins[0]?.id, plSt: valid.plugins[0]?.status }, {
      status: 'uninstalled', version: '1.2.0', pId: 'reviewer', mt: 'reviewer', mh: 'openai/gpt-5', tId: 'triage', plId: 'review-ui', plSt: 'missing',
    })
    assert.ok(valid.plugins[0]?.resolvedPath?.endsWith('review-ui'))
    for (const [id, , code] of broken) assert.deepEqual([byId.get(id)?.status, byId.get(id)?.errorCode], ['invalid_manifest', code], id)
    for (const id of ['kit-sym-profile', 'kit-sym-plugin-file', 'kit-sym-helmx']) assert.deepEqual([byId.get(id)?.status, byId.get(id)?.errorCode], ['invalid_manifest', 'skill_path_escape'], id)

    await assertRejectsCode(() => kitSync.recordKit({ id: 'kit-dup-profile' }), 'kit_duplicate_asset_id', 400)
    await assertRejectsCode(() => kitSync.recordKit({ id: 'kit-forbidden-nodeId' }), 'kit_manifest_invalid', 400)
    await assertRejectsCode(() => kitSync.recordKit({ id: 'kit-sym-profile' }), 'skill_path_escape', 403)

    const corruptDir = join(root, 'corrupt-state')
    await mkdir(corruptDir, { recursive: true })
    const { engine: cEng } = makeEngine({ dataDir: corruptDir })
    for (const raw of ['{not-json', j({ schemaVersion: 2, kits: {} }), j({ schemaVersion: 1, kits: { demo: { skillId: 'demo', syncedAt: 123, profiles: { p1: { base: { id: 'p1', system: 'hi' } } }, templates: {}, plugins: {} } } })]) {
      await writeFile(join(corruptDir, 'kits-state.json'), raw, 'utf8')
      await assertRejectsCode(() => cEng.listStatus(), 'config_corrupt', 500)
    }
    await assertRejectsCode(() => cEng.recordKit({ id: 'demo', remove: true }), 'config_corrupt', 500)
  })
})

describe('KitSyncEngine 5-state reconciliation, L2/L3 protection, cross-kit ownership & remote node honesty', () => {
  it('handles full sync lifecycle, L2/L3 preservation, zero Web false conflicts, deleted_locally, conflicts, owned_by_other_kit & remote nodes', async () => {
    const dataDir = join(root, 'reconcile'), extRoot = join(root, 'reconcile-agents')
    const disabledModels = new Set<string>()
    const { engine: kitSync, profiles, templates, plugins } = makeEngine({
      dataDir, externalSkillRoots: [extRoot], registeredTiers: { fast: { model: 'faux/fast-1' }, pro: { model: 'faux/pro-1' } }, disabledModels,
    })

    const kitDir = await writeSkillBundle(extRoot, 'kit-alpha', {
      'helmx/kit.json': j({ schemaVersion: 1, version: '1.0.0', profiles: [{ id: 'reviewer', path: 'helmx/profiles/reviewer' }, { id: 'architect', path: 'helmx/profiles/architect' }], templates: 'helmx/templates/templates.json', plugins: [{ id: 'panel-a', path: 'helmx/plugins/panel-a' }, { id: 'ext-b', source: 'npm:ext-b@^1.0.0' }] }),
      'helmx/profiles/reviewer/profile.json': j({ name: 'Code Reviewer', model: 'tier/fast', thinkingLevel: 'low', starters: [{ label: 'Audit', prompt: 'Audit diff', pinToEmpty: true }] }),
      'helmx/profiles/reviewer/SYSTEM.md': '# Reviewer v1\nFocus on correctness.\n',
      'helmx/profiles/architect/profile.json': j({ name: 'Architect', model: 'tier/fast' }),
      'helmx/profiles/architect/SYSTEM.md': '# Architect v1\nDesign cleanly.\n',
      'helmx/templates/templates.json': j({ templates: [{ id: 'tpl-review', label: 'PR Review', prompt: 'Review PR v1', model: 'tier/fast', modelScope: 'nextTurn' }, { id: 'tpl-notes', label: 'Notes', prompt: 'Summarize notes v1' }] }),
      'helmx/plugins/panel-a/plugin.json': j({ id: 'panel-a', main: 'index.mjs' }),
      'helmx/plugins/panel-a/index.mjs': 'export default { id: "panel-a", version: "1", definePlugin() {} }\n',
    })
    await templates.save('tpl-notes', { label: 'My Local Notes', prompt: 'My custom prompt' })

    const init = (await kitSync.listStatus()).kits[0]!
    assert.deepEqual([init.status, init.profiles.find((p) => p.id === 'reviewer')?.status, init.templates.find((t) => t.id === 'tpl-notes')?.status, init.plugins.find((p) => p.id === 'panel-a')?.status], ['uninstalled', 'uninstalled', 'unmanaged_collision', 'missing'])

    await profiles.save({ id: 'reviewer', name: 'Code Reviewer', model: 'tier/fast', thinkingLevel: 'low', starters: [{ label: 'Audit', prompt: 'Audit diff' }], system: '# Reviewer v1\nFocus on correctness.\n' })
    await profiles.save({ id: 'architect', name: 'Architect', model: 'tier/fast', system: '# Architect v1\nDesign cleanly.\n' })
    await templates.save('tpl-review', { label: 'PR Review', prompt: 'Review PR v1', model: 'tier/fast', modelScope: 'nextTurn' })
    await templates.save('tpl-notes', { label: 'Notes', prompt: 'Summarize notes v1' })
    plugins.push(
      { id: 'panel-a', name: 'Panel A', enabled: true, hooks: [], actions: [], tools: [] },
      { id: 'ext-b', name: 'Ext B', enabled: true, hooks: [], actions: [], tools: [], managed: { installId: 'ext-b', installedAt: 1, installedVersion: '1.0.0', source: { kind: 'npm', raw: 'npm:ext-b@^1.0.0', spec: 'ext-b@^1.0.0' } } },
    )
    const rec = await kitSync.recordKit({ id: 'kit-alpha' })
    assert.ok(rec.ok && rec.state?.profiles['reviewer'] && rec.state?.plugins['panel-a']?.embeddedDigest)

    await profiles.save({ id: 'reviewer', name: 'Code Reviewer', model: 'openai/gpt-5', thinkingLevel: 'low', nodeId: 'dev-box', cwd: '/workspace/app', tags: [], restrictToCwd: false, starters: [{ label: 'Audit', prompt: 'Audit diff', pinToEmpty: true }], system: '# Reviewer v1\r\nFocus on correctness.\r\n' })
    await writeText(join(dataDir, 'profiles', 'reviewer', 'MEMORY.md'), '# Private Memory\nNever touch!\n')
    const afterWeb = (await kitSync.listStatus()).kits[0]!
    assert.deepEqual([afterWeb.status, afterWeb.profiles.find((p) => p.id === 'reviewer')?.status], ['up_to_date', 'up_to_date'])

    await profiles.updateSystem('architect', '# Architect v1\nMy local architectural rules.\n')
    await templates.delete('tpl-notes')
    await writeText(join(kitDir, 'helmx/profiles/reviewer/profile.json'), j({ name: 'Code Reviewer', model: 'tier/pro', thinkingLevel: 'medium', starters: [{ label: 'Audit', prompt: 'Audit diff', pinToEmpty: true }] }))
    await writeText(join(kitDir, 'helmx/profiles/reviewer/SYSTEM.md'), '# Reviewer v2\nFocus on correctness and security.\n')
    await writeText(join(kitDir, 'helmx/profiles/architect/SYSTEM.md'), '# Architect v2\nUpstream architecture rules.\n')
    await writeText(join(kitDir, 'helmx/templates/templates.json'), j({ templates: [{ id: 'tpl-review', label: 'PR Review', prompt: 'Review PR v1', model: 'tier/pro', modelScope: 'nextTurn' }, { id: 'tpl-notes', label: 'Notes', prompt: 'Summarize notes v2' }] }))
    await writeText(join(kitDir, 'helmx/plugins/panel-a/index.mjs'), 'export default { id: "panel-a", version: "2", definePlugin() {} }\n')

    const alpha = (await kitSync.listStatus()).kits[0]!
    assert.equal(alpha.status, 'outdated')
    const revItem = alpha.profiles.find((p) => p.id === 'reviewer')!, archItem = alpha.profiles.find((p) => p.id === 'architect')!
    assert.deepEqual([revItem.status, revItem.modelPresetSyncable, revItem.localModelPreset?.model, revItem.upstreamModelPreset?.model], ['clean_update', undefined, 'openai/gpt-5', 'tier/pro'])
    assert.deepEqual([archItem.status, archItem.base?.system, archItem.local?.system, archItem.upstream?.system], ['conflict', '# Architect v1\nDesign cleanly.\n', '# Architect v1\nMy local architectural rules.\n', '# Architect v2\nUpstream architecture rules.\n'])
    assert.deepEqual([alpha.templates.find((t) => t.id === 'tpl-review')?.status, alpha.templates.find((t) => t.id === 'tpl-review')?.modelPresetSyncable, alpha.templates.find((t) => t.id === 'tpl-notes')?.status], ['clean_update', true, 'deleted_locally'])
    assert.deepEqual([alpha.plugins.find((p) => p.id === 'panel-a')?.status, alpha.plugins.find((p) => p.id === 'panel-a')?.contentChanged], ['installed', true])

    await profiles.save({ ...(await profiles.get('reviewer'))!, system: revItem.upstream!.system })
    await profiles.updateSystem('architect', '# Architect merged\nBoth local and upstream.\n')
    await templates.save('tpl-review', { label: 'PR Review', prompt: 'Review PR v1', model: 'tier/pro', modelScope: 'nextTurn' })
    await kitSync.recordKit({ id: 'kit-alpha' })
    const revAfter = (await profiles.get('reviewer'))!
    assert.deepEqual([revAfter.cwd, revAfter.nodeId, revAfter.model, await readFile(join(dataDir, 'profiles', 'reviewer', 'MEMORY.md'), 'utf8')], ['/workspace/app', 'dev-box', 'openai/gpt-5', '# Private Memory\nNever touch!\n'])
    const afterRes = (await kitSync.listStatus()).kits[0]!
    assert.deepEqual([afterRes.status, afterRes.profiles.find((p) => p.id === 'architect')?.status, afterRes.templates.find((t) => t.id === 'tpl-notes')?.status], ['up_to_date', 'local_ahead', 'deleted_locally'])

    disabledModels.add('faux/pro-1')
    await writeText(join(kitDir, 'helmx/kit.json'), j({ schemaVersion: 1, version: '1.1.0', profiles: [{ id: 'reviewer', path: 'helmx/profiles/reviewer' }], plugins: [{ id: 'ext-b', source: 'npm:ext-b@^2.0.0' }] }))
    const afterSrc = (await kitSync.listStatus()).kits[0]!
    assert.deepEqual([afterSrc.status, afterSrc.plugins.find((p) => p.id === 'ext-b')?.status, afterSrc.profiles.find((p) => p.id === 'reviewer')?.missingTier], ['outdated', 'source_changed', 'pro'])

    await writeSkillBundle(extRoot, 'kit-beta', { 'helmx/kit.json': j({ schemaVersion: 1, profiles: [{ id: 'reviewer', path: 'helmx/profiles/reviewer' }] }), 'helmx/profiles/reviewer/profile.json': j({ name: 'Other' }), 'helmx/profiles/reviewer/SYSTEM.md': '# Rival\n' })
    const beta = (await kitSync.listStatus()).kits.find((k) => k.skillId === 'kit-beta')!
    assert.deepEqual([beta.profiles[0]?.status, beta.profiles[0]?.ownerSkillId], ['owned_by_other_kit', 'kit-alpha'])
    await assertRejectsCode(() => kitSync.recordKit({ id: 'kit-beta', profiles: ['reviewer'] }), 'kit_asset_owned_by_other', 409)
    assert.equal((await kitSync.recordKit({ id: 'kit-alpha', remove: true })).removed, true)
    assert.equal((await kitSync.listStatus()).kits.find((k) => k.skillId === 'kit-alpha')?.status, 'uninstalled')

    const remoteFiles: Record<string, string> = {
      'helmx/kit.json': j({ schemaVersion: 1, profiles: [{ id: 'ops-bot', path: 'helmx/profiles/ops-bot' }], templates: 'helmx/templates/templates.json', plugins: [{ id: 'embedded-plug', path: 'helmx/plugins/embedded-plug' }, { id: 'remote-npm-plug', source: 'npm:helmx-remote-plug@^1.0.0' }] }),
      'helmx/profiles/ops-bot/profile.json': j({ name: 'Ops Bot' }), 'helmx/profiles/ops-bot/SYSTEM.md': '# Ops Bot\n',
      'helmx/templates/templates.json': j({ templates: [{ id: 'ops-check', label: 'Ops Check', prompt: 'Check services' }] }),
    }
    const { engine: remEng } = makeEngine({
      dataDir: join(root, 'remote-kit'),
      scopedCatalog: async () => ({ skills: [{ id: 'remote-ops-kit', name: 'Remote Ops Kit', source: 'node', references: Object.keys(remoteFiles) }] }),
      scopedRead: async (sid, rel) => { if (sid !== 'remote-ops-kit' || !Object.hasOwn(remoteFiles, rel)) throw new HelmxError('not_found', rel, 404); return remoteFiles[rel]! },
    })
    const rk = (await remEng.listStatus({ nodeId: 'remote-1', cwd: '/srv/project' })).kits[0]!
    const emb = rk.plugins.find((p) => p.id === 'embedded-plug')!, npmP = rk.plugins.find((p) => p.id === 'remote-npm-plug')!
    assert.deepEqual([rk.skillId, rk.source, rk.profiles[0]?.status, rk.templates[0]?.status, emb.status, emb.resolvedPath, npmP.status, npmP.source], ['remote-ops-kit', 'node', 'uninstalled', 'uninstalled', 'remote_plugin_path_unsupported', undefined, 'missing', 'npm:helmx-remote-plug@^1.0.0'])
    assert.match(emb.diagnostic ?? '', /remote node 'remote-1'/)
  })
})

test('an embedded plugin installed through a symlink alias of its own directory stays installed; another directory is source_changed', async () => {
  const dataDir = join(root, 'alias-installed'), extRoot = join(root, 'alias-installed-agents')
  const { engine: kitSync, plugins } = makeEngine({ dataDir, externalSkillRoots: [extRoot] })
  const kitDir = await writeSkillBundle(extRoot, 'kit-alias', {
    'helmx/kit.json': j({ schemaVersion: 1, plugins: [{ id: 'panel', path: 'helmx/plugins/panel' }] }),
    'helmx/plugins/panel/plugin.json': j({ id: 'panel', main: 'index.mjs' }),
    'helmx/plugins/panel/index.mjs': 'export default { id: "panel", definePlugin() {} }\n',
  })
  // Both sides must be compared as real paths: the installed source is recorded through an alias while the kit's embedded
  // directory is resolved natively, and on Windows the JS `realpathSync` spelling keeps 8.3 short names.
  const alias = join(root, 'alias-installed-link')
  await symlink(join(kitDir, 'helmx', 'plugins', 'panel'), alias, 'junction')
  const elsewhere = await writeSkillBundle(root, 'alias-installed-elsewhere', { 'index.mjs': 'export default {}\n' })
  const installedFrom = (path: string): PluginSummary => ({ id: 'panel', name: 'Panel', enabled: true, hooks: [], actions: [], tools: [], managed: { installId: 'panel', installedVersion: '1.0.0', installedAt: 1, source: { kind: 'local', raw: path, path } } })
  const panelStatus = async () => (await kitSync.listStatus()).kits.find((k) => k.skillId === 'kit-alias')!.plugins.find((p) => p.id === 'panel')!.status

  plugins.push(installedFrom(alias))
  assert.equal(await panelStatus(), 'installed')
  plugins.splice(0, plugins.length, installedFrom(elsewhere))
  assert.equal(await panelStatus(), 'source_changed')
})

describe('KitSyncEngine exportKit sanitization, 3 plugin modes, secret gates, size cap & canonical digest', () => {
  it('sanitizes L2/L3, supports bundle/source/reference + 4-stage doctor, enforces two-tier secret gate & 4 MiB cap', async () => {
    const dataDir = join(root, 'export-modes')
    const stub: PortStub = { dataDir, externalSkillRoots: [] }
    const { engine: kitSync, profiles, templates, skills, stash } = makeEngine(stub)

    await skills.saveCustomSkill('helper-skill', { skillMd: '---\nname: helper-skill\ndescription: Custom\n---\n# Helper\n', references: { 'references/tips.md': 'Tip 1\n' } })
    await skills.ensureSkill({ id: 'core-demo', skillMd: '---\nname: core-demo\ndescription: Managed\nmanagedByPlugin: core:skills\n---\n# Core\n', references: {} })
    await profiles.save({
      id: 'reviewer', name: 'Reviewer', model: 'openai/gpt-5', thinkingLevel: 'medium', nodeId: 'workstation', cwd: '/Users/alice/secret-repo',
      tags: ['review'], skills: ['helper-skill', 'core-demo'], restrictToCwd: true,
      starters: [{ label: 'Concrete', prompt: 'Check PR', model: 'openai/gpt-5', modelScope: 'nextTurn' }, { label: 'Tiered', prompt: 'Fast', autoSend: true, model: 'tier/fast', modelScope: 'session' }],
      system: '# Reviewer\r\nBe thorough.\r\n',
    })
    await writeText(join(dataDir, 'profiles', 'reviewer', 'MEMORY.md'), 'Alice private memory token-should-never-export')
    await profiles.save({ id: 'tiered-prof', name: 'Tiered', model: 'tier/reviewer', system: '# Tiered\n' })
    await templates.save('tpl-a', { label: 'Concrete Tpl', prompt: 'Run check', model: 'anthropic/claude-opus', modelScope: 'nextTurn' })
    await templates.save('tpl-b', { label: 'Tier Tpl', prompt: 'Run fast', autoSend: true, model: 'tier/fast', thinkingLevel: 'low', modelScope: 'session' })

    for (const [rel, c] of [['plugin.json', j({ id: 'src-plug', main: 'index.ts' })], ['index.ts', 'export default { id: "src-plug", definePlugin() {} }\n'], ['node_modules/dep/index.js', 'ig\n'], ['dist-client/index.mjs', 'ig\n'], ['.git/HEAD', 'ref: main\n'], ['.env', 'SECRET=1\n']] as const) {
      await writeText(join(dataDir, 'installed-plugins', 'src-plug', rel), c)
    }
    await writeText(join(dataDir, 'installed-plugins', 'bundle-plug', 'plugin.json'), j({ id: 'bundle-plug', main: 'index.ts' }))
    await writeText(join(dataDir, 'installed-plugins', 'bundle-plug', 'index.ts'), 'export default { id: "bundle-plug", definePlugin() {} }\n')

    stub.managedRecords = new Map<string, PluginPackageRecord>([
      ['ref-plug', { id: 'ref-plug', pluginId: 'ref-plug', source: { kind: 'npm', raw: 'npm:helmx-ref-plug@^1.0.0', spec: 'helmx-ref-plug@^1.0.0' }, installPath: join(dataDir, 'installed-plugins', 'ref-plug'), version: '1.0.0', installedAt: 1, updatedAt: 1 }],
      ['local-only-plug', { id: 'local-only-plug', pluginId: 'local-only-plug', source: { kind: 'local', raw: '/tmp/local', path: '/tmp/local' }, installPath: join(dataDir, 'installed-plugins', 'local-only-plug'), version: '1.0.0', installedAt: 1, updatedAt: 1 }],
    ])

    let bundleCalls: BuildPluginStandaloneBundleOptions[] = [], doctorCalls: string[] = [], doctorShouldFail = false
    stub.doctor = async (dir): Promise<PluginDoctorReport> => {
      doctorCalls.push(dir)
      return doctorShouldFail ? { dir, ok: false, checks: [{ id: 'register', label: 'Register', error: { code: 'bad_plugin', message: 'boom' } }] } : { dir, ok: true, checks: [{ id: 'manifest', label: 'Manifest' }] }
    }
    await assertRejectsCode(() => kitSync.exportKit({ skillId: 'share-kit', plugins: [{ id: 'local-only-plug', mode: 'reference' }] }), 'plugin_missing_remote_source', 400)
    await assertRejectsCode(() => kitSync.exportKit({ skillId: 'share-kit', plugins: [{ id: 'bundle-plug', mode: 'bundle' }] }), 'unsupported_plugin_bundle', 501)

    stub.buildStandaloneBundle = async (o) => {
      bundleCalls.push(o)
      await writeText(join(o.outDir, 'plugin.json'), j({ id: o.pluginId ?? 'bundle-plug', main: 'index.mjs', clientDist: './dist-client' }))
      await writeText(join(o.outDir, 'index.mjs'), 'export default { id: "bundle-plug", definePlugin() {} }\n')
      await writeText(join(o.outDir, 'dist-client', 'manifest.json'), j({ version: 1, modules: {} }))
      return { pluginId: o.pluginId ?? 'bundle-plug', outDir: o.outDir, files: ['plugin.json', 'index.mjs', 'dist-client/manifest.json'], totalBytes: 180, hasClient: true, sizeWarning: 'bundle-plug exceeds 512 KiB (simulated)' }
    }
    doctorShouldFail = true
    await assertRejectsCode(() => kitSync.exportKit({ skillId: 'share-kit', plugins: [{ id: 'bundle-plug', mode: 'bundle' }] }), 'plugin_bundle_doctor_failed', 422)
    if (existsSync(join(dataDir, '.staging'))) assert.deepEqual(await readdir(join(dataDir, '.staging')), [])

    doctorShouldFail = false; bundleCalls = []; doctorCalls = []
    const exp = await kitSync.exportKit({ skillId: 'share-kit', version: '2.0.0', profiles: ['reviewer', 'tiered-prof'], includeReferencedSkills: true, templates: ['tpl-a', 'tpl-b'], plugins: [{ id: 'bundle-plug', mode: 'bundle' }, { id: 'src-plug', mode: 'source' }, { id: 'ref-plug', mode: 'reference' }] })
    assert.deepEqual([bundleCalls.length, bundleCalls[0]?.emitGzip, doctorCalls.length], [1, false, 1])
    assert.ok(exp.warnings.some((w) => w.includes('exceeds 512 KiB')))

    const revJson = JSON.parse(exp.files['helmx/profiles/reviewer/profile.json']!) as Record<string, unknown>
    for (const k of ['nodeId', 'cwd', 'managedByPlugin', 'system', 'model']) assert.equal(revJson[k], undefined, k)
    assert.deepEqual([revJson['modelHint'], revJson['restrictToCwd']], ['openai/gpt-5', true])
    const st = revJson['starters'] as Array<Record<string, unknown>>
    assert.deepEqual([st[0]?.['model'], st[0]?.['modelScope'], st[0]?.['autoSend'], st[1]?.['autoSend'], st[1]?.['model'], st[1]?.['modelScope']], [undefined, undefined, undefined, true, 'tier/fast', 'session'])
    assert.equal(Object.values(exp.files).some((v) => v.includes('Alice private memory')), false)
    const tieredJson = JSON.parse(exp.files['helmx/profiles/tiered-prof/profile.json']!) as Record<string, unknown>
    assert.deepEqual([tieredJson['model'], tieredJson['modelHint']], ['tier/reviewer', undefined])
    const tpls = (JSON.parse(exp.files['helmx/templates/templates.json']!) as { templates: Array<Record<string, unknown>> }).templates
    assert.deepEqual([tpls[0]?.['model'], tpls[0]?.['modelHint'], tpls[0]?.['modelScope'], tpls[0]?.['autoSend'], tpls[1]?.['autoSend'], tpls[1]?.['model'], tpls[1]?.['modelScope']], [undefined, 'anthropic/claude-opus', undefined, undefined, true, 'tier/fast', 'session'])
    assert.ok(exp.files['references/included-skills/helper-skill/SKILL.md'] && exp.files['references/included-skills/helper-skill/references/tips.md'] && !exp.files['references/included-skills/core-demo/SKILL.md'])
    assert.ok(exp.files['helmx/plugins/src-plug/index.ts'] && exp.files['helmx/plugins/bundle-plug/index.mjs'] && exp.files['helmx/plugins/bundle-plug/dist-client/manifest.json'])
    for (const excl of ['node_modules/dep/index.js', 'dist-client/index.mjs', '.env']) assert.equal(exp.files[`helmx/plugins/src-plug/${excl}`], undefined)
    assert.deepEqual((JSON.parse(exp.files['helmx/kit.json']!) as { plugins: unknown[] }).plugins, [
      { id: 'bundle-plug', path: 'helmx/plugins/bundle-plug' }, { id: 'src-plug', path: 'helmx/plugins/src-plug' }, { id: 'ref-plug', source: 'npm:helmx-ref-plug@^1.0.0' },
    ])

    // Two-tier secret gate & 4 MiB cap
    const liveSecret = 'LIVE_SUPER_SECRET_CREDENTIAL_987654321'
    stash.addRedaction(liveSecret)
    await profiles.save({ id: 'has-live-secret', name: 'Leak', system: `# Prompt\nUse token ${liveSecret} here.\n` })
    await profiles.save({ id: 'has-example-secret', name: 'Example', system: '# Example\nSet API_KEY=sk-xxx in your env.\n' })
    await profiles.save({ id: 'huge-profile', name: 'Huge', system: 'x'.repeat(SKILL_KIT_EXPORT_MAX_BYTES + 1024) })

    const err1 = await assertRejectsCode(() => kitSync.exportKit({ skillId: 'leak-kit', profiles: ['has-live-secret'] }), 'kit_export_secret_detected', 422)
    assert.ok(!err1.message.includes(liveSecret) && err1.message.includes('helmx/profiles/has-live-secret/SYSTEM.md'))
    const err1b = await assertRejectsCode(() => kitSync.exportKit({ skillId: 'leak-kit', profiles: ['has-live-secret'], allowSuspectedSecrets: true }), 'kit_export_secret_detected', 422)
    assert.equal(err1b.message.includes(liveSecret), false)

    await skills.saveCustomSkill('filename-leak-skill', { skillMd: '---\nname: filename-leak-skill\ndescription: test\n---\n# Body\n', references: { [`references/${liveSecret}.md`]: 'innocent\n' } })
    await profiles.save({ id: 'refs-filename-leak', name: 'Refs', skills: ['filename-leak-skill'], system: '# Clean\n' })
    const errPath = await assertRejectsCode(() => kitSync.exportKit({ skillId: 'path-leak', profiles: ['refs-filename-leak'], includeReferencedSkills: true }), 'kit_export_secret_detected', 422)
    assert.ok(!errPath.message.includes(liveSecret) && !JSON.stringify(errPath.details).includes(liveSecret) && errPath.message.includes('[REDACTED].md'))

    for (const badId of ['vendor:plug', '-bad']) await assertRejectsCode(() => kitSync.exportKit({ skillId: 'bad', plugins: [{ id: badId, mode: 'source' }] }), 'validation_error', 400)

    const err2 = await assertRejectsCode(() => kitSync.exportKit({ skillId: 'ex', profiles: ['has-example-secret'] }), 'kit_export_secret_suspected', 422)
    assert.ok(err2.message.includes('helmx/profiles/has-example-secret/SYSTEM.md:2'))
    const allowed = await kitSync.exportKit({ skillId: 'ex', profiles: ['has-example-secret'], allowSuspectedSecrets: true })
    assert.ok(allowed.files['helmx/profiles/has-example-secret/SYSTEM.md'] && allowed.warnings.some((w) => w.includes('allowSuspectedSecrets')))
    await assertRejectsCode(() => kitSync.exportKit({ skillId: 'huge', profiles: ['huge-profile'] }), 'kit_export_too_large', 413)
  })
})

test('SP-6d: canonicalKitJson & computeKitDigest determinism', () => {
  assert.equal(canonicalKitJson({ b: 2, a: 1 }), '{"a":1,"b":2}')
  assert.equal(computeKitDigest({ b: 2, a: 1 }), computeKitDigest({ a: 1, b: 2 }))
})
