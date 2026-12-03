/**
 * CLI tests for `skills list/read` scoping flags (`--current`, `--node`+`--cwd`):
 * - No scope flags keeps the Hub global semantics (GET /api/skills).
 * - --current reads HELMX_CONVERSATION_ID, resolves the conversation's (nodeId, cwd) via
 *   GET /api/conversations/:id, then calls GET /api/skills/scoped/catalog or GET /api/skills/:id
 *   with explicit coordinates only; missing env / missing workspace cwd fail explicitly.
 * - Explicit --node+--cwd travel in query parameters verbatim (trusted CLI surface).
 * - Local validation: --node/--cwd pair enforcement, mutual exclusion with --current, empty values.
 * - Boundary validation: malformed scoped catalog / read responses fail explicitly.
 * - Human vs --json rendering for the scoped catalog (scope line, shadowed ids, nodeUnavailable).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import {
  makeCliEnv,
  parseCliError,
  runCliCaptured,
  startMockHub,
  useTempDir,
} from './helpers/cli-harness.js'

const CONVERSATION_42 = 'GET /api/conversations/42?limit=1'
const CONVERSATION_42_BODY = { id: 42, title: 'work', nodeId: 'node-a', cwd: '/srv/work' }

const CATALOG_OK = {
  nodeId: 'local',
  cwd: '/srv/work',
  skills: [
    { id: 'helmx-cli', name: 'Helmx CLI', references: [], source: 'data' },
    { id: 'deploy', name: 'Deploy', references: ['refs/runbook.md'], source: 'node' },
  ],
  shadowedNodeSkillIds: ['demo'],
}

test('skills list without scope flags keeps Hub global GET semantics', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-skills-')
  const hub = await startMockHub(
    {
      'GET /api/skills': () => ({ body: [{ id: 'helmx-cli', name: 'Helmx CLI', references: [] }] }),
    },
    { autoRegisterCleanup: t },
  )
  // HELMX_CONVERSATION_ID present must NOT reroute an unflagged call
  const env = makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '7' })
  const r = await runCliCaptured(['skills', 'list', '--json'], env)
  assert.equal(r.code, 0, r.err)
  assert.equal(hub.hits.filter((h) => h.path.includes('/api/skills/scoped/catalog')).length, 0)
  assert.equal(hub.hits.filter((h) => h.path.includes('/api/actions/')).length, 0)
  assert.deepEqual(JSON.parse(r.out), [{ id: 'helmx-cli', name: 'Helmx CLI', references: [] }])
})

test('skills list --current resolves conversation coordinates and requests scoped catalog explicitly', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-skills-')
  const hub = await startMockHub(
    {
      'GET /api/conversations/42?limit=1': () => ({ body: { id: 42, title: 'work', nodeId: 'node-a', cwd: '/srv/work' } }),
      'GET /api/skills/scoped/catalog?nodeId=node-a&cwd=%2Fsrv%2Fwork': () => ({ body: CATALOG_OK }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '42' })
  const r = await runCliCaptured(['skills', 'list', '--current', '--json'], env)
  assert.equal(r.code, 0, r.err)
  const hit = hub.hits.find((h) => h.method === 'GET' && h.path.startsWith('/api/skills/scoped/catalog?'))
  assert.ok(hit, 'GET /api/skills/scoped/catalog must be called')
  const params = new URL(`http://hub${hit!.path}`).searchParams
  assert.equal(params.get('nodeId'), 'node-a')
  assert.equal(params.get('cwd'), '/srv/work')
  assert.deepEqual(JSON.parse(r.out), CATALOG_OK)
})

test('skills list --current defaults a missing conversation nodeId to local', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-skills-')
  const hub = await startMockHub(
    {
      'GET /api/conversations/5?limit=1': () => ({ body: { id: 5, title: 'local chat', cwd: '/home/me/proj' } }),
      'GET /api/skills/scoped/catalog?nodeId=local&cwd=%2Fhome%2Fme%2Fproj': () => ({ body: CATALOG_OK }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '5' })
  const r = await runCliCaptured(['skills', 'list', '--current', '--json'], env)
  assert.equal(r.code, 0, r.err)
  const hit = hub.hits.find((h) => h.path.startsWith('/api/skills/scoped/catalog?'))!
  const params = new URL(`http://hub${hit.path}`).searchParams
  assert.equal(params.get('nodeId'), 'local')
  assert.equal(params.get('cwd'), '/home/me/proj')
})

test('skills list --current fails explicitly when the conversation has no bound cwd', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-skills-')
  const hub = await startMockHub(
    {
      'GET /api/conversations/7?limit=1': () => ({ body: { id: 7, title: 'bare', cwd: '' } }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '7' })
  const r = await runCliCaptured(['skills', 'list', '--current', '--json'], env)
  assert.notEqual(r.code, 0)
  assert.equal(parseCliError(r).code, 'conversation_without_cwd')
  assert.equal(hub.hits.filter((h) => h.path.includes('/api/skills/')).length, 0)
})

test('skills list --current without HELMX_CONVERSATION_ID fails explicitly', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-skills-')
  const hub = await startMockHub({}, { autoRegisterCleanup: t })
  const r = await runCliCaptured(['skills', 'list', '--current', '--json'], makeCliEnv(hub.url, dir))
  assert.notEqual(r.code, 0)
  assert.equal(parseCliError(r).code, 'current_conversation_missing')
  assert.equal(hub.hits.length, 0)
})

test('skills list --node+--cwd sends explicit query coordinates without conversationId', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-skills-')
  const hub = await startMockHub(
    {
      'GET /api/skills/scoped/catalog?nodeId=node-a&cwd=%2Fsrv%2Fwork': () => ({ body: CATALOG_OK }),
    },
    { autoRegisterCleanup: t },
  )
  // Even inside a managed turn, explicit coordinates never attach conversation context
  const env = makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '9' })
  const r = await runCliCaptured(['skills', 'list', '--node', 'node-a', '--cwd', '/srv/work', '--json'], env)
  assert.equal(r.code, 0, r.err)
  const hit = hub.hits.find((h) => h.path.startsWith('/api/skills/scoped/catalog?'))!
  const params = new URL(`http://hub${hit.path}`).searchParams
  assert.equal(params.get('nodeId'), 'node-a')
  assert.equal(params.get('cwd'), '/srv/work')
  assert.equal(params.get('conversationId'), null)
})

test('skills list --node works standalone without --cwd; --cwd alone without --node fails explicitly', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-skills-')
  const catalogNodeOnly = {
    nodeId: 'node-a',
    skills: [{ id: 'node-shared', name: 'Node Shared', references: [], source: 'node' }],
    shadowedNodeSkillIds: [],
  }
  const hub = await startMockHub(
    {
      'GET /api/skills/scoped/catalog?nodeId=node-a': () => ({ body: catalogNodeOnly }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)
  const onlyNode = await runCliCaptured(['skills', 'list', '--node', 'node-a', '--json'], env)
  assert.equal(onlyNode.code, 0, onlyNode.err)
  const hit = hub.hits.find((h) => h.path.startsWith('/api/skills/scoped/catalog?'))!
  const params = new URL(`http://hub${hit.path}`).searchParams
  assert.equal(params.get('nodeId'), 'node-a')
  assert.equal(params.get('cwd'), null)
  assert.deepEqual(JSON.parse(onlyNode.out), catalogNodeOnly)

  const humanNode = await runCliCaptured(['skills', 'list', '--node', 'node-a'], env)
  assert.equal(humanNode.code, 0, humanNode.err)
  assert.ok(humanNode.out.includes('scope: node=node-a\n'), humanNode.out)

  const onlyCwd = await runCliCaptured(['skills', 'list', '--cwd', '/srv/work', '--json'], env)
  assert.equal(parseCliError(onlyCwd).code, 'missing_required_flag')
  assert.equal(hub.hits.length, 2, '--cwd without --node never hits the server')
})

test('skills read --node works standalone without --cwd', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-skills-')
  const hub = await startMockHub(
    { 'GET /api/skills/node-shared?nodeId=node-a': () => ({ body: { text: '# node machine manual' } }) },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)
  const r = await runCliCaptured(['skills', 'read', 'node-shared', '--node', 'node-a'], env)
  assert.equal(r.code, 0, r.err)
  assert.ok(r.out.startsWith('# node machine manual'))
  const hit = hub.hits.find((h) => h.path.startsWith('/api/skills/node-shared'))!
  const params = new URL(`http://hub${hit.path}`).searchParams
  assert.equal(params.get('nodeId'), 'node-a')
  assert.equal(params.get('cwd'), null)
})

test('skills list --current conflicts with explicit --node/--cwd', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-skills-')
  const hub = await startMockHub({}, { autoRegisterCleanup: t })
  const env = makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '7' })
  const r = await runCliCaptured(['skills', 'list', '--current', '--node', 'node-a', '--cwd', '/srv/work', '--json'], env)
  assert.equal(parseCliError(r).code, 'conflicting_flags')
  assert.equal(hub.hits.length, 0)
})

test('skills list rejects empty --node/--cwd values locally', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-skills-')
  const hub = await startMockHub({}, { autoRegisterCleanup: t })
  const env = makeCliEnv(hub.url, dir)
  const r = await runCliCaptured(['skills', 'list', '--node', '  ', '--cwd', '/srv/work', '--json'], env)
  assert.equal(parseCliError(r).code, 'invalid_flag_value')
  assert.equal(hub.hits.length, 0)
})

test('skills list human output renders scope, shadowed ids, and nodeUnavailable diagnostics', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-skills-')
  const hub = await startMockHub(
    {
      [CONVERSATION_42]: () => ({ body: CONVERSATION_42_BODY }),
      'GET /api/skills/scoped/catalog?nodeId=node-a&cwd=%2Fsrv%2Fwork': () => ({
        body: { ...CATALOG_OK, nodeUnavailable: 'node node-a is offline' },
      }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '42' })
  const r = await runCliCaptured(['skills', 'list', '--current'], env)
  assert.equal(r.code, 0, r.err)
  assert.ok(r.out.includes('scope: node=local cwd=/srv/work'), r.out)
  assert.ok(r.out.includes('deploy'), 'merged skill table must list node skills')
  assert.ok(r.out.includes('node skills shadowed by same-name Hub/agents versions: demo'), r.out)
  assert.ok(r.out.includes('node skill library unavailable: node node-a is offline'), r.out)
})

test('skills list fails explicitly on malformed scoped catalog responses', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-skills-')
  const hub = await startMockHub(
    {
      [CONVERSATION_42]: () => ({ body: CONVERSATION_42_BODY }),
      'GET /api/skills/scoped/catalog?nodeId=node-a&cwd=%2Fsrv%2Fwork': () => ({
        body: { nodeId: 'local', cwd: '/w', skills: 'nope', shadowedNodeSkillIds: [] },
      }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '42' })
  const r = await runCliCaptured(['skills', 'list', '--current', '--json'], env)
  assert.notEqual(r.code, 0)
  assert.equal(parseCliError(r).code, 'invalid_response')
})

test('skills read --current requests GET /api/skills/:id with resolved coordinates and prints text', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-skills-')
  const hub = await startMockHub(
    {
      'GET /api/conversations/42?limit=1': () => ({ body: { id: 42, title: 'work', nodeId: 'node-a', cwd: '/srv/work' } }),
      'GET /api/skills/deploy?nodeId=node-a&cwd=%2Fsrv%2Fwork': () => ({ body: { text: '# node skill manual' } }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '42' })
  const r = await runCliCaptured(['skills', 'read', 'deploy', '--current'], env)
  assert.equal(r.code, 0, r.err)
  assert.ok(r.out.startsWith('# node skill manual'))
  const hit = hub.hits.find((h) => h.path.startsWith('/api/skills/deploy'))!
  const params = new URL(`http://hub${hit.path}`).searchParams
  assert.equal(params.get('nodeId'), 'node-a')
  assert.equal(params.get('cwd'), '/srv/work')
})

test('skills read --node+--cwd passes path in query params; --json echoes {text}', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-skills-')
  const hub = await startMockHub(
    {
      'GET /api/skills/deploy?path=refs%2Frunbook.md&nodeId=node-a&cwd=%2Fsrv%2Fwork': () => ({
        body: { text: 'runbook content' },
      }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)
  const r = await runCliCaptured(
    ['skills', 'read', 'deploy', '--path', 'refs/runbook.md', '--node', 'node-a', '--cwd', '/srv/work', '--json'],
    env,
  )
  assert.equal(r.code, 0, r.err)
  const hit = hub.hits.find((h) => h.path.startsWith('/api/skills/deploy'))!
  const params = new URL(`http://hub${hit.path}`).searchParams
  assert.equal(params.get('nodeId'), 'node-a')
  assert.equal(params.get('cwd'), '/srv/work')
  assert.equal(params.get('path'), 'refs/runbook.md')
  assert.deepEqual(JSON.parse(r.out), { text: 'runbook content' })
})

test('skills read scoped fails explicitly on malformed responses', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-skills-')
  const hub = await startMockHub(
    {
      [CONVERSATION_42]: () => ({ body: CONVERSATION_42_BODY }),
      'GET /api/skills/deploy?nodeId=node-a&cwd=%2Fsrv%2Fwork': () => ({ body: { text: 42 } }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '42' })
  const r = await runCliCaptured(['skills', 'read', 'deploy', '--current', '--json'], env)
  assert.notEqual(r.code, 0)
  assert.equal(parseCliError(r).code, 'invalid_response')
})

test('skills read stays on GET /api/skills/:id when no scope flags are passed', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-skills-')
  const hub = await startMockHub(
    {
      'GET /api/skills/demo': () => ({ body: { text: 'hub skill' } }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir, { HELMX_CONVERSATION_ID: '42' })
  const r = await runCliCaptured(['skills', 'read', 'demo'], env)
  assert.equal(r.code, 0, r.err)
  assert.ok(r.out.startsWith('hub skill'))
  assert.equal(hub.hits.filter((h) => h.path.includes('/api/actions/')).length, 0)
})

test('skills save & delete CLI: sends PUT/DELETE /api/skills/:id, loads local files relative to cwd, and rejects bad flags client-side', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-skills-crud-')
  const workDir = useTempDir(t, 'helmx-cli-skills-cwd-')
  await fsp.writeFile(path.join(workDir, 'SKILL.md'), '---\nname: local-skill\ndescription: from file\n---\n# Body\n', 'utf8')
  await fsp.writeFile(path.join(workDir, 'guide.md'), '# Guide\n', 'utf8')

  const hub = await startMockHub(
    {
      'PUT /api/skills/my-skill': (body) => ({
        body: {
          id: 'my-skill',
          name: 'my-skill',
          references: Object.keys(((body as { references?: Record<string, string> }).references) ?? {}).sort(),
        },
      }),
      'DELETE /api/skills/my-skill': () => ({ body: { ok: true } }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  // 1. Inline --skill-md + --references JSON
  const inlineRes = await runCliCaptured(
    [
      'skills',
      'save',
      'my-skill',
      '--skill-md',
      '---\nname: my-skill\n---\n# Inline\n',
      '--references',
      '{"references/a.md":"alpha"}',
      '--json',
    ],
    env,
    { cwd: workDir },
  )
  assert.equal(inlineRes.code, 0, inlineRes.err)
  assert.deepEqual(hub.hits[0]?.body, {
    skillMd: '---\nname: my-skill\n---\n# Inline\n',
    references: { 'references/a.md': 'alpha' },
  })

  // 2. Local files via --skill-md-file + --reference-file resolved against ctx.cwd
  const fileRes = await runCliCaptured(
    [
      'skills',
      'save',
      'my-skill',
      '--skill-md-file',
      'SKILL.md',
      '--reference-file',
      'references/guide.md=guide.md',
      '--json',
    ],
    env,
    { cwd: workDir },
  )
  assert.equal(fileRes.code, 0, fileRes.err)
  assert.deepEqual(hub.hits[1]?.body, {
    skillMd: '---\nname: local-skill\ndescription: from file\n---\n# Body\n',
    references: { 'references/guide.md': '# Guide\n' },
  })

  // 3. DELETE /api/skills/my-skill
  const delRes = await runCliCaptured(['skills', 'delete', 'my-skill', '--json'], env, { cwd: workDir })
  assert.equal(delRes.code, 0, delRes.err)
  assert.deepEqual(JSON.parse(delRes.out), { ok: true })
  assert.equal(hub.hits[2]?.method, 'DELETE')
  assert.equal(hub.hits[2]?.path, '/api/skills/my-skill')

  // 4. Client-side validation rejects conflicting / missing / malformed flags without contacting Hub
  const hitsBeforeBad = hub.hits.length
  const badCases: Array<{ argv: string[]; code: string }> = [
    { argv: ['skills', 'save', 'my-skill'], code: 'missing_required_flag' },
    { argv: ['skills', 'save', 'my-skill', '--skill-md', '--references', '{}'], code: 'missing_value' },
    { argv: ['skills', 'save', 'my-skill', '--skill-md', 'a', '--skill-md-file', 'SKILL.md'], code: 'conflicting_flags' },
    { argv: ['skills', 'save', 'my-skill', '--skill-md', 'a', '--references', '["not-obj"]'], code: 'invalid_flag_value' },
    { argv: ['skills', 'save', 'my-skill', '--skill-md', 'a', '--reference-file', 'no-equals-sign'], code: 'invalid_flag_value' },
  ]
  for (const tc of badCases) {
    const res = await runCliCaptured([...tc.argv, '--json'], env, { cwd: workDir })
    assert.equal(res.code, 1, `expected failure for ${tc.argv.join(' ')}`)
    assert.equal(parseCliError(res).code, tc.code)
  }
  assert.equal(hub.hits.length, hitsBeforeBad)
})

test('skills kits / kits-record / export-kit CLI: queries kits, records baselines, writes exported UTF-8 files atomically, and enforces client-side guards', { timeout: 60_000 }, async (t) => {
  // These commands keep their original paths/flags/output; the Hub side is the `builtin:skill-kits` plugin
  // (protocol `SKILL_KITS_OPERATIONS` delegate), so the mocked `/api/skills/kits*` endpoints stand in for it.
  const dir = useTempDir(t, 'helmx-cli-kits-')
  const workDir = useTempDir(t, 'helmx-cli-kits-out-')
  const exportedFiles: Record<string, string> = {
    'SKILL.md': '---\nname: "team-kit"\ndescription: "exported"\n---\n# Team Kit\n',
    'helmx/kit.json': JSON.stringify({ schemaVersion: 1, profiles: [{ id: 'reviewer', path: 'helmx/profiles/reviewer' }] }, null, 2) + '\n',
    'helmx/profiles/reviewer/profile.json': JSON.stringify({ id: 'reviewer', name: 'Reviewer' }, null, 2) + '\n',
    'helmx/profiles/reviewer/SYSTEM.md': '# Reviewer\n',
  }
  const kitsResponse = {
    kits: [
      {
        skillId: 'team-kit',
        source: 'agents',
        version: '1.0.0',
        status: 'outdated',
        profiles: [{ id: 'reviewer', status: 'clean_update' }],
        templates: [{ id: 'triage', status: 'uninstalled' }],
        plugins: [{ id: 'review-panel', status: 'missing', sourceKey: 'path:helmx/plugins/review-panel' }],
      },
      {
        skillId: 'broken-kit',
        source: 'agents',
        status: 'invalid_manifest',
        error: 'bad kit.json',
        profiles: [],
        templates: [],
        plugins: [],
      },
    ],
  }

  const hub = await startMockHub(
    {
      'GET /api/skills/kits': () => ({ body: kitsResponse }),
      'GET /api/skills/kits?nodeId=node-a&cwd=%2Fsrv%2Fwork': () => ({ body: kitsResponse }),
      'POST /api/skills/kits/team-kit/record': (body) => ({
        body: { ok: true, skillId: 'team-kit', ...(body as Record<string, unknown>) },
      }),
      'POST /api/skills/kits/export': () => ({
        body: {
          files: exportedFiles,
          totalBytes: Object.values(exportedFiles).reduce((acc, v) => acc + Buffer.byteLength(v, 'utf8'), 0),
          warnings: ['profile reviewer downgraded concrete model to modelHint'],
        },
      }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  // 1. skills kits (JSON & human & scoped)
  const kitsJson = await runCliCaptured(['skills', 'kits', '--json'], env)
  assert.equal(kitsJson.code, 0, kitsJson.err)
  assert.deepEqual(JSON.parse(kitsJson.out), kitsResponse)

  const kitsHuman = await runCliCaptured(['skills', 'kits', '--node', 'node-a', '--cwd', '/srv/work'], env)
  assert.equal(kitsHuman.code, 0, kitsHuman.err)
  assert.ok(kitsHuman.out.includes('team-kit v1.0.0 [agents]: outdated'), kitsHuman.out)
  assert.ok(kitsHuman.out.includes('broken-kit [agents]: invalid_manifest (bad kit.json)'), kitsHuman.out)

  // 2. skills kits-record (filters + --remove)
  const recRes = await runCliCaptured(
    ['skills', 'kits-record', 'team-kit', '--profile', 'reviewer', '--template', 'triage', '--plugin', 'review-panel', '--json'],
    env,
  )
  assert.equal(recRes.code, 0, recRes.err)
  const recHit = hub.hits.find((h) => h.path === '/api/skills/kits/team-kit/record')!
  assert.deepEqual(recHit.body, {
    profiles: ['reviewer'],
    templates: ['triage'],
    plugins: ['review-panel'],
  })

  const removeRes = await runCliCaptured(['skills', 'kits-record', 'team-kit', '--remove', '--json'], env)
  assert.equal(removeRes.code, 0, removeRes.err)
  assert.deepEqual(hub.hits.at(-1)?.body, { remove: true })

  // 3. skills export-kit writes all UTF-8 files locally into <outDir>
  const outDir = path.join(workDir, 'team-kit')
  const exportRes = await runCliCaptured(
    [
      'skills',
      'export-kit',
      'team-kit',
      '--profile',
      'reviewer',
      '--template',
      'triage',
      '--plugin',
      'panel-a:bundle',
      '--plugin',
      'panel-b:source',
      '--plugin',
      'panel-c:reference=npm:panel-c@^1.0.0',
      '--plugin',
      'panel-d',
      '--with-skills',
      '--allow-suspected-secrets',
      '--json',
    ],
    env,
    { cwd: workDir },
  )
  assert.equal(exportRes.code, 0, exportRes.err)
  const exportHit = hub.hits.find((h) => h.path === '/api/skills/kits/export')!
  assert.deepEqual(exportHit.body, {
    skillId: 'team-kit',
    profiles: ['reviewer'],
    templates: ['triage'],
    plugins: [
      { id: 'panel-a', mode: 'bundle' },
      { id: 'panel-b', mode: 'source' },
      { id: 'panel-c', mode: 'reference', source: 'npm:panel-c@^1.0.0' },
      { id: 'panel-d', mode: 'bundle' },
    ],
    includeReferencedSkills: true,
    allowSuspectedSecrets: true,
  })
  const exportOut = JSON.parse(exportRes.out) as { outDir: string; fileCount: number; warnings: string[] }
  assert.equal(exportOut.outDir, outDir)
  assert.equal(exportOut.fileCount, 4)
  assert.equal(exportOut.warnings.length, 1)
  assert.equal(await fsp.readFile(path.join(outDir, 'helmx/profiles/reviewer/SYSTEM.md'), 'utf8'), '# Reviewer\n')
  assert.equal(await fsp.readFile(path.join(outDir, 'SKILL.md'), 'utf8'), exportedFiles['SKILL.md'])

  // 4. Client-side validation rejects invalid --plugin modes & symlinked outDir before hitting Hub
  const hitsBeforeBad = hub.hits.length
  const badPlugin = await runCliCaptured(
    ['skills', 'export-kit', 'bad-kit', '--plugin', 'panel-a:zip', '--json'],
    env,
    { cwd: workDir },
  )
  assert.equal(badPlugin.code, 1)
  assert.equal(parseCliError(badPlugin).code, 'invalid_flag_value')

  const badSourceMode = await runCliCaptured(
    ['skills', 'export-kit', 'bad-kit', '--plugin', 'panel-a:source=npm:foo', '--json'],
    env,
    { cwd: workDir },
  )
  assert.equal(badSourceMode.code, 1)
  assert.equal(parseCliError(badSourceMode).code, 'invalid_flag_value')

  const symlinkOut = path.join(workDir, 'sym-out')
  await fsp.symlink(outDir, symlinkOut)
  const symRes = await runCliCaptured(['skills', 'export-kit', 'sym-out', '--json'], env, { cwd: workDir })
  assert.equal(symRes.code, 1)
  assert.equal(parseCliError(symRes).code, 'invalid_target_dir')
  assert.equal(hub.hits.length, hitsBeforeBad)
})

test('skills kits* commands surface the Hub `plugin_disabled` rejection verbatim while builtin:skill-kits is disabled (no ghost success)', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-kits-off-')
  const workDir = useTempDir(t, 'helmx-cli-kits-off-out-')
  const disabledBody = {
    error: { code: 'plugin_disabled', message: 'Plugin builtin:skill-kits is disabled or transitioning', details: { pluginId: 'builtin:skill-kits', phase: 'idle' } },
  }
  const hub = await startMockHub(
    {
      'GET /api/skills/kits': () => ({ status: 409, body: disabledBody }),
      'POST /api/skills/kits/team-kit/record': () => ({ status: 409, body: disabledBody }),
      'POST /api/skills/kits/export': () => ({ status: 409, body: disabledBody }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)
  const outDir = path.join(workDir, 'team-kit')

  // 1. status
  const kitsRes = await runCliCaptured(['skills', 'kits', '--json'], env)
  assert.equal(kitsRes.code, 1)
  const kitsErr = parseCliError(kitsRes)
  assert.equal(kitsErr.code, 'plugin_disabled')
  assert.match(kitsErr.message, /builtin:skill-kits/)

  // 2. record
  const recRes = await runCliCaptured(['skills', 'kits-record', 'team-kit', '--json'], env)
  assert.equal(recRes.code, 1)
  assert.equal(parseCliError(recRes).code, 'plugin_disabled')

  // 3. export: the Hub rejection is surfaced before any file is written locally
  const exportRes = await runCliCaptured(['skills', 'export-kit', 'team-kit', '--skill-id', 'team-kit', '--json'], env, { cwd: workDir })
  assert.equal(exportRes.code, 1)
  assert.equal(parseCliError(exportRes).code, 'plugin_disabled')
  await assert.rejects(() => fsp.access(path.join(outDir, 'SKILL.md')))

  // 4. The original command table stays registered (parsing happens client-side) and the request paths are the original ones
  assert.deepEqual(
    hub.hits.map((h) => `${h.method} ${h.path}`).filter((h) => h.includes('/api/skills/kits')),
    ['GET /api/skills/kits', 'POST /api/skills/kits/team-kit/record', 'POST /api/skills/kits/export'],
  )
})
