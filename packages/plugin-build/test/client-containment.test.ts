/**
 * Security containment boundary tests for PluginClientCompiler (`containmentPlugin` & `findPackageDirOf`):
 * - Unauthorized absolute path imports (POSIX, Windows drive, UNC, CSS `@import`, dynamic import,
 *   in-root absolute paths, and absolute paths into `node_modules`) are explicitly rejected;
 * - Empty `npmRoots` permits zero `node_modules` resolution via bare specifiers, relative traversal,
 *   nested `./node_modules`, symlinks (with or without extension), or absolute paths;
 * - Symlink escapes from `clientRoot`, into declared `node_modules`, inside declared npm packages,
 *   and via `package.json` `main`/`exports` are explicitly rejected while valid in-root and pnpm-style
 *   package symlinks continue to work;
 * - Transitive npm dependencies work when reachable from a declared package (including multi-hop,
 *   scoped packages, pnpm-style symlinked stores, and package `#imports`), while direct undeclared
 *   imports from `clientRoot`, relative escapes across packages, symlink escapes inside transitive
 *   packages, and orphan `node_modules` dirs without `package.json` are rejected;
 * - `findPackageDirOf` returns `null` (never `fileReal` and never walking past `node_modules` into
 *   an ancestor workspace `package.json`).
 */
import assert from 'node:assert/strict'
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, test, type TestContext } from 'vitest'
import { HelmxError } from '@helmx/protocol'
import { useTempDir } from '@helmx/test-kit/node'
import {
  clearClientCompilerMemoryCache,
  compilePluginClientModule,
  findPackageDirOf,
} from '../src/client-compiler.js'
import { evalBundle, writeFakePkg, writeFiles, writeJson } from './helpers/plugin-fixtures.js'

const makeDir = useTempDir

afterAll(() => {
  clearClientCompilerMemoryCache()
})

const realWorkDir = (t: TestContext): string => realpathSync(makeDir(t, 'helmx-client-containment-'))

async function assertCompileFails(
  pluginId: string,
  clientRoot: string,
  entry: string,
  cacheDir: string,
  expectPattern: RegExp,
  npmRoots?: Array<{ packageRoot: string; specifiers: string[] }>,
  msg?: string,
): Promise<void> {
  await assert.rejects(
    compilePluginClientModule(pluginId, clientRoot, entry, cacheDir, npmRoots ? { npmRoots } : undefined),
    (err: unknown) =>
      err instanceof HelmxError && err.code === 'client_compile_failed' && expectPattern.test(err.message),
    msg,
  )
}

