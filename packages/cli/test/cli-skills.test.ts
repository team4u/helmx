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

/** Action manifests mirroring the real `builtin:skill-kits` actions (parity with the plugin is locked in hub tests). */
function skillKitsManifests() {
  return [
    {
      pluginId: 'builtin:skill-kits',
      id: 'status',
      description: 'Scan visible skills for helmx/kit.json companion kits',
      visibility: 'public',
      exposeToPrompt: false,
      idempotent: true,
      inputSchema: {
        type: 'object',
        properties: { nodeId: { type: 'string' }, cwd: { type: 'string' } },
        additionalProperties: false,
      },
      outputSchema: { type: 'object', properties: { kits: { type: 'array' } }, required: ['kits'] },
      cli: { command: ['skill-kits', 'status'], resultExtract: { path: ['kits'] } },
    },
    {
      pluginId: 'builtin:skill-kits',
      id: 'record',
      description: 'Record synchronized companion kit baselines',
      visibility: 'public',
      exposeToPrompt: false,
      idempotent: false,
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          nodeId: { type: 'string' },
          cwd: { type: 'string' },
          remove: { type: 'boolean' },
          profiles: { type: 'array', items: { type: 'string' } },
          templates: { type: 'array', items: { type: 'string' } },
          plugins: { type: 'array', items: { type: 'string' } },
        },
        required: ['id'],
        additionalProperties: false,
      },
      outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      cli: { command: ['skill-kits', 'record'], positional: [{ field: 'id', required: true }] },
    },
    {
      pluginId: 'builtin:skill-kits',
      id: 'export',
      description: 'Sanitize local profiles, templates, and plugins into UTF-8 skill kit files',
      visibility: 'public',
      exposeToPrompt: false,
      idempotent: true,
      inputSchema: {
        type: 'object',
        properties: {
          skillId: { type: 'string' },
          profiles: { type: 'array', items: { type: 'string' } },
          templates: { type: 'array', items: { type: 'string' } },
          plugins: { type: 'array', items: { type: 'object' } },
          includeReferencedSkills: { type: 'boolean' },
          allowSuspectedSecrets: { type: 'boolean' },
        },
        required: ['skillId'],
        additionalProperties: false,
      },
      outputSchema: {
        type: 'object',
        properties: {
          files: { type: 'object', additionalProperties: { type: 'string' } },
          totalBytes: { type: 'integer' },
          warnings: { type: 'array', items: { type: 'string' } },
        },
        required: ['files', 'totalBytes', 'warnings'],
      },
      cli: { command: ['skill-kits', 'export'], resultFiles: { field: 'files', outDirPositional: 'outDir', warningsField: 'warnings' } },
    },
  ]
}

