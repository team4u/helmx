import { useTempDir } from '@helmx/test-kit/node'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'vitest'
import { planBuildStages, runBuildPlan } from '../../../../scripts/build.mjs'
import { nativeTscBin } from '../../../../scripts/typecheck.mjs'
import { writeTree } from './helpers.js'

const deps = { base: [], lib: ['base'], app: ['lib'], plugins: [] }
const all = Object.keys(deps)
const infoFile = (pkg: string) => `node_modules/.cache/tsc/${pkg}.tsbuildinfo`
const read = (root: string, rel: string) => readFileSync(path.join(root, rel), 'utf8')

// Record which projects lack incremental state immediately before the real native build.
function fixture(root: string, cache: string) {
  writeTree(root, {
    'tsconfig.base.json': JSON.stringify({ compilerOptions: { target: 'ES2022', lib: ['ES5'], types: [], skipLibCheck: true, declaration: true, sourceMap: true } }),
    'tsc.mjs': `
      import { existsSync, appendFileSync } from 'node:fs'
      const missing = process.argv.slice(3).map(dir => dir.slice('packages/'.length))
        .filter(pkg => !existsSync('node_modules/.cache/tsc/' + pkg + '.tsbuildinfo'))
      appendFileSync('calls', JSON.stringify(missing) + '\\n')
      if (existsSync('fail')) process.exit(17)
      if (existsSync('edit')) appendFileSync('packages/base/src/index.ts', '\\nexport const edited = 1')
      await import(${JSON.stringify(pathToFileURL(nativeTscBin).href)})
    `,
  })
  for (const [pkg, refs] of Object.entries(deps)) {
    writeTree(root, {
      [`packages/${pkg}/src/index.ts`]: 'export const value = 1',
      [`packages/${pkg}/src/helper.ts`]: 'export const helper = 2',
      [`packages/${pkg}/tsconfig.json`]: JSON.stringify({
        extends: '../../tsconfig.base.json',
        compilerOptions: { composite: true, rootDir: 'src', outDir: 'dist', tsBuildInfoFile: `../../${infoFile(pkg)}` },
        include: ['src/**/*.ts'], exclude: ['src/*/client'], references: refs.map(name => ({ path: `../${name}` })),
      }),
    })
  }
  const run = (packages = all, env: NodeJS.ProcessEnv = {}, force = false) => {
    const plan = planBuildStages({ repoRoot: root, tscBin: 'tsc.mjs', mode: packages.length === all.length ? 'full' : 'unit-deps', force })
    plan.tscCommand.args = ['tsc.mjs', '-b', ...packages.map(pkg => `packages/${pkg}`)]
    return runBuildPlan({ ...plan, cleanPackages: packages, webCommand: null, postTscCommands: [], payloadCommand: null }, {
      repoRoot: root, quiet: true,
      env: { ...process.env, CI: 'false', HELMX_CLEAN_DIST: '0', HELMX_SHARED_CAS: '1', HELMX_SHARED_CAS_DIR: cache, ...env },
    })
  }
  const calls = () => existsSync(path.join(root, 'calls')) ? read(root, 'calls').trim().split('\n').map(line => JSON.parse(line)) : []
  return { run, calls }
}

test('overlapping backend builds share one native invocation and restore complete packages across modes', async t => {
  const root = useTempDir(t, 'helmx-backend-concurrent-')
  const cache = path.join(root, 'shared')
  const left = path.join(root, 'left')
  const right = path.join(root, 'right')
  const a = fixture(left, cache)
  const b = fixture(right, cache)
  assert.deepEqual(await Promise.all([a.run(), b.run([...all].reverse())]), [0, 0])
  assert.equal(a.calls().length + b.calls().length, 1)
  for (const pkg of all) {
    for (const file of [infoFile(pkg), ...['js', 'js.map', 'd.ts'].map(ext => `packages/${pkg}/dist/index.${ext}`)]) {
      assert.equal(read(left, file), read(right, file))
    }
  }
  const peer = fixture(path.join(root, 'unit'), cache)
  assert.equal(await peer.run(['base', 'lib']), 0)
  assert.deepEqual(peer.calls(), [])
})