describe('client-containment security boundaries', { concurrent: true }, () => {
test('unauthorized absolute imports are rejected across POSIX, Windows/UNC, in-root, node_modules, dynamic import, and CSS @import', async (t) => {
  const workDir = realWorkDir(t)
  const outsideDir = join(workDir, 'outside')
  const outsideNmDir = join(outsideDir, 'node_modules')
  mkdirSync(outsideDir, { recursive: true })
  const outsideTs = join(outsideDir, 'secret.ts')
  const outsideCss = join(outsideDir, 'secret.css')
  writeFileSync(outsideTs, 'export const secret = "leaked"\n', 'utf8')
  writeFileSync(outsideCss, '.leaked { color: red }\n', 'utf8')
  const evilPkgDir = writeFakePkg(outsideNmDir, 'evil-abs-pkg', {
    'index.js': 'export const evil = "abs-nm-leaked"\n',
    'style.css': '.evil-nm { color: red }\n',
  })
  const evilPkgEntry = join(evilPkgDir, 'index.js')
  const evilPkgCss = join(evilPkgDir, 'style.css')

  const pluginDir = join(workDir, 'plugin-abs')
  const declaredPkgDir = writeFakePkg(join(pluginDir, 'node_modules'), 'declared-pkg', {
    'index.js': 'export const ok = "declared"\n',
    'internal.js': 'export const hidden = "internal"\n',
  })
  const declaredInternal = join(declaredPkgDir, 'internal.js')
  const npmRoots = [{ packageRoot: pluginDir, specifiers: ['declared-pkg'] }]

  const cases: Array<{
    name: string
    source: string
    extraFiles?: Record<string, string>
    roots?: typeof npmRoots
    expectPattern: RegExp
  }> = [
    {
      name: 'posix-outside-file',
      source: `import { secret } from ${JSON.stringify(outsideTs)}\nexport const v = secret\n`,
      expectPattern: /unauthorized absolute/i,
    },
    {
      name: 'posix-outside-node-modules-empty-roots',
      source: `import { evil } from ${JSON.stringify(evilPkgEntry)}\nexport const v = evil\n`,
      expectPattern: /unauthorized absolute/i,
    },
    {
      name: 'posix-outside-node-modules-with-other-roots',
      source: `import { evil } from ${JSON.stringify(evilPkgEntry)}\nexport const v = evil\n`,
      roots: npmRoots,
      expectPattern: /unauthorized absolute/i,
    },
    {
      name: 'posix-declared-node-modules-bypass-exports',
      source: `import { ok } from 'declared-pkg'\nimport { hidden } from ${JSON.stringify(declaredInternal)}\nexport const v = ok + hidden\n`,
      roots: npmRoots,
      expectPattern: /unauthorized absolute/i,
    },
    {
      name: 'dynamic-absolute-node-modules',
      source: `export const load = () => import(${JSON.stringify(evilPkgEntry)})\n`,
      expectPattern: /unauthorized absolute/i,
    },
    {
      name: 'windows-drive-absolute',
      source: `import { x } from 'C:\\\\outside\\\\secret.ts'\nexport const v = x\n`,
      expectPattern: /unauthorized absolute/i,
    },
    {
      name: 'windows-unc-absolute',
      source: `import { x } from '\\\\\\\\server\\\\share\\\\secret.ts'\nexport const v = x\n`,
      expectPattern: /unauthorized absolute/i,
    },
    {
      name: 'css-absolute-outside',
      source: `import './styles.css'\nexport const v = 1\n`,
      extraFiles: { 'styles.css': `@import ${JSON.stringify(outsideCss)};\n.a { color: blue }\n` },
      expectPattern: /unauthorized absolute/i,
    },
    {
      name: 'css-absolute-node-modules',
      source: `import './styles.css'\nexport const v = 1\n`,
      extraFiles: { 'styles.css': `@import ${JSON.stringify(evilPkgCss)};\n.a { color: blue }\n` },
      expectPattern: /unauthorized absolute/i,
    },
  ]

  await Promise.all(
    cases.map(async (tc) => {
      const clientRoot = join(workDir, `abs-case-${tc.name}`)
      writeFiles(clientRoot, { ...(tc.extraFiles ?? {}), 'index.tsx': tc.source })
      await assertCompileFails(
        `test:abs-${tc.name}`,
        clientRoot,
        'index.tsx',
        join(workDir, 'cache'),
        tc.expectPattern,
        tc.roots ?? [],
        `case ${tc.name} must be explicitly rejected`,
      )
    }),
  )

  const inRootClient = join(workDir, 'abs-case-in-root')
  const localHelper = join(inRootClient, 'helper.ts')
  writeFiles(inRootClient, {
    'helper.ts': 'export const n = 1\n',
    'index.tsx': `import { n } from ${JSON.stringify(localHelper)}\nexport const v = n\n`,
  })
  await assertCompileFails('test:abs-in-root', inRootClient, 'index.tsx', join(workDir, 'cache'), /unauthorized absolute/i)
})

test('empty npmRoots forbids all node_modules access (bare, relative, extensionless, nested ./node_modules, symlink, absolute)', async (t) => {
  const workDir = realWorkDir(t)
  const pluginDir = join(workDir, 'empty-roots-plugin')
  const clientRoot = join(pluginDir, 'client')
  mkdirSync(clientRoot, { recursive: true })
  const pkgDir = writeFakePkg(join(pluginDir, 'node_modules'), 'sneaky-pkg', {
    'index.js': 'export const leaked = "from-nm"\n',
  })
  const pkgEntry = join(pkgDir, 'index.js')

  // Also test when clientRoot itself contains a nested node_modules directory (e.g. clientRoot === ".").
  writeFakePkg(join(clientRoot, 'node_modules'), 'nested-pkg', {
    'index.js': 'export const nested = "from-nested-nm"\n',
  })

  // Symlink inside clientRoot pointing into node_modules (both with and without extension in import specifier).
  symlinkSync(pkgEntry, join(clientRoot, 'linked-nm.js'))

  const vectors: Array<{ name: string; source: string; expectPattern: RegExp }> = [
    {
      name: 'bare',
      source: `import { leaked } from 'sneaky-pkg'\nexport const v = leaked\n`,
      expectPattern: /reject bare dependency/,
    },
    {
      name: 'relative-explicit',
      source: `import { leaked } from '../node_modules/sneaky-pkg/index.js'\nexport const v = leaked\n`,
      expectPattern: /out of bounds/,
    },
    {
      name: 'relative-extensionless',
      source: `import { leaked } from '../node_modules/sneaky-pkg/index'\nexport const v = leaked\n`,
      expectPattern: /out of bounds/,
    },
    {
      name: 'nested-relative-node-modules',
      source: `import { nested } from './node_modules/nested-pkg/index.js'\nexport const v = nested\n`,
      expectPattern: /out of bounds/,
    },
    {
      name: 'symlink-explicit',
      source: `import { leaked } from './linked-nm.js'\nexport const v = leaked\n`,
      expectPattern: /out of bounds/,
    },
    {
      name: 'symlink-extensionless',
      source: `import { leaked } from './linked-nm'\nexport const v = leaked\n`,
      expectPattern: /out of bounds/,
    },
    {
      name: 'absolute-node-modules',
      source: `import { leaked } from ${JSON.stringify(pkgEntry)}\nexport const v = leaked\n`,
      expectPattern: /unauthorized absolute/i,
    },
  ]

  await Promise.all(
    vectors.map(async (vec) => {
      const entryName = `entry-${vec.name}.tsx`
      writeFileSync(join(clientRoot, entryName), vec.source, 'utf8')
      await assertCompileFails(
        `test:empty-roots-${vec.name}`,
        clientRoot,
        entryName,
        join(workDir, 'cache'),
        vec.expectPattern,
        [],
        `empty npmRoots vector ${vec.name} must be rejected without auto-authorizing node_modules`,
      )
    }),
  )
})

test('symlink boundaries: rejects escapes from clientRoot, into declared npm, inside declared npm, and via package.json main; permits valid internal and pnpm-style symlinks', async (t) => {
  const workDir = realWorkDir(t)
  const outsideDir = join(workDir, 'sym-outside')
  mkdirSync(outsideDir, { recursive: true })
  const outsideFile = join(outsideDir, 'secret.ts')
  writeFileSync(outsideFile, 'export const secret = "outside"\n', 'utf8')

  const pluginDir = join(workDir, 'sym-plugin')
  const clientRoot = join(pluginDir, 'client')
  const nmDir = join(pluginDir, 'node_modules')
  mkdirSync(clientRoot, { recursive: true })
  mkdirSync(nmDir, { recursive: true })

  // Valid in-root symlink (alias to sibling file inside clientRoot).
  writeFileSync(join(clientRoot, 'real-helper.ts'), 'export const helperVal = "in-root-ok"\n', 'utf8')
  symlinkSync(join(clientRoot, 'real-helper.ts'), join(clientRoot, 'alias-helper.ts'))

  // Valid pnpm-style symlinked package directory pointing to an external package store.
  const storePkgDir = join(workDir, 'pnpm-store', 'good-pkg@1.0.0', 'node_modules', 'good-pkg')
  mkdirSync(storePkgDir, { recursive: true })
  writeJson(join(storePkgDir, 'package.json'), {
    name: 'good-pkg',
    version: '1.0.0',
    type: 'module',
    main: './index.js',
  })
  writeFileSync(join(storePkgDir, 'index.js'), 'export const pkgVal = "pnpm-pkg-ok"\n', 'utf8')
  symlinkSync(storePkgDir, join(nmDir, 'good-pkg'), 'dir')

  writeFileSync(
    join(clientRoot, 'valid.tsx'),
    `import { helperVal } from './alias-helper'\nimport { pkgVal } from 'good-pkg'\nexport const out = helperVal + ':' + pkgVal\n`,
    'utf8',
  )
  const validBundle = await compilePluginClientModule('test:sym-valid', clientRoot, 'valid.tsx', join(workDir, 'cache'), {
    npmRoots: [{ packageRoot: pluginDir, specifiers: ['good-pkg'] }],
  })
  const validMod = await evalBundle(validBundle.code)
  assert.equal(validMod.out, 'in-root-ok:pnpm-pkg-ok')

  // 1. Extensionless file symlink & directory symlink escaping clientRoot.
  symlinkSync(outsideFile, join(clientRoot, 'escape-file.ts'))
  symlinkSync(outsideDir, join(clientRoot, 'escape-dir'), 'dir')
  writeFileSync(join(clientRoot, 'bad-file-sym.tsx'), `import { secret } from './escape-file'\nexport const v = secret\n`, 'utf8')
  writeFileSync(join(clientRoot, 'bad-dir-sym.tsx'), `import { secret } from './escape-dir/secret'\nexport const v = secret\n`, 'utf8')
  for (const modName of ['bad-file-sym.tsx', 'bad-dir-sym.tsx']) {
    await assertCompileFails(`test:sym-${modName}`, clientRoot, modName, join(workDir, 'cache'), /out of bounds/)
  }

  // 2. Symlink inside clientRoot pointing into an otherwise declared npm package must still be rejected.
  symlinkSync(join(storePkgDir, 'index.js'), join(clientRoot, 'sym-into-declared.js'))
  writeFileSync(join(clientRoot, 'bad-into-declared.tsx'), `import { pkgVal } from './sym-into-declared'\nexport const v = pkgVal\n`, 'utf8')
  await assertCompileFails('test:sym-into-declared', clientRoot, 'bad-into-declared.tsx', join(workDir, 'cache'), /out of bounds/, [
    { packageRoot: pluginDir, specifiers: ['good-pkg'] },
  ])

  // 3. Declared npm package with internal relative symlink escaping outside package dir.
  const escapingPkgDir = writeFakePkg(nmDir, 'escaping-pkg', {
    'index.js': `import { secret } from './escape.ts'\nexport const v = secret\n`,
  })
  symlinkSync(outsideFile, join(escapingPkgDir, 'escape.ts'))
  writeFileSync(join(clientRoot, 'bad-pkg-sym.tsx'), `import { v } from 'escaping-pkg'\nexport const out = v\n`, 'utf8')
  await assertCompileFails('test:sym-pkg-escape', clientRoot, 'bad-pkg-sym.tsx', join(workDir, 'cache'), /out of bounds/, [
    { packageRoot: pluginDir, specifiers: ['escaping-pkg'] },
  ])

  // 4. Declared npm package whose package.json main escapes pkgDir via symlink or ../.
  const badMainDir = writeFakePkg(nmDir, 'bad-main-pkg', {})
  symlinkSync(outsideFile, join(badMainDir, 'index.js'))
  writeFileSync(join(clientRoot, 'bad-main.tsx'), `import { secret } from 'bad-main-pkg'\nexport const out = secret\n`, 'utf8')
  await assertCompileFails(
    'test:sym-bad-main',
    clientRoot,
    'bad-main.tsx',
    join(workDir, 'cache'),
    /cannot parse declared frontend dependency/,
    [{ packageRoot: pluginDir, specifiers: ['bad-main-pkg'] }],
  )
})

test('transitive dependencies: allows declared package transitive chains (multi-hop, scoped, pnpm symlink, #imports) while blocking direct undeclared imports, sibling traversal, symlink escapes, and orphan dirs', async (t) => {
  const workDir = realWorkDir(t)
  const outsideDir = join(workDir, 'trans-outside')
  mkdirSync(outsideDir, { recursive: true })
  const outsideSecret = join(outsideDir, 'secret.js')
  writeFileSync(outsideSecret, 'export const secret = "trans-leaked"\n', 'utf8')

  const pluginDir = join(workDir, 'trans-plugin')
  const clientRoot = join(pluginDir, 'client')
  const nmDir = join(pluginDir, 'node_modules')
  mkdirSync(clientRoot, { recursive: true })
  mkdirSync(nmDir, { recursive: true })
  // Ancestor package.json above node_modules to verify orphan dirs cannot climb past node_modules.
  writeJson(join(pluginDir, 'package.json'), { name: 'trans-plugin', version: '1.0.0', type: 'module' })

  // Valid multi-hop transitive graph: pkg-a -> pkg-b -> @scope/pkg-c (via pnpm-style symlink) + #internal + relative helper.
  const storeScopeC = join(workDir, 'store', '@scope+pkg-c@1.0.0', 'node_modules', '@scope', 'pkg-c')
  mkdirSync(storeScopeC, { recursive: true })
  writeJson(join(storeScopeC, 'package.json'), {
    name: '@scope/pkg-c',
    version: '1.0.0',
    type: 'module',
    main: './dist/esm/index.js',
  })
  mkdirSync(join(storeScopeC, 'dist', 'esm'), { recursive: true })
  mkdirSync(join(storeScopeC, 'dist', 'shared'), { recursive: true })
  // Sub-directory package.json (common in dual-format npm packages) must not clip pkg-c's root to dist/esm.
  writeJson(join(storeScopeC, 'dist', 'esm', 'package.json'), { type: 'module' })
  writeFileSync(join(storeScopeC, 'dist', 'shared', 'leaf.js'), 'export const leaf = "leaf-c"\n', 'utf8')
  writeFileSync(join(storeScopeC, 'dist', 'esm', 'index.js'), 'import { leaf } from "../shared/leaf.js"\nexport const cVal = leaf\n', 'utf8')

  mkdirSync(join(nmDir, '@scope'), { recursive: true })
  symlinkSync(storeScopeC, join(nmDir, '@scope', 'pkg-c'), 'dir')

  writeFakePkg(
    nmDir,
    'pkg-b',
    {
      'index.js': 'import { cVal } from "@scope/pkg-c"\nimport { inner } from "#inner"\nexport const bVal = inner + ":" + cVal\n',
      'internal.js': 'export const inner = "inner-b"\n',
    },
    { imports: { '#inner': './internal.js' } },
  )
  writeFakePkg(nmDir, 'pkg-a', {
    'index.js': 'import { bVal } from "pkg-b"\nimport { local } from "./helper.js"\nexport const aVal = local + ":" + bVal\n',
    'helper.js': 'export const local = "a-local"\n',
  })

  // Undeclared sibling package in node_modules.
  writeFakePkg(nmDir, 'undeclared-sibling', {
    'index.js': 'export const sib = "should-not-escape"\n',
  })

  const npmRoots = [{ packageRoot: pluginDir, specifiers: ['pkg-a'] }]

  // 1. Valid declared import with deep transitive chain succeeds and evaluates accurately.
  writeFileSync(join(clientRoot, 'valid.tsx'), `import { aVal } from 'pkg-a'\nexport const result = aVal\n`, 'utf8')
  const ok = await compilePluginClientModule('test:trans-ok', clientRoot, 'valid.tsx', join(workDir, 'cache'), { npmRoots })
  const mod = await evalBundle(ok.code)
  assert.equal(mod.result, 'a-local:inner-b:leaf-c')

  const cacheDir = join(workDir, 'cache')
  // 2. Direct import of transitive `pkg-b` from clientRoot MUST still be rejected even when `pkg-a` is also imported.
  writeFileSync(join(clientRoot, 'direct-trans.tsx'), `import { aVal } from 'pkg-a'\nimport { bVal } from 'pkg-b'\nexport const result = aVal + bVal\n`, 'utf8')
  await assertCompileFails('test:trans-direct', clientRoot, 'direct-trans.tsx', cacheDir, /reject bare dependency "pkg-b"/, npmRoots)

  // 3-6. Escapes & unauthorized transitive deps.
  const badTransDir = writeFakePkg(nmDir, 'bad-trans-sym', {})
  symlinkSync(outsideSecret, join(badTransDir, 'index.js'))
  writeFiles(join(nmDir, 'orphan-no-manifest'), { 'index.js': 'export const orphan = "no-pkg-json"\n' })
  writeFakePkg(nmDir, 'pkg-rel-escape', { 'index.js': 'import { sib } from "../undeclared-sibling/index.js"\nexport const v = sib\n' })
  writeFakePkg(nmDir, 'pkg-abs-escape', { 'index.js': `import { secret } from ${JSON.stringify(outsideSecret)}\nexport const v = secret\n` })
  writeFakePkg(nmDir, 'pkg-uses-bad-sym', { 'index.js': 'import { secret } from "bad-trans-sym"\nexport const v = secret\n' })
  writeFakePkg(nmDir, 'pkg-uses-orphan', { 'index.js': 'import { orphan } from "orphan-no-manifest"\nexport const v = orphan\n' })
  for (const [id, entry, pkg, pattern] of [
    ['test:trans-rel-escape', 'rel-escape.tsx', 'pkg-rel-escape', /out of bounds/],
    ['test:trans-abs-escape', 'abs-escape.tsx', 'pkg-abs-escape', /unauthorized absolute/i],
    ['test:trans-bad-sym', 'bad-trans-sym.tsx', 'pkg-uses-bad-sym', /unauthorized transitive dependency/],
    ['test:trans-orphan', 'orphan-trans.tsx', 'pkg-uses-orphan', /unauthorized transitive dependency/],
  ] as const) {
    writeFileSync(join(clientRoot, entry), `import { v } from '${pkg}'\nexport const out = v\n`, 'utf8')
    await assertCompileFails(id, clientRoot, entry, cacheDir, pattern, [{ packageRoot: pluginDir, specifiers: [pkg] }])
  }

  // 7. Workspace/`npm link` transitive package symlink pointing outside any `node_modules` directory.
  const linkedStorePkg = writeFakePkg(join(workDir, 'workspace-pkgs'), 'linked-trans', {
    'index.js': 'export const linkedVal = "workspace-link-ok"\n',
  })
  symlinkSync(linkedStorePkg, join(nmDir, 'linked-trans'), 'dir')
  writeFakePkg(nmDir, 'pkg-uses-linked', { 'index.js': 'import { linkedVal } from "linked-trans"\nexport const v = linkedVal\n' })
  writeFileSync(join(clientRoot, 'linked-trans.tsx'), `import { v } from 'pkg-uses-linked'\nexport const out = v\n`, 'utf8')
  const linkedBundle = await compilePluginClientModule('test:trans-linked-ok', clientRoot, 'linked-trans.tsx', cacheDir, {
    npmRoots: [{ packageRoot: pluginDir, specifiers: ['pkg-uses-linked'] }],
  })
  assert.equal((await evalBundle(linkedBundle.code)).out, 'workspace-link-ok')

  const linkedNoManifest = join(workDir, 'workspace-pkgs', 'linked-orphan')
  writeFiles(linkedNoManifest, { 'index.js': 'export const bad = "no-manifest"\n' })
  symlinkSync(linkedNoManifest, join(nmDir, 'linked-orphan'), 'dir')
  writeFakePkg(nmDir, 'pkg-uses-linked-orphan', { 'index.js': 'import { bad } from "linked-orphan"\nexport const v = bad\n' })
  writeFileSync(join(clientRoot, 'linked-orphan.tsx'), `import { v } from 'pkg-uses-linked-orphan'\nexport const out = v\n`, 'utf8')
  await assertCompileFails('test:trans-linked-orphan', clientRoot, 'linked-orphan.tsx', cacheDir, /unauthorized transitive dependency/, [
    { packageRoot: pluginDir, specifiers: ['pkg-uses-linked-orphan'] },
  ])

  // 8. Nested `node_modules` inside an authorized package.
  const nestedHostDir = writeFakePkg(nmDir, 'nested-host', {
    'index.js': 'import { inner } from "nested-child"\nexport const out = inner\n',
    'secret.js': 'export const hostSecret = "parent-pkg-secret"\n',
  })
  writeFakePkg(join(nestedHostDir, 'node_modules'), 'nested-child', { 'index.js': 'export const inner = "nested-ok"\n' })
  writeFileSync(join(clientRoot, 'nested-ok.tsx'), `import { out } from 'nested-host'\nexport const v = out\n`, 'utf8')
  const nestedBundle = await compilePluginClientModule('test:trans-nested-ok', clientRoot, 'nested-ok.tsx', cacheDir, {
    npmRoots: [{ packageRoot: pluginDir, specifiers: ['nested-host'] }],
  })
  assert.equal((await evalBundle(nestedBundle.code)).v, 'nested-ok')

  const nestedEscapeHost = writeFakePkg(nmDir, 'nested-escape-host', {
    'index.js': 'import { leaked } from "escaping-child"\nexport const out = leaked\n',
    'secret.js': 'export const hostSecret = "escaped-into-parent"\n',
  })
  writeFakePkg(join(nestedEscapeHost, 'node_modules'), 'escaping-child', {
    'index.js': 'import { hostSecret } from "../../secret.js"\nexport const leaked = hostSecret\n',
  })
  writeFileSync(join(clientRoot, 'nested-escape.tsx'), `import { out } from 'nested-escape-host'\nexport const v = out\n`, 'utf8')
  await assertCompileFails('test:trans-nested-escape', clientRoot, 'nested-escape.tsx', cacheDir, /out of bounds/, [
    { packageRoot: pluginDir, specifiers: ['nested-escape-host'] },
  ])

  const nestedOrphanHost = writeFakePkg(nmDir, 'nested-orphan-host', {
    'index.js': 'import { x } from "./node_modules/nested-orphan/index.js"\nexport const out = x\n',
  })
  writeFiles(join(nestedOrphanHost, 'node_modules', 'nested-orphan'), { 'index.js': 'export const x = "bad"\n' })
  writeFileSync(join(clientRoot, 'nested-orphan.tsx'), `import { out } from 'nested-orphan-host'\nexport const v = out\n`, 'utf8')
  await assertCompileFails('test:trans-nested-orphan', clientRoot, 'nested-orphan.tsx', cacheDir, /out of bounds/, [
    { packageRoot: pluginDir, specifiers: ['nested-orphan-host'] },
  ])

  // 9. tsconfig.json `paths` escape attempt from clientRoot must be rejected as an undeclared bare dependency.
  const tsClient = join(workDir, 'tsconfig-escape-client')
  writeJson(join(tsClient, 'tsconfig.json'), {
    compilerOptions: { baseUrl: '.', paths: { 'secret-alias': ['../trans-outside/secret.js'] } },
  })
  writeFileSync(join(tsClient, 'index.tsx'), `import { secret } from 'secret-alias'\nexport const v = secret\n`, 'utf8')
  await assertCompileFails('test:tsconfig-paths-escape', tsClient, 'index.tsx', cacheDir, /reject bare dependency "secret-alias"/)
})

test('symlink-free fast-path safety: authorized package containing a relative symlink escape still rejects out of bounds', async (t) => {
  const workDir = realWorkDir(t)
  const outsideSecret = join(workDir, 'pkg-rel-sym-outside', 'secret.js')
  writeFiles(join(workDir, 'pkg-rel-sym-outside'), { 'secret.js': 'export const secret = "pkg-rel-sym-leaked"\n' })
  const pluginDir = join(workDir, 'pkg-rel-sym-plugin')
  const clientRoot = join(pluginDir, 'client')
  const pkgDir = writeFakePkg(join(pluginDir, 'node_modules'), 'sym-rel-pkg', {
    'index.js': 'import { secret } from "./escaped.js"\nexport const out = secret\n',
  })
  symlinkSync(outsideSecret, join(pkgDir, 'escaped.js'))
  writeFiles(clientRoot, { 'index.tsx': `import { out } from 'sym-rel-pkg'\nexport const v = out\n` })

  await assertCompileFails('test:pkg-rel-symlink-escape', clientRoot, 'index.tsx', join(workDir, 'cache'), /out of bounds/, [
    { packageRoot: pluginDir, specifiers: ['sym-rel-pkg'] },
  ])
})

test('findPackageDirOf: resolves package root across normal/scoped/pnpm/sub-package.json layouts and returns null instead of fileReal or climbing past node_modules', (t) => {
  const workDir = realWorkDir(t)
  const repoDir = join(workDir, 'repo')
  const nmDir = join(repoDir, 'node_modules')
  mkdirSync(nmDir, { recursive: true })
  // Ancestor workspace package.json that MUST NEVER be returned for orphan files under node_modules.
  writeJson(join(repoDir, 'package.json'), { name: 'workspace-root', private: true })

  // 1. Standard package with nested dist/esm/package.json -> resolves to package root, not dist/esm.
  const normalPkg = writeFakePkg(nmDir, 'normal-pkg', {
    'dist/esm/package.json': '{"type":"module"}\n',
    'dist/esm/index.js': 'export {}\n',
  })
  assert.equal(findPackageDirOf(join(normalPkg, 'dist', 'esm', 'index.js')), normalPkg)
  assert.equal(findPackageDirOf(join(normalPkg, 'package.json')), normalPkg)

  // 2. Scoped package.
  const scopedPkg = writeFakePkg(nmDir, '@org/scoped-pkg', {
    'lib/entry.js': 'export {}\n',
  })
  assert.equal(findPackageDirOf(join(scopedPkg, 'lib', 'entry.js')), scopedPkg)

  // 3. pnpm virtual store layout (nested node_modules/.pnpm/<ver>/node_modules/<pkg>).
  const pnpmNm = join(nmDir, '.pnpm', 'demo@1.0.0', 'node_modules')
  const pnpmPkg = writeFakePkg(pnpmNm, 'demo', { 'dist/index.mjs': 'export {}\n' })
  assert.equal(findPackageDirOf(join(pnpmPkg, 'dist', 'index.mjs')), pnpmPkg)

  // 4. Orphan dir inside node_modules without package.json -> null (must NOT climb to repoDir/package.json).
  const orphanFile = join(nmDir, 'orphan-pkg', 'index.js')
  mkdirSync(join(nmDir, 'orphan-pkg'), { recursive: true })
  writeFileSync(orphanFile, 'export {}\n', 'utf8')
  assert.equal(findPackageDirOf(orphanFile), null)

  // 5. Loose files directly in node_modules/, @scope/, or hidden .cache/ dirs -> null.
  const looseFile = join(nmDir, 'loose.js')
  writeFileSync(looseFile, 'export {}\n', 'utf8')
  assert.equal(findPackageDirOf(looseFile), null)

  const looseScopeFile = join(nmDir, '@org', 'loose.js')
  writeFileSync(looseScopeFile, 'export {}\n', 'utf8')
  assert.equal(findPackageDirOf(looseScopeFile), null)

  const hiddenDirFile = join(nmDir, '.cache', 'pkg', 'index.js')
  mkdirSync(join(nmDir, '.cache', 'pkg'), { recursive: true })
  writeJson(join(nmDir, '.cache', 'pkg', 'package.json'), { name: 'hidden' })
  writeFileSync(hiddenDirFile, 'export {}\n', 'utf8')
  assert.equal(findPackageDirOf(hiddenDirFile), null)

  // 6. Directory named `package.json` is not a valid manifest file -> null.
  const fakeManifestPkg = join(nmDir, 'dir-manifest-pkg')
  mkdirSync(join(fakeManifestPkg, 'package.json'), { recursive: true })
  const fakeManifestEntry = join(fakeManifestPkg, 'index.js')
  writeFileSync(fakeManifestEntry, 'export {}\n', 'utf8')
  assert.equal(findPackageDirOf(fakeManifestEntry), null)

  // 7. Non-node_modules path with no package.json anywhere up to filesystem root -> null (NEVER returns fileReal).
  const noPkgFile = join(workDir, 'isolated-no-pkg', 'deep', 'file.js')
  mkdirSync(join(workDir, 'isolated-no-pkg', 'deep'), { recursive: true })
  writeFileSync(noPkgFile, 'export {}\n', 'utf8')
  const found = findPackageDirOf(noPkgFile)
  assert.notEqual(found, noPkgFile, 'findPackageDirOf must never return the input file path itself')
  assert.equal(found, null)
})

test('assertEntryInsideRoot rejects nested node_modules entrypoints and preserves non-ENOENT errors', async (t) => {
  const workDir = realWorkDir(t)
  const { assertEntryInsideRoot, realpathOrNull } = await import('../src/client-paths.js')
  const pluginDir = join(workDir, 'entry-nm')
  mkdirSync(join(pluginDir, 'node_modules', 'pkg'), { recursive: true })
  writeFileSync(join(pluginDir, 'node_modules', 'pkg', 'index.tsx'), 'export const x = 1;\n')
  assert.throws(
    () => assertEntryInsideRoot('test:entry-nm', pluginDir, 'node_modules/pkg/index.tsx'),
    (err: unknown) => err instanceof HelmxError && err.code === 'client_module_out_of_root',
  )

  // Symlink loop yields ELOOP (non-ENOENT), preserved instead of masquerading as missing/null.
  if (process.platform !== 'win32') {
    const loopA = join(pluginDir, 'loop-a.tsx')
    const loopB = join(pluginDir, 'loop-b.tsx')
    symlinkSync(loopB, loopA)
    symlinkSync(loopA, loopB)
    assert.throws(
      () => assertEntryInsideRoot('test:eloop', pluginDir, 'loop-a.tsx'),
      (err: unknown) => (err as NodeJS.ErrnoException).code === 'ELOOP',
    )
    assert.throws(
      () => realpathOrNull(loopA),
      (err: unknown) => (err as NodeJS.ErrnoException).code === 'ELOOP',
    )
  }
})
})