test('skill-kits status / record / export dynamic commands (builtin:skill-kits): post to /api/actions, materialize export files locally, and guard boundaries', { timeout: 60_000 }, async (t) => {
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
  let unsafeExport = false
  const hub = await startMockHub(
    {
      'POST /api/actions/builtin%3Askill-kits/status': () => ({ body: kitsResponse }),
      'POST /api/actions/builtin%3Askill-kits/record': (body) => ({
        body: { ok: true, ...((body as { input: Record<string, unknown> }).input) },
      }),
      'POST /api/actions/builtin%3Askill-kits/export': () => ({
        body: unsafeExport
          ? { files: { '../escape.md': 'x' }, totalBytes: 1, warnings: [] }
          : {
              files: exportedFiles,
              totalBytes: Object.values(exportedFiles).reduce((acc, v) => acc + Buffer.byteLength(v, 'utf8'), 0),
              warnings: ['profile reviewer downgraded concrete model to modelHint'],
            },
      }),
    },
    { defaultActions: skillKitsManifests(), autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dir)

  // 1. skill-kits status (JSON, node scope, --result-only table)
  const kitsJson = await runCliCaptured(['skill-kits', 'status', '--json'], env)
  assert.equal(kitsJson.code, 0, kitsJson.err)
  assert.deepEqual(JSON.parse(kitsJson.out), kitsResponse)
  assert.deepEqual(hub.hits.at(-1)?.body, { input: {} })

  const kitsScoped = await runCliCaptured(['skill-kits', 'status', '--node-id', 'node-a', '--cwd', '/srv/work', '--json'], env)
  assert.equal(kitsScoped.code, 0, kitsScoped.err)
  assert.deepEqual(hub.hits.at(-1)?.body, { input: { nodeId: 'node-a', cwd: '/srv/work' } })

  const kitsTable = await runCliCaptured(['skill-kits', 'status', '--result-only'], env)
  assert.equal(kitsTable.code, 0, kitsTable.err)
  assert.ok(kitsTable.out.includes('skillId'), kitsTable.out)
  assert.ok(kitsTable.out.includes('team-kit'), kitsTable.out)
  assert.ok(kitsTable.out.includes('broken-kit'), kitsTable.out)

  // 2. skill-kits record (positional <id> + JSON array filters + --remove)
  const recRes = await runCliCaptured(
    ['skill-kits', 'record', 'team-kit', '--profiles', '["reviewer"]', '--templates', '["triage"]', '--plugins', '["review-panel"]', '--json'],
    env,
  )
  assert.equal(recRes.code, 0, recRes.err)
  assert.deepEqual(hub.hits.at(-1)?.body, {
    input: { id: 'team-kit', profiles: ['reviewer'], templates: ['triage'], plugins: ['review-panel'] },
  })

  const removeRes = await runCliCaptured(['skill-kits', 'record', 'team-kit', '--remove', '--json'], env)
  assert.equal(removeRes.code, 0, removeRes.err)
  assert.deepEqual(hub.hits.at(-1)?.body, { input: { id: 'team-kit', remove: true } })

  const missingId = await runCliCaptured(['skill-kits', 'record', '--remove', '--json'], env)
  assert.equal(missingId.code, 1)
  assert.equal(parseCliError(missingId).code, 'missing_positional')

  // 3. skill-kits export: <outDir> positional + JSON input flags; files are written atomically on the caller's machine
  const outDir = path.join(workDir, 'team-kit')
  const exportRes = await runCliCaptured(
    [
      'skill-kits',
      'export',
      'team-kit',
      '--skill-id',
      'team-kit',
      '--profiles',
      '["reviewer"]',
      '--plugins',
      '[{"id":"panel-a","mode":"bundle"},{"id":"panel-c","mode":"reference","source":"npm:panel-c@^1.0.0"}]',
      '--include-referenced-skills',
      '--allow-suspected-secrets',
      '--json',
    ],
    env,
    { cwd: workDir },
  )
  assert.equal(exportRes.code, 0, exportRes.err)
  assert.deepEqual(hub.hits.at(-1)?.body, {
    input: {
      skillId: 'team-kit',
      profiles: ['reviewer'],
      plugins: [
        { id: 'panel-a', mode: 'bundle' },
        { id: 'panel-c', mode: 'reference', source: 'npm:panel-c@^1.0.0' },
      ],
      includeReferencedSkills: true,
      allowSuspectedSecrets: true,
    },
  })
  const exportOut = JSON.parse(exportRes.out) as { outDir: string; fileCount: number; files: string[]; warnings: string[] }
  assert.equal(exportOut.outDir, outDir)
  assert.equal(exportOut.fileCount, 4)
  assert.deepEqual(exportOut.warnings, ['profile reviewer downgraded concrete model to modelHint'])
  assert.equal(await fsp.readFile(path.join(outDir, 'helmx/profiles/reviewer/SYSTEM.md'), 'utf8'), '# Reviewer\n')
  assert.equal(await fsp.readFile(path.join(outDir, 'SKILL.md'), 'utf8'), exportedFiles['SKILL.md'])

  const exportHuman = await runCliCaptured(['skill-kits', 'export', 'team-kit-2', '--skill-id', 'team-kit'], env, { cwd: workDir })
  assert.equal(exportHuman.code, 0, exportHuman.err)
  assert.ok(exportHuman.out.includes(`wrote 4 files to ${path.join(workDir, 'team-kit-2')}`), exportHuman.out)
  assert.ok(exportHuman.out.includes('warning: profile reviewer downgraded concrete model to modelHint'), exportHuman.out)

  // 4. Client-side guards: missing --skill-id, missing <outDir>, symlinked <outDir>, filesystem root -> no Hub call
  const actionPostCount = () => hub.hits.filter((h) => h.method === 'POST' && h.path.startsWith('/api/actions/')).length
  const hitsBeforeActionPosts = actionPostCount()
  const missingSkillId = await runCliCaptured(['skill-kits', 'export', 'bad-kit', '--json'], env, { cwd: workDir })
  assert.equal(missingSkillId.code, 1)
  assert.equal(parseCliError(missingSkillId).code, 'missing_required_flag')

  const missingOutDir = await runCliCaptured(['skill-kits', 'export', '--skill-id', 'x', '--json'], env, { cwd: workDir })
  assert.equal(missingOutDir.code, 1)
  assert.equal(parseCliError(missingOutDir).code, 'missing_positional')

  const symlinkOut = path.join(workDir, 'sym-out')
  await fsp.symlink(outDir, symlinkOut)
  const symRes = await runCliCaptured(['skill-kits', 'export', 'sym-out', '--skill-id', 'x', '--json'], env, { cwd: workDir })
  assert.equal(symRes.code, 1)
  assert.equal(parseCliError(symRes).code, 'invalid_target_dir')

  const rootRes = await runCliCaptured(['skill-kits', 'export', '/', '--skill-id', 'x', '--json'], env, { cwd: workDir })
  assert.equal(rootRes.code, 1)
  assert.equal(parseCliError(rootRes).code, 'invalid_target_dir')
  // Every dynamic invocation first fetches GET /api/actions; only action POSTs count as "contacted the Hub".
  assert.equal(actionPostCount(), hitsBeforeActionPosts)

  // 5. Unsafe Hub response (path traversal inside the file map) is rejected before anything is written
  unsafeExport = true
  const unsafeDir = path.join(workDir, 'unsafe-out')
  const unsafeRes = await runCliCaptured(['skill-kits', 'export', 'unsafe-out', '--skill-id', 'x', '--json'], env, { cwd: workDir })
  assert.equal(unsafeRes.code, 1)
  assert.equal(parseCliError(unsafeRes).code, 'invalid_response')
  await assert.rejects(() => fsp.access(path.join(unsafeDir, 'escape.md')))
})

test('skill-kits commands vanish with builtin:skill-kits: a Hub without the plugin exposes no such dynamic command', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-kits-off-')
  const hub = await startMockHub({}, { autoRegisterCleanup: t })
  const env = makeCliEnv(hub.url, dir)
  for (const argv of [
    ['skill-kits', 'status'],
    ['skill-kits', 'record', 'team-kit'],
    ['skill-kits', 'export', 'out', '--skill-id', 'x'],
  ]) {
    const res = await runCliCaptured([...argv, '--json'], env, { cwd: dir })
    assert.equal(res.code, 1, `${argv.join(' ')} must not resolve without the plugin`)
    assert.equal(hub.hits.some((h) => h.path.startsWith('/api/actions/')), false, 'no action request may be sent')
  }
})