test('a source edit invalidates its consumers transitively, preserving unrelated outputs and plugin clients', async t => {
  const root = useTempDir(t, 'helmx-backend-closure-')
  const cache = path.join(root, 'shared')
  assert.equal(await fixture(path.join(root, 'original'), cache).run(), 0)
  const peer = path.join(root, 'peer')
  const build = fixture(peer, cache)
  writeTree(peer, {
    'packages/base/src/index.ts': 'export const value = 3',
    'packages/plugins/src/example/client/index.ts': 'export const client = 1',
    'packages/plugins/dist/example/dist-client/chunk.js': 'local client',
    'packages/base/dist/index.js': 'stale', [infoFile('base')]: 'untrusted',
  })
  assert.equal(await build.run(), 0)
  assert.deepEqual(build.calls(), [['base', 'lib', 'app']])
  assert.match(read(peer, 'packages/base/dist/index.js'), /value = 3/)
  assert.equal(read(peer, 'packages/plugins/dist/example/dist-client/chunk.js'), 'local client')
  writeTree(peer, { 'packages/app/src/index.ts': 'export const value = 4' })
  utimesSync(path.join(peer, 'packages/app/src/index.ts'), 1, 1)
  assert.equal(await build.run(), 0)
  assert.match(read(peer, 'packages/app/dist/index.js'), /value = 4/)
  assert.deepEqual(build.calls().at(-1), ['app'])
  assert.equal(await build.run(), 0)
  assert.equal(build.calls().length, 2)
  // Only the top-level plugin client is excluded by tsconfig.
  writeTree(peer, { 'packages/plugins/src/example/server/client/parser.ts': 'export const parser = 1' })
  assert.equal(await build.run(), 0)
  assert.deepEqual(build.calls().at(-1), ['plugins'])
  assert.match(read(peer, 'packages/plugins/dist/example/server/client/parser.js'), /parser = 1/)
})

test('local tampering, partial dist and damaged shared graphs cannot yield a false backend hit', async t => {
  const root = useTempDir(t, 'helmx-backend-repair-')
  const cache = path.join(root, 'shared')
  const build = fixture(root, cache)
  const run = () => build.run(['base'])
  assert.equal(await run(), 0)
  const js = 'packages/base/dist/index.js'
  const declaration = 'packages/base/dist/helper.d.ts'
  const info = infoFile('base')
  const expected = [js, declaration, info].map(file => read(root, file))
  writeTree(root, { [js]: 'bad', 'packages/base/dist/obsolete.js': 'removed' })
  assert.equal(await run(), 0)
  assert.equal(read(root, js), expected[0])
  writeTree(root, { [info]: 'bad' })
  rmSync(path.join(root, declaration))
  assert.equal(await run(), 0)
  assert.deepEqual([js, declaration, info].map(file => read(root, file)), expected)
  assert.ok(!existsSync(path.join(root, 'packages/base/dist/obsolete.js')))
  assert.equal(build.calls().length, 1)

  const namespace = path.join(cache, 'cas-v1', 'tsc-backend-base')
  const meta = path.join(namespace, readdirSync(namespace)[0]!, 'meta.json')
  const record = JSON.parse(readFileSync(meta, 'utf8'))
  delete record.extra.info
  writeFileSync(meta, JSON.stringify(record))
  rmSync(path.join(root, declaration))
  assert.equal(await run(), 0)
  assert.deepEqual(build.calls(), [['base'], ['base']])
  assert.equal(read(root, declaration), expected[1])
  const peer = fixture(path.join(root, 'peer'), cache)
  assert.equal(await peer.run(['base']), 0)
  assert.deepEqual(peer.calls(), [])
})

test('failed writers release flights and publish nothing, force and CI always invoke the compiler', async t => {
  const root = useTempDir(t, 'helmx-backend-bypass-')
  const cache = path.join(root, 'shared')
  const faulty = fixture(root, cache)
  writeTree(root, { fail: '' })
  assert.equal(await faulty.run(['base']), 17)
  rmSync(path.join(root, 'fail'))
  writeTree(root, { edit: '' })
  await assert.rejects(faulty.run(['base']), /inputs changed/)
  const peer = fixture(path.join(root, 'peer'), cache)
  assert.equal(await peer.run(['base']), 0)
  assert.deepEqual(peer.calls(), [['base']])
  assert.equal(await peer.run(['base'], {}, true), 0)
  for (const env of [{ CI: 'true' }, { CI: '1' }, { HELMX_SHARED_CAS: '0' }]) {
    assert.equal(await peer.run(['base'], env), 0)
  }
  assert.equal(peer.calls().length, 5)
})
