/**
 * CLI tests for `skills list/read` scoping (`--current`, `--node`+`--cwd`),
 * and `skills save/delete`.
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
    { id: 'deploy', name: 'Deploy', disableModelInvocation: true, references: ['refs/runbook.md'], source: 'node',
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
    'deploy excluded from automatic suggestions',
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

test('skills save/delete and validation', async (t) => {
  const workDir = useTempDir(t, 'helmx-cli-skills-cwd-')
  await fsp.writeFile(path.join(workDir, 'SKILL.md'), '---\nname: local-skill\ndescription: from file\n---\n# Body\n')
  await fsp.writeFile(path.join(workDir, 'guide.md'), '# Guide\n')

  const { json, rejectJson, lastHit, writes } = await openMockHubCli(t, {
    'PUT /api/skills/my-skill': (body) => ({ body: { id: 'my-skill', name: 'my-skill', references: Object.keys(((body as { references?: Record<string, string> }).references) ?? {}).sort() } }),
    'DELETE /api/skills/my-skill': () => ({ body: { ok: true } }),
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
})