test('cli.resultFiles manifest boundary: rejects malformed / colliding specs and combination with resultExtract', { timeout: 60_000 }, async (t) => {
  const dir = useTempDir(t, 'helmx-cli-kits-boundary-')
  const base = skillKitsManifests()[2]!
  const cases: Array<{ cli: Record<string, unknown>; match: RegExp }> = [
    { cli: { ...base.cli, resultFiles: { field: 'files' } }, match: /must declare field and outDirPositional/ },
    { cli: { ...base.cli, resultFiles: { field: 'files', outDirPositional: 'skillId' } }, match: /must not name an inputSchema property/ },
    { cli: { ...base.cli, resultFiles: { field: 'files', outDirPositional: 'outDir', extra: 1 } }, match: /contains unknown key/ },
    {
      cli: { ...base.cli, resultExtract: { path: ['files'] } },
      match: /cannot be combined with cli.resultExtract/,
    },
    { cli: { ...base.cli, resultFiles: { field: 'files', outDirPositional: '__proto__' } }, match: /safe non-empty string/ },
  ]
  for (const [index, tc] of cases.entries()) {
    const hub = await startMockHub(
      {},
      { defaultActions: [{ ...base, id: `export${index}`, cli: tc.cli }], autoRegisterCleanup: t },
    )
    const res = await runCliCaptured(['skill-kits', 'export', 'out', '--skill-id', 'x', '--json'], makeCliEnv(hub.url, dir), { cwd: dir })
    assert.equal(res.code, 1, `case ${index} must be rejected`)
    assert.match(res.err, tc.match)
  }
})