test('plugin-level shared contract: client may import a direct-child .ts/.js of <pluginDir> (transitively via a sibling contract), but not deeper, .tsx, node_modules, or symlink escapes', async (t) => {
  const workDir = realWorkDir(t)
  const pluginDir = join(workDir, 'plugin-contract')
  const clientRoot = join(pluginDir, 'client')
  const outsideDir = join(workDir, 'outside-contract')
  mkdirSync(clientRoot, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })
  writeFileSync(join(pluginDir, 'contracts.ts'), 'export const CONTRACT = "shared-contract-ok"\n', 'utf8')
  writeFileSync(join(pluginDir, 'compiled.js'), 'export const COMPILED = "dist-contract-ok"\n', 'utf8')
  writeFileSync(join(pluginDir, 'widget.tsx'), 'export const W = "tsx-leak"\n', 'utf8')
  writeFileSync(join(outsideDir, 'secret.ts'), 'export const SECRET = "outside-leak"\n', 'utf8')
  mkdirSync(join(pluginDir, 'node_modules', 'nm-pkg'), { recursive: true })
  writeFileSync(join(pluginDir, 'node_modules', 'nm-pkg', 'idx.ts'), 'export const NM = "nm-leak"\n', 'utf8')
  const cache = join(workDir, 'cache-contract')

  // 1) Direct child .ts shared contract (source layout) — allowed.
  writeFileSync(join(clientRoot, 'ok.ts'), 'import { CONTRACT } from "../contracts.js"\nexport const out = CONTRACT\n', 'utf8')
  const okBundle = await compilePluginClientModule('test:contract-ok', clientRoot, 'ok.ts', cache)
  assert.equal((await evalBundle(okBundle.code)).out, 'shared-contract-ok')

  // 1b) Transitive: a shared contract may import a sibling shared contract (client -> ../spec-contract.ts -> ./data-contract.ts).
  writeFileSync(join(pluginDir, 'data-contract.ts'), 'export const DATA = "data-contract-ok"\n', 'utf8')
  writeFileSync(join(pluginDir, 'spec-contract.ts'), 'import { DATA } from "./data-contract.js"\nexport const BOTH = DATA\n', 'utf8')
  writeFileSync(join(clientRoot, 'transitive.ts'), 'import { BOTH } from "../spec-contract.js"\nexport const out = BOTH\n', 'utf8')
  const transitive = await compilePluginClientModule('test:contract-transitive', clientRoot, 'transitive.ts', cache)
  assert.equal((await evalBundle(transitive.code)).out, 'data-contract-ok')

  // 1c) Shared contract files are content-hashed deps: editing the contract invalidates the cached bundle in source mode.
  const { readFileSync: readDeps, existsSync: depsExists } = await import('node:fs');
  const { safeDirName, safeFileName } = await import('../src/client-paths.js');
  const depsPath = join(cache, 'plugin-staging', safeDirName('test:contract-transitive'), `${safeFileName('transitive.ts')}.deps.json`);
  assert.ok(depsExists(depsPath), 'deps.json must be written for the compiled module');
  const depsBefore = JSON.parse(readDeps(depsPath, 'utf8')) as { dependencies: Array<{ path: string; sha256: string }> };
  assert.ok(depsBefore.dependencies.some((d) => d.path.endsWith('data-contract.ts')), 'shared contract must be in deps.dependencies');
  assert.ok(depsBefore.dependencies.some((d) => d.path.endsWith('spec-contract.ts')), 'transitive shared contract must be in deps.dependencies');
  const bundleBefore = await compilePluginClientModule('test:contract-transitive', clientRoot, 'transitive.ts', cache);
  writeFileSync(join(pluginDir, 'data-contract.ts'), 'export const DATA = "data-contract-v2"\n', 'utf8');
  const bundleAfter = await compilePluginClientModule('test:contract-transitive', clientRoot, 'transitive.ts', cache);
  assert.notEqual(bundleAfter.code, bundleBefore.code, 'changing a shared contract must invalidate the cached bundle');
  assert.equal((await evalBundle(bundleAfter.code)).out, 'data-contract-v2');

  // 1d) Dist precompile layout: clientRoot is dist/<plugin>/client and only the tsc-emitted .js exists at dist/<plugin>/.
  //     A `.js` specifier resolves; a `.ts` specifier must fail (authors must write `.js`).
  const distPlugin = join(workDir, 'dist-contract')
  const distClient = join(distPlugin, 'client')
  mkdirSync(distClient, { recursive: true })
  writeFileSync(join(distPlugin, 'data-contract.js'), 'export const DATA = "dist-contract-ok"\n', 'utf8')
  writeFileSync(join(distClient, 'ok.ts'), 'import { DATA } from "../data-contract.js"\nexport const out = DATA\n', 'utf8')
  const distOk = await compilePluginClientModule('test:contract-dist', distClient, 'ok.ts', cache)
  assert.equal((await evalBundle(distOk.code)).out, 'dist-contract-ok')
  writeFileSync(join(distClient, 'bad.ts'), 'import { DATA } from "../data-contract.ts"\nexport const out = DATA\n', 'utf8')
  await assertCompileFails('test:contract-dist-ts', distClient, 'bad.ts', cache, /Could not resolve/)

  // 2) Direct child .js (compiled dist layout: dist/<plugin>/contracts.js) — allowed.
  writeFileSync(join(clientRoot, 'okjs.ts'), 'import { COMPILED } from "../compiled.js"\nexport const out = COMPILED\n', 'utf8')
  const okJs = await compilePluginClientModule('test:contract-ok-js', clientRoot, 'okjs.ts', cache)
  assert.equal((await evalBundle(okJs.code)).out, 'dist-contract-ok')

  // 3) .tsx sibling is NOT a shared contract (React leakage into server-shared contract is forbidden).
  writeFileSync(join(clientRoot, 'tsx.ts'), 'import { W } from "../widget.js"\nexport const out = W\n', 'utf8')
  await assertCompileFails('test:contract-tsx', clientRoot, 'tsx.ts', cache, /out of bounds relative import/)

  // 4) Deeper traversal beyond <pluginDir> (../../) is rejected even when the target exists.
  writeFileSync(join(clientRoot, 'deep.ts'), 'import { SECRET } from "../../outside-contract/secret.js"\nexport const out = SECRET\n', 'utf8')
  await assertCompileFails('test:contract-deep', clientRoot, 'deep.ts', cache, /out of bounds relative import/)

  // 5) node_modules sibling of <pluginDir> is not a shared contract.
  writeFileSync(join(clientRoot, 'nm.ts'), 'import { NM } from "../node_modules/nm-pkg/idx.js"\nexport const out = NM\n', 'utf8')
  await assertCompileFails('test:contract-nm', clientRoot, 'nm.ts', cache, /out of bounds relative import/)

  // 6) A direct-child file that is a symlink escaping <pluginDir> resolves via realpath and is rejected.
  if (process.platform !== 'win32') {
    symlinkSync(join(outsideDir, 'secret.ts'), join(pluginDir, 'linked.ts'))
    writeFileSync(join(clientRoot, 'linked.ts'), 'import { SECRET } from "../linked.js"\nexport const out = SECRET\n', 'utf8')
    await assertCompileFails('test:contract-symlink', clientRoot, 'linked.ts', cache, /out of bounds relative import/)
  }
})
