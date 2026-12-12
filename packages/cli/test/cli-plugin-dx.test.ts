/**
 * External plugin DX loop CLI tests: `plugins doctor/reload/rescan` (HTTP endpoints)
 * and `plugins init` (local scaffold without contacting Hub).
 * Uses real `runCli` + mock Hub HTTP contract (real fetch boundary);
 * `init` verifies generated files, invalid name rejection, non-empty dir guard, and `--json` output.
 */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import {
  makeCliEnv,
  makePluginSummary,
  parseCliError,
  runCliCaptured,
  startMockHub,
  useTempDir,
} from './helpers/cli-harness.js'
import { CliError } from '../src/errors.js'
import { writeSdkTypesToDir } from '../src/commands/plugins-types.js'
import { computeInputsFingerprint, verifyBuiltSdkTypesSnapshot } from '../scripts/generate-sdk-types.mjs'

const DOCTOR_REPORT = {
  dir: '/abs/plugin',
  pluginId: 'p1',
  ok: true,
  checks: [{ id: 'manifest', label: 'x' }],
}

test('plugins doctor: POST /api/plugins/doctor accepts --path/positional/id', async (t) => {
  const dataDir = useTempDir(t, 'helmx-cli-dx-')
  const hub = await startMockHub(
    {
      'POST /api/plugins/doctor': (body) => {
        if ((body as { id?: string }).id !== undefined) {
          assert.deepEqual(body, { id: 'my-pl' })
          return { body: { ...DOCTOR_REPORT, requestedId: 'my-pl' } }
        }
        assert.deepEqual(body, { path: '/abs/plugin' })
        return { body: DOCTOR_REPORT }
      },
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dataDir)

  // --path (canonical option name)
  const r2 = await runCliCaptured(['plugins', 'doctor', '--path', '/abs/plugin', '--json'], env)
  assert.equal(r2.code, 0, r2.err)
  assert.deepEqual(JSON.parse(r2.out), DOCTOR_REPORT)

  // Positional absolute path -> path target
  const r3 = await runCliCaptured(['plugins', 'doctor', '/abs/plugin', '--json'], env)
  assert.equal(r3.code, 0, r3.err)
  assert.deepEqual(JSON.parse(r3.out), DOCTOR_REPORT)

  // Positional plugin ID -> id target (doctor [<id>])
  const r4 = await runCliCaptured(['plugins', 'doctor', 'my-pl', '--json'], env)
  assert.equal(r4.code, 0, r4.err)
  assert.deepEqual(JSON.parse(r4.out), { ...DOCTOR_REPORT, requestedId: 'my-pl' })

  // --id explicit flag
  const r5 = await runCliCaptured(['plugins', 'doctor', '--id', 'my-pl', '--json'], env)
  assert.equal(r5.code, 0, r5.err)
  assert.deepEqual(JSON.parse(r5.out), { ...DOCTOR_REPORT, requestedId: 'my-pl' })

  assert.equal(hub.hits.length, 4)
  assert.deepEqual(hub.hits[0]!.body, { path: '/abs/plugin' })
  assert.deepEqual(hub.hits[3]!.body, { id: 'my-pl' })

  // Missing target errors explicitly without contacting Hub
  const r6 = await runCliCaptured(['plugins', 'doctor', '--json'], env)
  assert.notEqual(r6.code, 0)
  assert.equal(hub.hits.length, 4, 'missing argument must not send request')

  // id and path are mutually exclusive
  const r7 = await runCliCaptured(['plugins', 'doctor', 'my-pl', '--path', '/abs/plugin'], env)
  assert.notEqual(r7.code, 0)
  assert.equal(hub.hits.length, 4)
})

test('plugins doctor: human mode prints check results and exits non-zero on failure', async (t) => {
  const dataDir = useTempDir(t, 'helmx-cli-dx-')
  const failing = {
    dir: '/abs/bad',
    pluginId: 'bad',
    ok: false,
    checks: [
      { id: 'manifest', label: 'Manifest and entrypoint resolution' },
      {
        id: 'backend',
        label: 'Backend module generation import',
        error: { code: 'plugin_load_failed', message: 'syntax error' },
      },
    ],
  }
  const hub = await startMockHub({ 'POST /api/plugins/doctor': () => ({ body: failing }) }, { autoRegisterCleanup: t })
  const r = await runCliCaptured(['plugins', 'doctor', '--path', '/abs/bad'], makeCliEnv(hub.url, dataDir))
  assert.notEqual(r.code, 0, 'ok=false should exit non-zero')
  assert.ok(r.out.includes('[ok] manifest'))
  assert.ok(r.out.includes('[!!] backend'))
  assert.ok(r.out.includes('plugin_load_failed'))
  assert.ok(r.out.includes('Result: failed checks found'))
})

test('plugins reload: POST /api/plugins/:id/reload (with URI encoding)', async (t) => {
  const dataDir = useTempDir(t, 'helmx-cli-dx-')
  const hub = await startMockHub(
    {
      'POST /api/plugins/my%3Apl/reload': () => ({
        body: {
          pluginId: 'my:pl',
          wasEnabled: true,
          generation: 2,
          summary: makePluginSummary({ id: 'my:pl', actions: ['a'] }),
        },
      }),
    },
    { autoRegisterCleanup: t },
  )
  const r = await runCliCaptured(['plugins', 'reload', 'my:pl', '--json'], makeCliEnv(hub.url, dataDir))
  assert.equal(r.code, 0, r.err)
  const body = JSON.parse(r.out) as { pluginId: string; generation: number }
  assert.equal(body.pluginId, 'my:pl')
  assert.equal(body.generation, 2)
  assert.equal(hub.hits[0]!.path, '/api/plugins/my%3Apl/reload')
  assert.equal(hub.hits[0]!.method, 'POST')
})

test('plugins rescan:POST /api/plugins/rescan', async (t) => {
  const dataDir = useTempDir(t, 'helmx-cli-dx-')
  const hub = await startMockHub(
    {
      'POST /api/plugins/rescan': () => ({
        body: {
          registered: ['new-one'],
          skipped: 1,
          plugins: [makePluginSummary({ id: 'new-one', name: 'x', enabled: false })],
        },
      }),
    },
    { autoRegisterCleanup: t },
  )
  const r = await runCliCaptured(['plugins', 'rescan', '--json'], makeCliEnv(hub.url, dataDir))
  assert.equal(r.code, 0, r.err)
  const body = JSON.parse(r.out) as { registered: string[]; skipped: number }
  assert.deepEqual(body.registered, ['new-one'])
  assert.equal(hub.hits[0]!.path, '/api/plugins/rescan')
})

test('plugins install: passes source, sets enable in --enable body, checks human output, rejects empty source', async (t) => {
  const dataDir = useTempDir(t, 'helmx-cli-dx-')
  const npmSource = 'npm:helmx-plugin-foo@^1.2.0'
  const installBody = {
    record: {
      id: 'inst-1',
      pluginId: 'helmx-plugin-foo',
      source: { kind: 'npm', raw: npmSource, spec: 'helmx-plugin-foo@^1.2.0' },
      installPath: '/data/plugins/helmx-plugin-foo',
      version: '1.2.0',
      installedAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    },
    summary: makePluginSummary({
      id: 'helmx-plugin-foo',
      enabled: false,
      managed: { installId: 'inst-1', installedVersion: '1.2.0', installedAt: 1_700_000_000_000, source: { kind: 'npm', raw: npmSource, spec: 'helmx-plugin-foo@^1.2.0' } },
    }),
  }
  const hub = await startMockHub(
    {
      'POST /api/plugins/install': (body) => {
        const enable = (body as { enable?: boolean }).enable === true
        return { body: { ...installBody, summary: { ...installBody.summary, enabled: enable } } }
      },
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dataDir)

  // --enable: request body passes enable:true, human output shows enabled
  const r1 = await runCliCaptured(['plugins', 'install', npmSource, '--enable'], env)
  assert.equal(r1.code, 0, r1.err)
  assert.deepEqual(hub.hits[0]!.body, { source: npmSource, enable: true })
  assert.ok(r1.out.includes('helmx-plugin-foo 1.2.0'))
  assert.ok(r1.out.includes('enabled'))

  // Default: request body contains only source, prints disabled status and enable hint
  const r2 = await runCliCaptured(['plugins', 'install', npmSource, '--json'], env)
  assert.equal(r2.code, 0, r2.err)
  assert.deepEqual(hub.hits[1]!.body, { source: npmSource })
  const install = JSON.parse(r2.out) as { record: { id: string }; summary: { managed?: { installId: string } } }
  assert.equal(install.record.id, 'inst-1')
  assert.equal(install.summary.managed?.installId, 'inst-1')

  // Empty source rejected explicitly without contacting Hub
  const empty = await runCliCaptured(['plugins', 'install', '   '], env)
  assert.notEqual(empty.code, 0)
  assert.ok(empty.err.includes('source'))
  assert.equal(hub.hits.length, 2)
})

test('plugins update: POST /api/plugins/:id/update (with URI encoding), --source, and human output', async (t) => {
  const dataDir = useTempDir(t, 'helmx-cli-dx-')
  const hub = await startMockHub(
    {
      'POST /api/plugins/my%3Apl/update': (body) => {
        const src = (body as { source?: string }).source
        return {
          body: {
            record: {
              id: 'inst-1',
              pluginId: 'my:pl',
              source: { kind: 'npm', raw: src ?? 'npm:my-pl@^1.2.0', spec: (src ?? 'npm:my-pl@^1.2.0').slice(4) },
              installPath: '/data/plugins/my:pl',
              version: src ? '2.0.0' : '1.3.0',
              installedAt: 1_700_000_000_000,
              updatedAt: 1_700_000_100_000,
            },
            summary: makePluginSummary({ id: 'my:pl' }),
            changed: true,
            previousVersion: '1.2.0',
          },
        }
      },
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dataDir)
  const r = await runCliCaptured(['plugins', 'update', 'my:pl'], env)
  assert.equal(r.code, 0, r.err)
  assert.equal(hub.hits[0]!.path, '/api/plugins/my%3Apl/update')
  assert.equal(hub.hits[0]!.method, 'POST')
  assert.deepEqual(hub.hits[0]!.body, {})
  assert.ok(r.out.includes('my:pl'))
  assert.ok(r.out.includes('1.2.0 -> 1.3.0'))

  const rSrc = await runCliCaptured(['plugins', 'update', 'my:pl', '--source', 'npm:my-pl@2.0.0', '--json'], env)
  assert.equal(rSrc.code, 0, rSrc.err)
  assert.deepEqual(hub.hits[1]!.body, { source: 'npm:my-pl@2.0.0' })
  assert.equal((JSON.parse(rSrc.out) as { record: { version: string } }).record.version, '2.0.0')

  // Validation guards without contacting Hub
  const missing = await runCliCaptured(['plugins', 'update', '--json'], env)
  assert.notEqual(missing.code, 0)
  assert.equal(parseCliError(missing).code, 'missing_id')
  const conflictId = await runCliCaptured(['plugins', 'update', 'my:pl', '--all', '--json'], env)
  assert.notEqual(conflictId.code, 0)
  assert.equal(parseCliError(conflictId).code, 'conflicting_flags')
  const conflictSrc = await runCliCaptured(['plugins', 'update', '--all', '--source', 'npm:x', '--json'], env)
  assert.notEqual(conflictSrc.code, 0)
  assert.equal(parseCliError(conflictSrc).code, 'conflicting_flags')
  const emptySrc = await runCliCaptured(['plugins', 'update', 'my:pl', '--source', '   ', '--json'], env)
  assert.notEqual(emptySrc.code, 0)
  assert.equal(parseCliError(emptySrc).code, 'invalid_flag_value')
  assert.equal(hub.hits.length, 2, 'validation failures must not hit Hub')
})

test('plugins update --all: updates only managed plugins sequentially, handles mixed results and empty managed list', async (t) => {
  const dataDir = useTempDir(t, 'helmx-cli-dx-')
  const managedMeta = (id: string, version: string) => ({
    installId: `inst-${id}`,
    installedVersion: version,
    installedAt: 1_700_000_000_000,
    source: { kind: 'local' as const, raw: `/src/${id}`, path: `/src/${id}` },
  })
  let pluginsList = [
    makePluginSummary({ id: 'builtin:mentions' }),
    makePluginSummary({ id: 'manual-pl' }),
    makePluginSummary({ id: 'pl-up', version: '1.0.0', managed: managedMeta('pl-up', '1.0.0') }),
    makePluginSummary({ id: 'pl-same', version: '1.0.0', managed: managedMeta('pl-same', '1.0.0') }),
    makePluginSummary({ id: 'pl-fail', version: '1.0.0', managed: managedMeta('pl-fail', '1.0.0') }),
  ]
  const hub = await startMockHub(
    {
      'GET /api/plugins': () => ({ body: pluginsList }),
      'POST /api/plugins/pl-up/update': () => ({
        body: {
          record: { id: 'inst-pl-up', pluginId: 'pl-up', source: managedMeta('pl-up', '1.0.0').source, installPath: '/d/pl-up', version: '2.0.0', installedAt: 1, updatedAt: 2 },
          summary: makePluginSummary({ id: 'pl-up', version: '2.0.0', managed: managedMeta('pl-up', '2.0.0') }),
          changed: true,
          previousVersion: '1.0.0',
        },
      }),
      'POST /api/plugins/pl-same/update': () => ({
        body: {
          record: { id: 'inst-pl-same', pluginId: 'pl-same', source: managedMeta('pl-same', '1.0.0').source, installPath: '/d/pl-same', version: '1.0.0', installedAt: 1, updatedAt: 1 },
          summary: makePluginSummary({ id: 'pl-same', version: '1.0.0', managed: managedMeta('pl-same', '1.0.0') }),
          changed: false,
          previousVersion: '1.0.0',
        },
      }),
      'POST /api/plugins/pl-fail/update': () => ({
        status: 409,
        body: { error: { code: 'plugin_has_live_tasks', message: 'plugin pl-fail has active tasks' } },
      }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dataDir)

  // Mixed outcome: human mode prints per-plugin progress and exits non-zero
  const mixedHuman = await runCliCaptured(['plugins', 'update', '--all'], env)
  assert.notEqual(mixedHuman.code, 0)
  assert.match(mixedHuman.out, /\[1\/3\] Updated pl-up: 1\.0\.0 -> 2\.0\.0/)
  assert.match(mixedHuman.out, /\[2\/3\] Unchanged pl-same \(1\.0\.0\)/)
  assert.match(mixedHuman.out, /\[3\/3\] Failed pl-fail \(plugin_has_live_tasks\)/)
  assert.match(mixedHuman.out, /Summary: 1 updated, 1 unchanged, 1 failed \(3 total\)/)

  // Mixed outcome: --json prints full structured summary and exits non-zero
  const mixedJson = await runCliCaptured(['plugins', 'update', '--all', '--json'], env)
  assert.notEqual(mixedJson.code, 0)
  const parsed = JSON.parse(mixedJson.out) as { total: number; updated: number; unchanged: number; failed: number; results: Array<{ pluginId: string; status: string }> }
  assert.equal(parsed.total, 3)
  assert.equal(parsed.updated, 1)
  assert.equal(parsed.unchanged, 1)
  assert.equal(parsed.failed, 1)
  assert.deepEqual(parsed.results.map((x) => [x.pluginId, x.status]), [
    ['pl-up', 'updated'],
    ['pl-same', 'unchanged'],
    ['pl-fail', 'failed'],
  ])

  // Success when all managed plugins succeed
  pluginsList = [
    makePluginSummary({ id: 'pl-up', version: '1.0.0', managed: managedMeta('pl-up', '1.0.0') }),
    makePluginSummary({ id: 'pl-same', version: '1.0.0', managed: managedMeta('pl-same', '1.0.0') }),
  ]
  const okAll = await runCliCaptured(['plugins', 'update', '--all', '--json'], env)
  assert.equal(okAll.code, 0, okAll.err)
  assert.equal((JSON.parse(okAll.out) as { failed: number }).failed, 0)

  // Empty managed plugins -> exits 0 cleanly
  pluginsList = [makePluginSummary({ id: 'builtin:mentions' })]
  const emptyHuman = await runCliCaptured(['plugins', 'update', '--all'], env)
  assert.equal(emptyHuman.code, 0, emptyHuman.err)
  assert.match(emptyHuman.out, /No managed external plugins installed/)
  const emptyJson = await runCliCaptured(['plugins', 'update', '--all', '--json'], env)
  assert.equal(emptyJson.code, 0, emptyJson.err)
  assert.deepEqual(JSON.parse(emptyJson.out), { total: 0, updated: 0, unchanged: 0, failed: 0, results: [] })
})

test('plugins remove: --json non-interactive, --yes bypass, and non-interactive without --yes confirmation check', async (t) => {
  const dataDir = useTempDir(t, 'helmx-cli-dx-')
  const hub = await startMockHub(
    {
      'POST /api/plugins/my%3Apl/remove': () => ({
        body: { pluginId: 'my:pl', installPath: '/data/plugins/my:pl', wasEnabled: true, installId: 'inst-2' },
      }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dataDir)

  // --json: machine mode is non-interactive (CLI skips prompt) and sends request directly
  const r1 = await runCliCaptured(['plugins', 'remove', 'my:pl', '--json'], env)
  assert.equal(r1.code, 0, r1.err)
  assert.equal(hub.hits[0]!.path, '/api/plugins/my%3Apl/remove')
  const remove = JSON.parse(r1.out) as { pluginId: string; wasEnabled: boolean }
  assert.equal(remove.pluginId, 'my:pl')
  assert.equal(remove.wasEnabled, true)

  // Human mode with --yes: skips prompt, prints removed message and install directory
  const r2 = await runCliCaptured(['plugins', 'remove', 'my:pl', '--yes'], env)
  assert.equal(r2.code, 0, r2.err)
  assert.equal(hub.hits[1]!.path, '/api/plugins/my%3Apl/remove')
  assert.ok(r2.out.includes('Removed my:pl'))
  assert.ok(r2.out.includes('/data/plugins/my:pl'))

  // Human mode without --yes: ensure non-TTY rejection via injected stdin (avoids global process.stdin mutation)
  const r3 = await runCliCaptured(['plugins', 'remove', 'my:pl'], env, {
    stdin: { isTTY: false, readAll: async () => '', readLine: async () => '' },
  })
  assert.notEqual(r3.code, 0)
  assert.ok(r3.err.includes('--yes'))
  assert.ok(r3.err.includes('confirmation_required') || r3.err.includes('removing'))
  assert.equal(hub.hits.length, 2, 'must not call Hub without confirmation')

  // Missing and extra positional arguments rejected without contacting Hub
  const miss = await runCliCaptured(['plugins', 'remove'], env)
  assert.notEqual(miss.code, 0)
  const extra = await runCliCaptured(['plugins', 'update', 'a', 'b'], env)
  assert.notEqual(extra.code, 0)
  assert.equal(hub.hits.length, 2)
})

test('plugins install/update/remove: forwards all 4 source kinds and Hub error envelopes', async (t) => {
  const dataDir = useTempDir(t, 'helmx-cli-dx-')
  const sources = [
    'npm:helmx-plugin-foo@^1.2.0',
    'git:https://github.com/user/helmx-plugin-foo.git@v1.2.0',
    'https://github.com/user/helmx-plugin-foo.git#v1.2.0',
    '/srv/helmx-plugins/foo',
    './relative-plugin',
  ]
  const seen: string[] = []
  const hub = await startMockHub(
    {
      'POST /api/plugins/install': (body) => {
        seen.push((body as { source: string }).source)
        return { status: 201, body: { ok: true } }
      },
      'POST /api/plugins/bad%3Apl/remove': () => ({
        status: 404,
        body: { error: { code: 'plugin_not_managed', message: 'plugin is not a managed installation' } },
      }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dataDir)
  for (const source of sources) {
    const r = await runCliCaptured(['plugins', 'install', source, '--json'], env)
    assert.equal(r.code, 0, `source=${source}: ${r.err}`)
  }
  assert.deepEqual(seen, sources)

  // Hub structured error propagated verbatim (preserving code/message)
  const err = await runCliCaptured(['plugins', 'remove', 'bad:pl', '--yes', '--json'], env)
  assert.notEqual(err.code, 0)
  assert.equal(parseCliError(err).code, 'plugin_not_managed')
})

test('plugins init: generates local skeleton (default full template: plugin.json + index.ts + tsconfig.json + client/index.tsx)', async (t) => {
  const dataDir = useTempDir(t, 'helmx-cli-dx-')
  const env = makeCliEnv('http://127.0.0.1:1', dataDir)
  // Runs without Hub (local command): unreachable Hub URL proves no network calls are made
  const r = await runCliCaptured(['plugins', 'init', 'my-plugin', '--json'], env)
  assert.equal(r.code, 0, r.err)
  const body = JSON.parse(r.out) as { pluginId: string; dir: string; files: string[]; template: string }
  assert.equal(body.pluginId, 'my-plugin')
  assert.equal(body.template, 'full', 'default template is full')
  assert.equal(body.dir, path.join(dataDir, 'installed-plugins', 'my-plugin'))
  for (const f of ['plugin.json', 'index.ts', 'tsconfig.json', 'client/index.tsx', 'README.md']) {
    assert.ok(body.files.includes(f), `output should contain ${f}: ${JSON.stringify(body.files)}`)
  }

  const manifest = JSON.parse(await fsp.readFile(path.join(body.dir, 'plugin.json'), 'utf8')) as {
    id: string
    main: string
    clientRoot: string
  }
  assert.equal(manifest.id, 'my-plugin')
  assert.equal(manifest.main, 'index.ts')
  assert.equal(manifest.clientRoot, './client')
  const index = await fsp.readFile(path.join(body.dir, 'index.ts'), 'utf8')
  assert.ok(index.includes(`id: 'my-plugin'`), 'entrypoint id matches directory name')
  assert.ok(index.includes('definePlugin'))
  assert.ok(index.includes("module: 'index.tsx'"), 'UI references client/index.tsx')
  const tsconfig = JSON.parse(await fsp.readFile(path.join(body.dir, 'tsconfig.json'), 'utf8')) as {
    compilerOptions: Record<string, unknown>
  }
  assert.ok(tsconfig.compilerOptions)
  const client = await fsp.readFile(path.join(body.dir, 'client', 'index.tsx'), 'utf8')
  assert.ok(client.includes('export function SamplePanel'))
  assert.ok(client.includes('@helmx/ui'), 'standard template imports host shared UI package')
  assert.ok(client.includes('@helmx/plugin-client'), 'standard template imports host shared plugin runtime package')
  assert.ok(client.includes('usePluginDoc'), 'standard template uses shared hook')
  assert.ok(client.includes('usePluginAction'), 'standard template uses shared action hook')
  // Standard template uses narrow-panel HIG primitives without raw loading-state div, 1-col DataTable, or pseudo-Tailwind classes
  for (const primitive of ['LoadingState', 'Card', 'KvGrid', 'List', 'ListRow', 'Button']) {
    assert.ok(client.includes(primitive), `standard template should use shared layout primitive ${primitive}`)
  }
  assert.ok(client.includes('density="compact"'), 'standard template narrow panel should use compact List')
  assert.ok(!client.includes('className="loading-state"'), 'standard template must not render raw loading-state div')
  assert.ok(!client.includes('DataTable'), 'standard template must not use 1-col DataTable in narrow panel')
  assert.ok(!/\b(font-medium|text-subtle|text-xs)\b/.test(client), 'standard template must not retain pseudo-Tailwind class names')
  assert.ok(await fsp.stat(path.join(body.dir, 'README.md')))

  // Human mode prints next steps
  const r2 = await runCliCaptured(['plugins', 'init', 'another-one'], env)
  assert.equal(r2.code, 0, r2.err)
  assert.ok(r2.out.includes('Next steps'))
  assert.ok(r2.out.includes('helmx plugins enable another-one'))
})

test('plugins init --template minimal: backend ping action only, no client directory', async (t) => {
  const dataDir = useTempDir(t, 'helmx-cli-dx-')
  const env = makeCliEnv('http://127.0.0.1:1', dataDir)
  const r = await runCliCaptured(['plugins', 'init', 'mini-pl', '--template', 'minimal', '--json'], env)
  assert.equal(r.code, 0, r.err)
  const body = JSON.parse(r.out) as { dir: string; files: string[]; template: string }
  assert.equal(body.template, 'minimal')
  for (const f of ['plugin.json', 'index.ts', 'tsconfig.json', 'README.md']) {
    assert.ok(body.files.includes(f))
  }
  assert.ok(!body.files.some((f) => f.startsWith('client/')), 'minimal does not generate frontend files')
  await assert.rejects(fsp.stat(path.join(body.dir, 'client')), { code: 'ENOENT' })
  const manifest = JSON.parse(await fsp.readFile(path.join(body.dir, 'plugin.json'), 'utf8')) as {
    clientRoot?: string
  }
  assert.equal(manifest.clientRoot, undefined, 'minimal does not declare clientRoot')
  const index = await fsp.readFile(path.join(body.dir, 'index.ts'), 'utf8')
  assert.ok(index.includes("id: 'ping'"), 'minimal includes ping action')

  // Rejects invalid template name
  const bad = await runCliCaptured(['plugins', 'init', 'bad-tpl', '--template', 'huge'], env)
  assert.notEqual(bad.code, 0)
})

test('plugins init: rejects invalid names and non-empty directory unless --force is passed', async (t) => {
  const dataDir = useTempDir(t, 'helmx-cli-dx-')
  const env = makeCliEnv('http://127.0.0.1:1', dataDir)
  const bad = await runCliCaptured(['plugins', 'init', 'builtin:x'], env)
  assert.notEqual(bad.code, 0)
  const badCore = await runCliCaptured(['plugins', 'init', 'core:x'], env)
  assert.notEqual(badCore.code, 0)
  const bad2 = await runCliCaptured(['plugins', 'init', 'bad name'], env)
  assert.notEqual(bad2.code, 0)

  // First init succeeds; second init into the same non-empty directory rejects
  await runCliCaptured(['plugins', 'init', 'dup-pl'], env)
  const dup = await runCliCaptured(['plugins', 'init', 'dup-pl'], env)
  assert.notEqual(dup.code, 0)
  assert.ok(dup.err.includes('non-empty') || dup.err.includes('conflict'))
  // --force proceeds by overwriting files
  const forced = await runCliCaptured(['plugins', 'init', 'dup-pl', '--force'], env)
  assert.equal(forced.code, 0, forced.err)

  // --dir custom parent directory
  const parent = path.join(dataDir, 'custom-parent')
  const r3 = await runCliCaptured(['plugins', 'init', 'x-pl', '--dir', parent, '--json'], env)
  assert.equal(r3.code, 0, r3.err)
  const body3 = JSON.parse(r3.out) as { dir: string }
  assert.ok(body3.dir.startsWith(parent))
})

test('plugins build: local prebuilt bundle compilation (--json, --out, --module, clientDependencies, and error guards)', async (t) => {
  const dataDir = useTempDir(t, 'helmx-cli-build-')
  const env = makeCliEnv('http://127.0.0.1:1', dataDir)

  // 1. Scaffold via `plugins init`, then prebuild locally with `plugins build` (no Hub calls).
  const initRes = await runCliCaptured(['plugins', 'init', 'built-pl', '--json'], env)
  assert.equal(initRes.code, 0, initRes.err)
  const { dir: pluginDir } = JSON.parse(initRes.out) as { dir: string }

  const buildRes = await runCliCaptured(['plugins', 'build', pluginDir, '--json'], env)
  assert.equal(buildRes.code, 0, buildRes.err)
  const buildBody = JSON.parse(buildRes.out) as {
    pluginId: string
    outDir: string
    manifestPath: string
    manifest: { version: number; modules: Record<string, { entryFile: string; contentHash: string; exports: string[] }> }
    totalBytes: number
  }
  assert.equal(buildBody.pluginId, 'built-pl')
  assert.equal(buildBody.outDir, path.join(pluginDir, 'dist-client'))
  assert.equal(buildBody.manifest.version, 1)
  const entry = buildBody.manifest.modules['index.tsx']
  assert.ok(entry && entry.exports.includes('SamplePanel'))
  assert.ok(await fsp.stat(path.join(buildBody.outDir, entry.entryFile)))
  assert.ok(await fsp.stat(path.join(buildBody.outDir, `${entry.entryFile}.gz`)))

  // 2. --out override + --module + clientDependencies + human output
  const depDir = path.join(pluginDir, 'node_modules', 'tiny-cli-dep')
  await fsp.mkdir(depDir, { recursive: true })
  await fsp.writeFile(path.join(depDir, 'package.json'), JSON.stringify({ name: 'tiny-cli-dep', main: 'index.js' }))
  await fsp.writeFile(path.join(depDir, 'index.js'), 'export const tag = "bundled-dep-tag"\n')
  await fsp.writeFile(
    path.join(pluginDir, 'plugin.json'),
    JSON.stringify({ id: 'built-pl', main: 'index.ts', clientRoot: './client', clientDependencies: ['tiny-cli-dep'] }),
  )
  await fsp.writeFile(
    path.join(pluginDir, 'client', 'index.tsx'),
    "import { tag } from 'tiny-cli-dep'\nexport function SamplePanel() { return tag }\n",
  )
  const customOut = path.join(dataDir, 'custom-out')
  const build2 = await runCliCaptured(['plugins', 'build', '--dir', pluginDir, '--out', customOut, '--module', 'index.tsx'], env)
  assert.equal(build2.code, 0, build2.err)
  assert.ok(build2.out.includes('Built 1 client module(s) for built-pl'))
  const manifest2 = JSON.parse(await fsp.readFile(path.join(customOut, 'manifest.json'), 'utf8')) as {
    modules: Record<string, { entryFile: string }>
  }
  const compiledCode = await fsp.readFile(path.join(customOut, manifest2.modules['index.tsx']!.entryFile), 'utf8')
  assert.match(compiledCode, /bundled-dep-tag/)

  // 2b. CLI lenient manifest policy: empty clientRoot falls back to default ./client, explicit --out
  // ignores non-string clientDist, clientDependencies trims whitespace before passing to the compiler,
  // and whitespace-only clientDependencies rejects with invalid_plugin_manifest.
  await fsp.writeFile(
    path.join(pluginDir, 'plugin.json'),
    JSON.stringify({ id: 'built-pl', main: 'index.ts', clientRoot: '', clientDist: 2, clientDependencies: [' tiny-cli-dep ', 'tiny-cli-dep'] }),
  )
  const overrideOut = path.join(dataDir, 'override-out')
  const build2b = await runCliCaptured(['plugins', 'build', '--dir', pluginDir, '--out', overrideOut, '--json'], env)
  assert.equal(build2b.code, 0, build2b.err)
  const build2bBody = JSON.parse(build2b.out) as {
    outDir: string
    manifest: { modules: Record<string, { entryFile: string }> }
  }
  assert.equal(build2bBody.outDir, overrideOut)
  const compiled2b = await fsp.readFile(path.join(overrideOut, build2bBody.manifest.modules['index.tsx']!.entryFile), 'utf8')
  assert.match(compiled2b, /bundled-dep-tag/)

  const blankDepsPlugin = path.join(dataDir, 'blank-deps-pl')
  await fsp.mkdir(blankDepsPlugin, { recursive: true })
  await fsp.writeFile(path.join(blankDepsPlugin, 'plugin.json'), JSON.stringify({ id: 'blank-deps-pl', clientDependencies: ['   '] }))
  // Dangerous outDir guard runs before clientDependencies validation (returns invalid_plugin_definition first).
  const dangerOutWithBlankDeps = await runCliCaptured(['plugins', 'build', blankDepsPlugin, '--out', blankDepsPlugin, '--json'], env)
  assert.notEqual(dangerOutWithBlankDeps.code, 0)
  assert.equal(parseCliError(dangerOutWithBlankDeps).code, 'invalid_plugin_definition')
  // With a safe output directory, blank clientDependencies rejects with invalid_plugin_manifest.
  const blankDepsRes = await runCliCaptured(['plugins', 'build', blankDepsPlugin, '--json'], env)
  assert.notEqual(blankDepsRes.code, 0)
  assert.equal(parseCliError(blankDepsRes).code, 'invalid_plugin_manifest')

  // Restore valid manifest for subsequent outDir guard checks below.
  await fsp.writeFile(
    path.join(pluginDir, 'plugin.json'),
    JSON.stringify({ id: 'built-pl', main: 'index.ts', clientRoot: './client', clientDependencies: ['tiny-cli-dep'] }),
  )

  // 3. Reject missing target directory and escaping clientRoot explicitly
  const missing = await runCliCaptured(['plugins', 'build', path.join(dataDir, 'does-not-exist'), '--json'], env)
  assert.notEqual(missing.code, 0)
  assert.equal(parseCliError(missing).code, 'client_root_invalid')

  const badPlugin = path.join(dataDir, 'escape-pl')
  await fsp.mkdir(badPlugin, { recursive: true })
  await fsp.writeFile(path.join(badPlugin, 'plugin.json'), JSON.stringify({ id: 'escape-pl', clientRoot: '../outside' }))
  const escaping = await runCliCaptured(['plugins', 'build', badPlugin, '--json'], env)
  assert.notEqual(escaping.code, 0)
  assert.equal(parseCliError(escaping).code, 'invalid_plugin_definition')

  // 3b. The implicit default `client/` directory is subject to the same containment check: a `client` symlink
  // pointing outside the plugin root must be rejected before any build (never silently bundled as external sources).
  const linkedPlugin = path.join(dataDir, 'linked-client-pl')
  const outsideClient = path.join(dataDir, 'outside-client')
  await fsp.mkdir(linkedPlugin, { recursive: true })
  await fsp.mkdir(outsideClient, { recursive: true })
  await fsp.writeFile(path.join(linkedPlugin, 'plugin.json'), JSON.stringify({ id: 'linked-client-pl' }))
  await fsp.writeFile(path.join(outsideClient, 'index.tsx'), 'export const x = 1\n')
  await fsp.symlink(outsideClient, path.join(linkedPlugin, 'client'), 'junction')
  const linkedClient = await runCliCaptured(['plugins', 'build', linkedPlugin, '--json'], env)
  assert.notEqual(linkedClient.code, 0)
  const linkedErr = parseCliError(linkedClient)
  assert.equal(linkedErr.code, 'invalid_plugin_definition')
  assert.match(linkedErr.message, /clientRoot symlink escapes plugin directory/)

  // 3c. Enclosing/symlink/root outDir and non-directory parent clientRoot map cleanly to CliError(invalid_plugin_definition)
  // without leaking HelmxError or touching source files.
  const outSym = path.join(dataDir, 'out-symlink')
  await fsp.symlink(customOut, outSym, 'junction')
  for (const badOut of [pluginDir, path.dirname(pluginDir), path.join(pluginDir, 'client'), outSym, path.parse(pluginDir).root]) {
    const res = await runCliCaptured(['plugins', 'build', pluginDir, '--out', badOut, '--json'], env)
    assert.notEqual(res.code, 0, `expected failure for --out ${badOut}`)
    assert.equal(parseCliError(res).code, 'invalid_plugin_definition')
  }
  const fileParentPlugin = path.join(dataDir, 'file-parent-pl')
  await fsp.mkdir(fileParentPlugin, { recursive: true })
  await fsp.writeFile(path.join(fileParentPlugin, 'blocker'), 'not a dir\n')
  await fsp.writeFile(path.join(fileParentPlugin, 'plugin.json'), JSON.stringify({ id: 'file-parent-pl', clientRoot: './blocker/sub' }))
  const fileParentRes = await runCliCaptured(['plugins', 'build', fileParentPlugin, '--json'], env)
  assert.notEqual(fileParentRes.code, 0)
  const fileParentErr = parseCliError(fileParentRes)
  assert.equal(fileParentErr.code, 'invalid_plugin_definition')
  assert.match(fileParentErr.message, /parent is not a directory/)
})

test('plugins types: syncs offline .helmx/types, cleans stale files, preserves user tsconfig.json, and validates guards', async (t) => {
  const dataDir = useTempDir(t, 'helmx-cli-types-')
  const env = makeCliEnv('http://127.0.0.1:1', dataDir)

  // 1. Target directory with no tsconfig.json (positional <dir>)
  const pluginDir = path.join(dataDir, 'manual-plugin')
  await fsp.mkdir(path.join(pluginDir, '.helmx', 'types', 'stale-dir'), { recursive: true })
  await fsp.writeFile(path.join(pluginDir, '.helmx', 'types', 'stale-dir', 'old.d.ts'), 'export {}\n', 'utf8')

  const r1 = await runCliCaptured(['plugins', 'types', pluginDir, '--json'], env)
  assert.equal(r1.code, 0, r1.err)
  const body1 = JSON.parse(r1.out) as {
    dir: string
    typesDir: string
    sdkVersion: string
    filesWritten: number
    files: string[]
    tsconfigStatus: string
    recommendedCompilerOptions: { baseUrl: string; paths: Record<string, string[]> }
  }
  assert.equal(body1.dir, pluginDir)
  assert.equal(body1.typesDir, path.join(pluginDir, '.helmx', 'types'))
  assert.ok(body1.filesWritten >= 10)
  assert.equal(body1.tsconfigStatus, 'missing')
  assert.ok(body1.recommendedCompilerOptions.paths['@helmx/protocol']?.includes('./.helmx/types/protocol/index.d.ts'))
  assert.ok(body1.recommendedCompilerOptions.paths['@helmx/protocol/browser']?.includes('./.helmx/types/protocol/browser.d.ts'))
  assert.ok(body1.recommendedCompilerOptions.paths['@helmx/ui']?.includes('./.helmx/types/ui/index.d.ts'))
  assert.ok(body1.recommendedCompilerOptions.paths['@helmx/plugin-client']?.includes('./.helmx/types/plugin-client/index.d.ts'))
  assert.ok(existsSync(path.join(pluginDir, '.helmx', 'types', 'protocol', 'index.d.ts')))
  assert.ok(existsSync(path.join(pluginDir, '.helmx', 'types', 'protocol', 'browser.d.ts')))
  assert.ok(existsSync(path.join(pluginDir, '.helmx', 'types', 'ui', 'index.d.ts')))
  assert.ok(existsSync(path.join(pluginDir, '.helmx', 'types', 'plugin-client', 'index.d.ts')))
  assert.ok(existsSync(path.join(pluginDir, '.helmx', 'types', 'shims', 'peers.d.ts')))
  assert.ok(existsSync(path.join(pluginDir, '.helmx', 'types', 'shims', 'react.d.ts')))
  assert.ok(existsSync(path.join(pluginDir, '.helmx', 'types', 'shims', 'react-jsx-runtime.d.ts')))
  // Stale files inside .helmx/types are cleaned; missing tsconfig.json is NOT created unexpectedly.
  assert.equal(existsSync(path.join(pluginDir, '.helmx', 'types', 'stale-dir', 'old.d.ts')), false)
  assert.equal(existsSync(path.join(pluginDir, 'tsconfig.json')), false)

  // 2. Existing user tsconfig.json without Helmx paths: never clobbered, reported as needs_paths
  const bareTsconfig = '{\n  "compilerOptions": {\n    "strict": true\n  }\n}\n'
  await fsp.writeFile(path.join(pluginDir, 'tsconfig.json'), bareTsconfig, 'utf8')
  const r2 = await runCliCaptured(['plugins', 'types', '--dir', pluginDir], env)
  assert.equal(r2.code, 0, r2.err)
  assert.ok(r2.out.includes('Synced Helmx SDK types'))
  assert.ok(r2.out.includes('tsconfig.json was not modified (status: needs_paths)'))
  assert.ok(r2.out.includes('@helmx/protocol'))
  assert.equal(await fsp.readFile(path.join(pluginDir, 'tsconfig.json'), 'utf8'), bareTsconfig)

  // 3. Existing JSONC tsconfig.json with comments and trailing commas: parses cleanly and remains untouched
  const jsoncTsconfig = '// user comment\n{\n  /* block comment */ "compilerOptions": { "strict": true, }\n}\n'
  await fsp.writeFile(path.join(pluginDir, 'tsconfig.json'), jsoncTsconfig, 'utf8')
  const r3 = await runCliCaptured(['plugins', 'types', '--json'], env, { cwd: pluginDir })
  assert.equal(r3.code, 0, r3.err)
  assert.equal((JSON.parse(r3.out) as { tsconfigStatus: string }).tsconfigStatus, 'needs_paths')
  assert.equal(await fsp.readFile(path.join(pluginDir, 'tsconfig.json'), 'utf8'), jsoncTsconfig)

  // 3b. Valid JSONC with configured Helmx paths -> status configured; invalid syntax -> unreadable
  const jsoncConfigured =
    `// header // path\n{\n  "compilerOptions": {\n    "paths": ${JSON.stringify(body1.recommendedCompilerOptions.paths)},\n  },\n}\n`
  await fsp.writeFile(path.join(pluginDir, 'tsconfig.json'), jsoncConfigured, 'utf8')
  const r3b = await runCliCaptured(['plugins', 'types', '--json'], env, { cwd: pluginDir })
  assert.equal(r3b.code, 0, r3b.err)
  assert.equal((JSON.parse(r3b.out) as { tsconfigStatus: string }).tsconfigStatus, 'configured')

  const invalidTsconfig = '{ not valid jsonc'
  await fsp.writeFile(path.join(pluginDir, 'tsconfig.json'), invalidTsconfig, 'utf8')
  const r3c = await runCliCaptured(['plugins', 'types', '--json'], env, { cwd: pluginDir })
  assert.equal(r3c.code, 0, r3c.err)
  assert.equal((JSON.parse(r3c.out) as { tsconfigStatus: string }).tsconfigStatus, 'unreadable')

  // 4. Existing tsconfig.json already configured with Helmx paths -> status configured
  const configuredTsconfig = JSON.stringify(
    { compilerOptions: body1.recommendedCompilerOptions },
    null,
    2,
  )
  await fsp.writeFile(path.join(pluginDir, 'tsconfig.json'), configuredTsconfig, 'utf8')
  const r4 = await runCliCaptured(['plugins', 'types', pluginDir], env)
  assert.equal(r4.code, 0, r4.err)
  assert.ok(r4.out.includes('tsconfig.json already configures Helmx SDK paths.'))
  assert.equal(await fsp.readFile(path.join(pluginDir, 'tsconfig.json'), 'utf8'), configuredTsconfig)

  // 5. Validation & symlink safety guards
  const missingDir = await runCliCaptured(['plugins', 'types', path.join(dataDir, 'does-not-exist'), '--json'], env)
  assert.notEqual(missingDir.code, 0)
  assert.equal(parseCliError(missingDir).code, 'invalid_target_dir')

  const conflict = await runCliCaptured(['plugins', 'types', pluginDir, '--dir', pluginDir, '--json'], env)
  assert.notEqual(conflict.code, 0)
  assert.equal(parseCliError(conflict).code, 'conflicting_flags')

  const symlinkPlugin = path.join(dataDir, 'symlink-plugin')
  const outsideTarget = path.join(dataDir, 'outside-types')
  await fsp.mkdir(path.join(symlinkPlugin, '.helmx'), { recursive: true })
  await fsp.mkdir(outsideTarget, { recursive: true })
  await fsp.symlink(outsideTarget, path.join(symlinkPlugin, '.helmx', 'types'), 'junction')
  const symRes = await runCliCaptured(['plugins', 'types', symlinkPlugin, '--json'], env)
  assert.notEqual(symRes.code, 0)
  assert.equal(parseCliError(symRes).code, 'invalid_target_dir')
})

test('plugins install --enable surfaces enableError and exits non-zero; plugins client --output resolves cwd and reports UTF-8 bytes', async (t) => {
  const dataDir = useTempDir(t, 'helmx-cli-dx-')
  const workDir = useTempDir(t, 'helmx-cli-client-cwd-')
  const utf8Code = 'export const msg = "你好，世界";\n'
  const expectedUtf8Bytes = Buffer.byteLength(utf8Code, 'utf8')
  assert.notEqual(expectedUtf8Bytes, utf8Code.length)

  const hub = await startMockHub(
    {
      'POST /api/plugins/install': () => ({
        status: 201,
        body: {
          record: {
            id: 'inst-1',
            pluginId: 'my:pl',
            source: { kind: 'local', raw: '/srv/my-pl', path: '/srv/my-pl' },
            installPath: '/data/plugins/my:pl',
            version: '1.0.0',
            installedAt: 1,
            updatedAt: 1,
          },
          summary: makePluginSummary({ id: 'my:pl', enabled: false, status: 'disabled' }),
          enableError: { code: 'plugin_enable_failed', message: 'missing config key API_KEY' },
        },
      }),
      'POST /api/plugins/my%3Apl/remove': () => ({
        body: { pluginId: 'my:pl', installPath: '/data/plugins/my:pl', wasEnabled: false, installId: 'inst-1' },
      }),
    },
    { autoRegisterCleanup: t },
  )
  const env = makeCliEnv(hub.url, dataDir)

  // plugins install --enable with enableError: human mode exits 1 and surfaces enableError
  const rHuman = await runCliCaptured(['plugins', 'install', '/srv/my-pl', '--enable'], env)
  assert.equal(rHuman.code, 1)
  assert.ok(rHuman.out.includes('Installed my:pl'))
  assert.ok(rHuman.err.includes('plugin_enable_failed'))
  assert.ok(rHuman.err.includes('missing config key API_KEY'))

  // --json mode prints full result with enableError and exits 1
  const rJson = await runCliCaptured(['plugins', 'install', '/srv/my-pl', '--enable', '--json'], env)
  assert.equal(rJson.code, 1)
  const installBody = JSON.parse(rJson.out) as { enableError?: { code: string; message: string } }
  assert.equal(installBody.enableError?.code, 'plugin_enable_failed')

  // plugins remove uses ctx.io.stdin TTY readLine without touching global process.stdin
  let sawPrompt = false
  const denied = await runCliCaptured(['plugins', 'remove', 'my:pl'], env, {
    stdin: {
      isTTY: true,
      readAll: async () => 'no',
      readLine: async (prompt) => {
        sawPrompt = prompt.includes('my:pl')
        return 'no'
      },
    },
  })
  assert.equal(sawPrompt, true)
  assert.equal(denied.code, 1)
  assert.ok(denied.err.includes('not_confirmed'))

  const confirmed = await runCliCaptured(['plugins', 'remove', 'my:pl'], env, {
    stdin: { isTTY: true, readAll: async () => '', readLine: async () => 'yes' },
  })
  assert.equal(confirmed.code, 0, confirmed.err)
  assert.ok(confirmed.out.includes('Removed my:pl'))

  // plugins client --output resolves against ctx.cwd and reports UTF-8 byte count
  const clientRes = await runCliCaptured(
    ['plugins', 'client', 'my:pl', '--output', 'out/bundle.mjs', '--json'],
    env,
    {
      cwd: workDir,
      fetch: (async () =>
        new Response(utf8Code, {
          status: 200,
          headers: { 'content-type': 'application/javascript', 'x-helmx-client-hash': 'hash-utf8' },
        })) as unknown as typeof fetch,
    },
  )
  // Expect write failure if parent dir doesn't exist OR ensure directory exists first: test existing dir
  assert.equal(clientRes.code, 1)
  await fsp.mkdir(path.join(workDir, 'out'), { recursive: true })
  const clientOk = await runCliCaptured(
    ['plugins', 'client', 'my:pl', '--output', 'out/bundle.mjs', '--json'],
    env,
    {
      cwd: workDir,
      fetch: (async () =>
        new Response(utf8Code, {
          status: 200,
          headers: { 'content-type': 'application/javascript', 'x-helmx-client-hash': 'hash-utf8' },
        })) as unknown as typeof fetch,
    },
  )
  assert.equal(clientOk.code, 0, clientOk.err)
  const expectedOut = path.join(workDir, 'out', 'bundle.mjs')
  assert.deepEqual(JSON.parse(clientOk.out), {
    pluginId: 'my:pl',
    module: 'client.tsx',
    contentHash: 'hash-utf8',
    bytes: expectedUtf8Bytes,
    outputPath: expectedOut,
  })
  assert.equal(await fsp.readFile(expectedOut, 'utf8'), utf8Code)
})

test('writeSdkTypesToDir backs up existing .helmx/types before atomic swap and restores on failure', async (t) => {
  const pluginDir = useTempDir(t, 'helmx-sdk-rollback-')
  const typesDir = path.join(pluginDir, '.helmx', 'types')
  await fsp.mkdir(typesDir, { recursive: true })
  await fsp.writeFile(path.join(typesDir, 'existing.d.ts'), 'export const keep = true\n', 'utf8')

  let callCount = 0
  await assert.rejects(
    () =>
      writeSdkTypesToDir(pluginDir, {
        async rename(src, dest) {
          callCount += 1
          if (callCount === 2) {
            throw new Error('simulated swap failure')
          }
          await fsp.rename(src, dest)
        },
      }),
    /simulated swap failure/,
  )
  assert.equal(await fsp.readFile(path.join(typesDir, 'existing.d.ts'), 'utf8'), 'export const keep = true\n')
  const leftovers = await fsp.readdir(path.join(pluginDir, '.helmx'))
  assert.deepEqual(leftovers, ['types'])

  // When both swap and restore fail, CLI surfaces its own CliError('write_failed') with both diagnostics.
  let doubleFailCount = 0
  await assert.rejects(
    () =>
      writeSdkTypesToDir(pluginDir, {
        async rename(src, dest) {
          doubleFailCount += 1
          if (doubleFailCount === 2) throw new Error('swap fail')
          if (doubleFailCount === 3) throw new Error('restore fail')
          await fsp.rename(src, dest)
        },
      }),
    (err: unknown) =>
      err instanceof CliError &&
      err.code === 'write_failed' &&
      /failed to replace SDK types/.test(err.message) &&
      /swap fail/.test(err.message) &&
      /restore fail/.test(err.message),
  )
})

test('SDK types snapshot reuse is content-verified: a built dist snapshot is trusted only while its fingerprint cache and output hash still match', async (t) => {
  const repoRoot = useTempDir(t, 'helmx-sdk-fingerprint-')
  const cliPkgRoot = path.join(repoRoot, 'packages', 'cli')
  const scriptPath = path.join(cliPkgRoot, 'scripts', 'generate-sdk-types.mjs')
  const outFile = path.join(cliPkgRoot, 'dist', 'sdk-types-snapshot.js')
  const cacheFile = path.join(repoRoot, 'node_modules', '.cache', 'helmx-build', 'cli-sdk-types-fingerprint.json')
  const generatorSource = '// fixture generator\n'
  const payloadModule = 'export const EMBEDDED_SDK_TYPES_PAYLOAD = "abc"\n'
  await fsp.mkdir(path.dirname(outFile), { recursive: true })
  await fsp.mkdir(path.dirname(scriptPath), { recursive: true })
  await fsp.mkdir(path.join(cliPkgRoot), { recursive: true })
  await fsp.writeFile(path.join(cliPkgRoot, 'package.json'), '{"name":"@helmx/cli","version":"0.0.0"}\n', 'utf8')
  await fsp.writeFile(scriptPath, generatorSource, 'utf8')
  const locations = { cliPkgRoot, repoRoot, scriptPath }
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
  const writeCacheRecord = async () => {
    await fsp.mkdir(path.dirname(cacheFile), { recursive: true })
    await fsp.writeFile(
      cacheFile,
      `${JSON.stringify({
        schemaVersion: 2,
        fingerprint: computeInputsFingerprint(locations),
        outputSha256: sha256(payloadModule),
        fileCount: 1,
        payloadBytes: 3,
      })}\n`,
      'utf8',
    )
  }

  // A cache record without a built output (e.g. dist/ wiped) is nothing to reuse.
  await writeCacheRecord()
  assert.equal(verifyBuiltSdkTypesSnapshot(locations), null)

  // A built output without its cache record is untrusted: the file may be the tsc `null` stub.
  await fsp.writeFile(outFile, payloadModule, 'utf8')
  await fsp.rm(cacheFile)
  assert.equal(verifyBuiltSdkTypesSnapshot(locations), null)

  // Output + matching record verifies and exposes the output path the CLI imports.
  await writeCacheRecord()
  const verified = verifyBuiltSdkTypesSnapshot(locations)
  assert.ok(verified !== null)
  assert.equal(verified.outFile, outFile)
  assert.equal(verified.fingerprint, computeInputsFingerprint(locations))
  assert.equal(verified.fileCount, 1)
  assert.equal(verified.payloadBytes, 3)

  // Output bytes drifting from the recorded hash (stale or tampered file) is rejected.
  await fsp.writeFile(outFile, 'export const EMBEDDED_SDK_TYPES_PAYLOAD = null\n', 'utf8')
  assert.equal(verifyBuiltSdkTypesSnapshot(locations), null)

  // Changed inputs (here: the generator script) invalidate the recorded fingerprint regardless of mtimes.
  await fsp.writeFile(outFile, payloadModule, 'utf8')
  await fsp.appendFile(scriptPath, '// edited\n', 'utf8')
  assert.equal(verifyBuiltSdkTypesSnapshot(locations), null)

  // A corrupt cache record is rejected rather than guessed from.
  await fsp.writeFile(scriptPath, generatorSource, 'utf8')
  await fsp.writeFile(cacheFile, '{ not json', 'utf8')
  assert.equal(verifyBuiltSdkTypesSnapshot(locations), null)
})

test('plugins build --bundle: compiles standalone plugin, runs 4-stage doctor, enforces mutual exclusion and error codes', async (t) => {
  const dataDir = useTempDir(t, 'helmx-cli-standalone-bundle-')
  const env = makeCliEnv('http://127.0.0.1:1', dataDir)

  // 1. Scaffold a full plugin with clientRoot: './client', add a pure-JS backend dep + frontend dep.
  const initRes = await runCliCaptured(['plugins', 'init', 'bundle-demo', '--dir', dataDir, '--json'], env)
  assert.equal(initRes.code, 0, initRes.err)
  const { dir: pluginDir } = JSON.parse(initRes.out) as { dir: string }

  const backDepDir = path.join(pluginDir, 'node_modules', 'tiny-back-helper')
  const uiDepDir = path.join(pluginDir, 'node_modules', 'tiny-ui-helper')
  await fsp.mkdir(backDepDir, { recursive: true })
  await fsp.mkdir(uiDepDir, { recursive: true })
  await fsp.writeFile(
    path.join(backDepDir, 'package.json'),
    JSON.stringify({ name: 'tiny-back-helper', type: 'module', main: 'index.js' }),
  )
  await fsp.writeFile(
    path.join(backDepDir, 'index.js'),
    'export const formatTag = (v) => `standalone:${v}`\n',
  )
  await fsp.writeFile(
    path.join(uiDepDir, 'package.json'),
    JSON.stringify({ name: 'tiny-ui-helper', type: 'module', main: 'index.js' }),
  )
  await fsp.writeFile(
    path.join(uiDepDir, 'index.js'),
    'export const uiMarker = "standalone-ui-marker"\n',
  )
  await fsp.writeFile(
    path.join(pluginDir, 'plugin.json'),
    JSON.stringify(
      {
        id: 'bundle-demo',
        name: 'Bundle Demo',
        version: '0.3.0',
        main: 'index.ts',
        clientRoot: './client',
        clientDependencies: ['tiny-ui-helper'],
      },
      null,
      2,
    ),
  )
  await fsp.writeFile(
    path.join(pluginDir, 'package.json'),
    JSON.stringify({
      name: 'bundle-demo',
      version: '0.3.0',
      dependencies: { 'tiny-back-helper': '^1.0.0', 'tiny-ui-helper': '^1.0.0' },
    }),
  )
  await fsp.writeFile(
    path.join(pluginDir, 'index.ts'),
    [
      "import type { PluginDefinition } from '@helmx/protocol'",
      "import { formatTag } from 'tiny-back-helper'",
      'export default {',
      "  id: 'bundle-demo',",
      "  name: 'Bundle Demo',",
      "  version: '0.3.0',",
      "  clientRoot: './client',",
      '  definePlugin(ctx) {',
      '    ctx.action({',
      "      id: 'tag',",
      "      description: 'Format tag',",
      '      inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },',
      '      outputSchema: { type: "object", properties: { tagged: { type: "string" } }, required: ["tagged"], additionalProperties: false },',
      '      idempotent: true,',
      '      handler: (input: { text: string }) => ({ tagged: formatTag(input.text) }),',
      '    })',
      '    ctx.ui.workbenchPanel({',
      "      id: 'demo-panel',",
      "      label: 'Demo Panel',",
      "      client: { module: 'index.tsx', export: 'DemoPanel' },",
      '    })',
      '  },',
      '} satisfies PluginDefinition',
    ].join('\n'),
  )
  await fsp.writeFile(
    path.join(pluginDir, 'client', 'index.tsx'),
    [
      "import { uiMarker } from 'tiny-ui-helper'",
      'export function DemoPanel() { return uiMarker }',
    ].join('\n'),
  )

  // 2. Mutual exclusion checks: --bundle with --out or --module must reject cleanly.
  const bundleOut = path.join(dataDir, 'bundle-out')
  const conflictOut = await runCliCaptured(['plugins', 'build', pluginDir, '--bundle', bundleOut, '--out', path.join(dataDir, 'x'), '--json'], env)
  assert.notEqual(conflictOut.code, 0)
  assert.equal(parseCliError(conflictOut).code, 'conflicting_flags')

  const conflictMod = await runCliCaptured(['plugins', 'build', pluginDir, '--bundle', bundleOut, '--module', 'index.tsx', '--json'], env)
  assert.notEqual(conflictMod.code, 0)
  assert.equal(parseCliError(conflictMod).code, 'conflicting_flags')

  // 3. Build standalone bundle via CLI (--json) -> passes 4-stage doctor, zero .gz, no package.json.
  const bundleRes = await runCliCaptured(['plugins', 'build', pluginDir, '--bundle', bundleOut, '--json'], env)
  assert.equal(bundleRes.code, 0, bundleRes.err)
  const body = JSON.parse(bundleRes.out) as {
    pluginId: string
    outDir: string
    files: string[]
    totalBytes: number
    hasClient: boolean
    sizeWarning?: string
  }
  assert.equal(body.pluginId, 'bundle-demo')
  assert.equal(body.outDir, bundleOut)
  assert.equal(body.hasClient, true)
  assert.equal(body.sizeWarning, undefined)
  assert.equal(body.files.some((f) => f.endsWith('.gz')), false)
  assert.equal(existsSync(path.join(bundleOut, 'package.json')), false)
  assert.equal(existsSync(path.join(bundleOut, 'index.mjs')), true)
  assert.equal(existsSync(path.join(bundleOut, 'plugin.json')), true)
  assert.equal(existsSync(path.join(bundleOut, 'dist-client', 'manifest.json')), true)

  // 4. Default build without --bundle preserves existing dist-client + .gz behavior.
  const defaultBuild = await runCliCaptured(['plugins', 'build', pluginDir, '--json'], env)
  assert.equal(defaultBuild.code, 0, defaultBuild.err)
  const defaultBody = JSON.parse(defaultBuild.out) as {
    outDir: string
    manifest: { modules: Record<string, { entryFile: string }> }
  }
  const defaultEntry = defaultBody.manifest.modules['index.tsx']!.entryFile
  assert.equal(existsSync(path.join(defaultBody.outDir, `${defaultEntry}.gz`)), true)

  // 5. Dangling client export must fail 4-stage doctor with plugin_bundle_doctor_failed and leave outDir absent.
  const brokenDir = path.join(dataDir, 'broken-export-pl')
  await fsp.mkdir(path.join(brokenDir, 'client'), { recursive: true })
  await fsp.writeFile(
    path.join(brokenDir, 'plugin.json'),
    JSON.stringify({ id: 'broken-export-pl', main: 'index.ts', clientRoot: './client' }),
  )
  await fsp.writeFile(
    path.join(brokenDir, 'index.ts'),
    [
      'export default {',
      "  id: 'broken-export-pl',",
      '  definePlugin(ctx: any) {',
      "    ctx.ui.workbenchPanel({ id: 'p', label: 'P', client: { module: 'index.tsx', export: 'MissingExport' } })",
      '  },',
      '}',
    ].join('\n'),
  )
  await fsp.writeFile(path.join(brokenDir, 'client', 'index.tsx'), 'export function WrongName() { return null }\n')
  const brokenOut = path.join(dataDir, 'broken-out')
  const brokenRes = await runCliCaptured(['plugins', 'build', brokenDir, '--bundle', brokenOut, '--json'], env)
  assert.notEqual(brokenRes.code, 0)
  assert.equal(parseCliError(brokenRes).code, 'plugin_bundle_doctor_failed')
  assert.equal(existsSync(brokenOut), false, 'doctor failure must not write outDir')
})
