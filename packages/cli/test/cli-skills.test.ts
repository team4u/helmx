/**
 * CLI tests for `skills list/read` scoping (`--current`, `--node`+`--cwd`),
 * `skills save/delete`, and `skills kits/kits-record/export-kit` (plus `plugin_disabled` surface).
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { assertMatches, checkQueries, openMockHubCli, useTempDir } from './helpers/cli-harness.js'

const CATALOG_OK = {
  nodeId: 'local', cwd: '/srv/work',
  skills: [
    { id: 'helmx-cli', name: 'Helmx CLI', references: [], source: 'data' },
    { id: 'deploy', name: 'Deploy', references: ['refs/runbook.md'], source: 'node',
      origin: { kind: 'project', nodeId: 'local', path: '/srv/work/.helmx/skills/deploy', resolvedDirectory: '/srv/skills/deploy' },
      shadowed: [{ kind: 'hub-custom', nodeId: 'local', path: '/hub/skills/deploy' }] },
  ],
  shadowedNodeSkillIds: ['demo'],
}

test('skills list/read scoping: global, --current, --node, --node+--cwd, local guards, human diagnostics, malformed responses', async (t) => {
  const catalogNodeOnly = { nodeId: 'node-a', skills: [{ id: 'node-shared', name: 'Node Shared', references: [], source: 'node' }], shadowedNodeSkillIds: [] }
  let catalogOverride: unknown = CATALOG_OK
  let readOverride: unknown = { text: '# node skill manual' }

  const cur = (id: string) => ({ extraEnv: { HELMX_CONVERSATION_ID: id } })
  // Unflagged reads ignore HELMX_CONVERSATION_ID. A node scope never inherits it.
  await checkQueries(t, ['skills'], [
    [['list'], '/api/skills', [{ id: 'helmx-cli', name: 'Helmx CLI', references: [] }], cur('7')],
    [['read', 'demo'], '/api/skills/demo', { text: 'hub skill' }, { ...cur('42'), human: [/^hub skill/] }],
    [['list', '--current'], '/api/skills/scoped/catalog?conversationId=42', CATALOG_OK, cur('42')],
    [['list', '--current'], '/api/skills/scoped/catalog?conversationId=5', { ...CATALOG_OK, cwd: '/home/me/proj' }, cur('5')],
    [['list', '--node', 'node-a', '--cwd', '/srv/work'], '/api/skills/scoped/catalog?nodeId=node-a&cwd=%2Fsrv%2Fwork', CATALOG_OK, cur('9')],
    [['list', '--node', 'node-a'], '/api/skills/scoped/catalog?nodeId=node-a', catalogNodeOnly, { human: ['scope: node=node-a\n'] }],
    [['read', 'node-shared', '--node', 'node-a'], '/api/skills/node-shared?nodeId=node-a', { text: '# node machine manual' }, { human: [/^# node machine manual/] }],
    [['read', 'deploy', '--current'], '/api/skills/deploy?conversationId=42', readOverride, { ...cur('42'), human: [/^# node skill manual/] }],
    [['read', 'deploy', '--path', 'refs/runbook.md', '--node', 'node-a', '--cwd', '/srv/work'],
      '/api/skills/deploy?path=refs%2Frunbook.md&nodeId=node-a&cwd=%2Fsrv%2Fwork', { text: 'runbook content' }],
  ])
  const { ok, json, fail, lastHit, rejectJson } = await openMockHubCli(t, {
    'GET /api/skills/scoped/catalog?conversationId=42': () => ({ body: catalogOverride }),
    'GET /api/skills/scoped/catalog?conversationId=7': () => ({ body: { ...CATALOG_OK, cwd: undefined } }),
    'GET /api/skills/deploy?conversationId=42': () => ({ body: readOverride }),
  })

  // human output diagnostics (scope, shadowed, nodeUnavailable)
  catalogOverride = { ...CATALOG_OK, nodeUnavailable: 'node node-a is offline' }
  assertMatches((await ok(['skills', 'list', '--current'], cur('42'))).out, [
    'scope: node=local cwd=/srv/work', 'deploy',
    'deploy source: local /srv/work/.helmx/skills/deploy → /srv/skills/deploy',
    'deploy shadowed: local /hub/skills/deploy',
    'skill entries shadowed by higher-priority sources: demo',
    'node skill library unavailable: node node-a is offline',
  ])

  // malformed server responses fail explicitly
  catalogOverride = { nodeId: 'local', cwd: '/w', skills: 'nope', shadowedNodeSkillIds: [] }
  await fail(['skills', 'list', '--current'], 'invalid_response', cur('42'))
  readOverride = { text: 42 }
  await fail(['skills', 'read', 'deploy', '--current'], 'invalid_response', cur('42'))

  assert.equal((await json(['skills', 'list', '--current'], cur('7')) as { cwd?: string }).cwd, undefined)
  assert.equal(lastHit()?.path, '/api/skills/scoped/catalog?conversationId=7')

  // local guards (zero Hub requests)
  await rejectJson(['skills', 'list'], [
    [['--current'], 'current_conversation_missing'],
    [['--cwd', '/srv/work'], 'missing_required_flag'],
    [['--current', '--node', 'node-a', '--cwd', '/srv/work'], 'conflicting_flags', cur('7')],
    [['--node', '  ', '--cwd', '/srv/work'], 'invalid_flag_value'],
  ])
})

test('skills save/delete, skills kits/kits-record/export-kit, and plugin_disabled surface', async (t) => {
  const workDir = useTempDir(t, 'helmx-cli-skills-cwd-')
  await fsp.writeFile(path.join(workDir, 'SKILL.md'), '---\nname: local-skill\ndescription: from file\n---\n# Body\n')
  await fsp.writeFile(path.join(workDir, 'guide.md'), '# Guide\n')

  const exportedFiles: Record<string, string> = {
    'SKILL.md': '---\nname: "team-kit"\ndescription: "exported"\n---\n# Team Kit\n',
    'helmx/kit.json': `${JSON.stringify({ schemaVersion: 1, profiles: [{ id: 'reviewer', path: 'helmx/profiles/reviewer' }] }, null, 2)}\n`,
    'helmx/profiles/reviewer/profile.json': `${JSON.stringify({ id: 'reviewer', name: 'Reviewer' }, null, 2)}\n`,
    'helmx/profiles/reviewer/SYSTEM.md': '# Reviewer\n',
  }
  const kitsResponse = {
    kits: [
      { skillId: 'team-kit', source: 'agents', version: '1.0.0', status: 'outdated', profiles: [{ id: 'reviewer', status: 'clean_update' }], templates: [{ id: 'triage', status: 'uninstalled' }], plugins: [{ id: 'review-panel', status: 'missing', sourceKey: 'path:helmx/plugins/review-panel' }] },
      { skillId: 'broken-kit', source: 'agents', status: 'invalid_manifest', error: 'bad kit.json', profiles: [], templates: [], plugins: [] },
    ],
  }
  const { ok, json, rejectJson, lastHit, writes } = await openMockHubCli(t, {
    'PUT /api/skills/my-skill': (body) => ({ body: { id: 'my-skill', name: 'my-skill', references: Object.keys(((body as { references?: Record<string, string> }).references) ?? {}).sort() } }),
    'DELETE /api/skills/my-skill': () => ({ body: { ok: true } }),
    'GET /api/skills/kits': () => ({ body: kitsResponse }),
    'GET /api/skills/kits?nodeId=node-a&cwd=%2Fsrv%2Fwork': () => ({ body: kitsResponse }),
    'POST /api/skills/kits/team-kit/record': (body) => ({ body: { ok: true, skillId: 'team-kit', ...(body as object) } }),
    'POST /api/skills/kits/export': () => ({ body: { files: exportedFiles, totalBytes: Object.values(exportedFiles).reduce((a, v) => a + Buffer.byteLength(v, 'utf8'), 0), warnings: ['profile reviewer downgraded concrete model to modelHint'] } }),
  }, { defaultRunOptions: { cwd: workDir } })

  // skills save & delete
  await writes(['skills', 'save', 'my-skill'], 'PUT', '/api/skills/my-skill', [
    [['--skill-md', '---\nname: my-skill\n---\n# Inline\n', '--references', '{"references/a.md":"alpha"}'],
      { skillMd: '---\nname: my-skill\n---\n# Inline\n', references: { 'references/a.md': 'alpha' } }],
    [['--skill-md-file', 'SKILL.md', '--reference-file', 'references/guide.md=guide.md'],
      { skillMd: '---\nname: local-skill\ndescription: from file\n---\n# Body\n', references: { 'references/guide.md': '# Guide\n' } }],
  ])
  assert.deepEqual(await json(['skills', 'delete', 'my-skill']), { ok: true })
  assert.equal(lastHit()?.method, 'DELETE')
  await rejectJson(['skills', 'save', 'my-skill'], [
    [[], 'missing_required_flag'],
    [['--skill-md', '--references', '{}'], 'missing_value'],
    [['--skill-md', 'a', '--skill-md-file', 'SKILL.md'], 'conflicting_flags'],
    [['--skill-md', 'a', '--references', '["not-obj"]'], 'invalid_flag_value'],
    [['--skill-md', 'a', '--reference-file', 'no-equals-sign'], 'invalid_flag_value'],
  ])

  // skills kits / kits-record / export-kit
  assert.deepEqual(await json(['skills', 'kits']), kitsResponse)
  assertMatches((await ok(['skills', 'kits', '--node', 'node-a', '--cwd', '/srv/work'])).out, [
    'team-kit v1.0.0 [agents]: outdated',
    'broken-kit [agents]: invalid_manifest (bad kit.json)',
  ])
  await writes(['skills', 'kits-record', 'team-kit'], 'POST', '/api/skills/kits/team-kit/record', [
    [['--profile', 'reviewer', '--template', 'triage', '--plugin', 'review-panel'],
      { profiles: ['reviewer'], templates: ['triage'], plugins: ['review-panel'] }],
    [['--remove'], { remove: true }],
  ])

  const outDir = path.join(workDir, 'team-kit')
  const exportOut = await json<{ outDir: string; fileCount: number; warnings: string[] }>([
    'skills', 'export-kit', 'team-kit', '--profile', 'reviewer', '--template', 'triage',
    '--plugin', 'panel-a:bundle', '--plugin', 'panel-b:source', '--plugin', 'panel-c:reference=npm:panel-c@^1.0.0', '--plugin', 'panel-d',
    '--with-skills', '--allow-suspected-secrets',
  ])
  assert.deepEqual(lastHit()?.body, {
    skillId: 'team-kit', profiles: ['reviewer'], templates: ['triage'],
    plugins: [{ id: 'panel-a', mode: 'bundle' }, { id: 'panel-b', mode: 'source' }, { id: 'panel-c', mode: 'reference', source: 'npm:panel-c@^1.0.0' }, { id: 'panel-d', mode: 'bundle' }],
    includeReferencedSkills: true, allowSuspectedSecrets: true,
  })
  assert.deepEqual([exportOut.outDir, exportOut.fileCount, exportOut.warnings.length], [outDir, 4, 1])
  assert.equal(await fsp.readFile(path.join(outDir, 'helmx/profiles/reviewer/SYSTEM.md'), 'utf8'), '# Reviewer\n')
  assert.equal(await fsp.readFile(path.join(outDir, 'SKILL.md'), 'utf8'), exportedFiles['SKILL.md'])

  // A target reached through a symlinked ancestor is accepted: files land in the real directory and the containment
  // check compares real paths on both sides (the target directory itself being a symlink stays refused below).
  const realParent = path.join(workDir, 'alias-real')
  await fsp.mkdir(realParent, { recursive: true })
  await fsp.symlink(realParent, path.join(workDir, 'alias-link'), 'junction')
  const aliasOut = await json<{ outDir: string; fileCount: number }>(['skills', 'export-kit', 'alias-link/team-kit'])
  assert.deepEqual([aliasOut.outDir, aliasOut.fileCount], [path.join(workDir, 'alias-link', 'team-kit'), 4])
  assert.equal(await fsp.readFile(path.join(realParent, 'team-kit', 'SKILL.md'), 'utf8'), exportedFiles['SKILL.md'])

  await fsp.symlink(outDir, path.join(workDir, 'sym-out'))
  await rejectJson(['skills', 'export-kit'], [
    [['bad-kit', '--plugin', 'panel-a:zip'], 'invalid_flag_value'],
    [['bad-kit', '--plugin', 'panel-a:source=npm:foo'], 'invalid_flag_value'],
    [['sym-out'], 'invalid_target_dir'],
  ])

  // plugin_disabled rejection verbatim when builtin:skill-kits is disabled
  const offWork = useTempDir(t, 'helmx-cli-kits-off-')
  const disabled = { status: 409, body: { error: { code: 'plugin_disabled', message: 'Plugin builtin:skill-kits is disabled or transitioning', details: { pluginId: 'builtin:skill-kits', phase: 'idle' } } } }
  const offCli = await openMockHubCli(t, {
    'GET /api/skills/kits': () => disabled,
    'POST /api/skills/kits/team-kit/record': () => disabled,
    'POST /api/skills/kits/export': () => disabled,
  }, { defaultRunOptions: { cwd: offWork } })
  await offCli.fail(['skills', 'kits'], 'plugin_disabled', { match: /builtin:skill-kits/ })
  await offCli.fail(['skills', 'kits-record', 'team-kit'], 'plugin_disabled')
  await offCli.fail(['skills', 'export-kit', 'team-kit', '--skill-id', 'team-kit'], 'plugin_disabled')
  await assert.rejects(() => fsp.access(path.join(offWork, 'team-kit', 'SKILL.md')))
  assert.deepEqual(
    offCli.hits.map((h) => `${h.method} ${h.path}`).filter((h) => h.includes('/api/skills/kits')),
    ['GET /api/skills/kits', 'POST /api/skills/kits/team-kit/record', 'POST /api/skills/kits/export'],
  )
})
