import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, describe, test, type TestContext } from 'vitest'
import { useTempDir as createTempDir } from '@helmx/test-kit/node'
import { clearClientCompilerMemoryCache, compilePluginClientModule, findPackageDirOf } from '../src/client-compiler.js'
import { assertCompileFails, assertThrowsHelmx, evalBundle, writeFakePkg, writeFiles, writeJson } from './helpers/plugin-fixtures.js'

afterAll(() => clearClientCompilerMemoryCache())

const realWorkDir = (t: TestContext): string => realpathSync(createTempDir(t, 'helmx-client-containment-'))

describe('client-containment security boundaries', { concurrent: true }, () => {
  test('unauthorized absolute imports are rejected across POSIX, Windows/UNC, in-root, node_modules, dynamic import, and CSS @import', async (t) => {
    const workDir = realWorkDir(t)
    const outsideDir = join(workDir, 'outside')
    writeFiles(outsideDir, { 'secret.ts': 'export const secret = "leaked"\n', 'secret.css': '.leaked { color: red }\n' })
    const evilPkgDir = writeFakePkg(join(outsideDir, 'node_modules'), 'evil-abs-pkg', {
      'index.js': 'export const evil = "abs-nm-leaked"\n',
      'style.css': '.evil-nm { color: red }\n',
    })
    const pluginDir = join(workDir, 'plugin-abs')
    const declaredPkgDir = writeFakePkg(join(pluginDir, 'node_modules'), 'declared-pkg', {
      'index.js': 'export const ok = "declared"\n',
      'internal.js': 'export const hidden = "internal"\n',
    })
    const npmRoots = [{ packageRoot: pluginDir, specifiers: ['declared-pkg'] }]
    const outsideTs = join(outsideDir, 'secret.ts')
    const outsideCss = join(outsideDir, 'secret.css')
    const evilEntry = join(evilPkgDir, 'index.js')
    const evilCss = join(evilPkgDir, 'style.css')
    const declaredInternal = join(declaredPkgDir, 'internal.js')

    const cases: Array<{ name: string; source: string; extraFiles?: Record<string, string>; roots?: typeof npmRoots }> = [
      { name: 'posix-outside-file', source: `import { secret } from ${JSON.stringify(outsideTs)}\nexport const v = secret\n` },
      { name: 'posix-outside-node-modules-empty-roots', source: `import { evil } from ${JSON.stringify(evilEntry)}\nexport const v = evil\n` },
      { name: 'posix-outside-node-modules-with-other-roots', source: `import { evil } from ${JSON.stringify(evilEntry)}\nexport const v = evil\n`, roots: npmRoots },
      { name: 'posix-declared-node-modules-bypass-exports', source: `import { ok } from 'declared-pkg'\nimport { hidden } from ${JSON.stringify(declaredInternal)}\nexport const v = ok + hidden\n`, roots: npmRoots },
      { name: 'dynamic-absolute-node-modules', source: `export const load = () => import(${JSON.stringify(evilEntry)})\n` },
      { name: 'windows-drive-absolute', source: `import { x } from 'C:\\\\outside\\\\secret.ts'\nexport const v = x\n` },
      { name: 'windows-unc-absolute', source: `import { x } from '\\\\\\\\server\\\\share\\\\secret.ts'\nexport const v = x\n` },
      { name: 'css-absolute-outside', source: "import './styles.css'\nexport const v = 1\n", extraFiles: { 'styles.css': `@import ${JSON.stringify(outsideCss)};\n.a { color: blue }\n` } },
      { name: 'css-absolute-node-modules', source: "import './styles.css'\nexport const v = 1\n", extraFiles: { 'styles.css': `@import ${JSON.stringify(evilCss)};\n.a { color: blue }\n` } },
    ]

    await Promise.all(
      cases.map(async (tc) => {
        const clientRoot = join(workDir, `abs-case-${tc.name}`)
        writeFiles(clientRoot, { ...(tc.extraFiles ?? {}), 'index.tsx': tc.source })
        await assertCompileFails(`test:abs-${tc.name}`, clientRoot, 'index.tsx', join(workDir, 'cache'), /unauthorized absolute/i, tc.roots ?? [], tc.name)
      }),
    )

    const inRootClient = join(workDir, 'abs-case-in-root')
    writeFiles(inRootClient, { 'helper.ts': 'export const n = 1\n', 'index.tsx': `import { n } from ${JSON.stringify(join(inRootClient, 'helper.ts'))}\nexport const v = n\n` })
    await assertCompileFails('test:abs-in-root', inRootClient, 'index.tsx', join(workDir, 'cache'), /unauthorized absolute/i)
  })

  test('empty npmRoots forbids all node_modules access (bare, relative, extensionless, nested, symlink, absolute)', async (t) => {
    const workDir = realWorkDir(t)
    const pluginDir = join(workDir, 'empty-roots-plugin')
    const clientRoot = join(pluginDir, 'client')
    mkdirSync(clientRoot, { recursive: true })
    const pkgEntry = join(writeFakePkg(join(pluginDir, 'node_modules'), 'sneaky-pkg', { 'index.js': 'export const leaked = "from-nm"\n' }), 'index.js')
    writeFakePkg(join(clientRoot, 'node_modules'), 'nested-pkg', { 'index.js': 'export const nested = "from-nested-nm"\n' })
    symlinkSync(pkgEntry, join(clientRoot, 'linked-nm.js'))

    const vectors: ReadonlyArray<[string, string, RegExp]> = [
      ['bare', "import { leaked } from 'sneaky-pkg'\nexport const v = leaked\n", /reject bare dependency/],
      ['relative-explicit', "import { leaked } from '../node_modules/sneaky-pkg/index.js'\nexport const v = leaked\n", /out of bounds/],
      ['relative-extensionless', "import { leaked } from '../node_modules/sneaky-pkg/index'\nexport const v = leaked\n", /out of bounds/],
      ['nested-relative-node-modules', "import { nested } from './node_modules/nested-pkg/index.js'\nexport const v = nested\n", /out of bounds/],
      ['symlink-explicit', "import { leaked } from './linked-nm.js'\nexport const v = leaked\n", /out of bounds/],
      ['symlink-extensionless', "import { leaked } from './linked-nm'\nexport const v = leaked\n", /out of bounds/],
      ['absolute-node-modules', `import { leaked } from ${JSON.stringify(pkgEntry)}\nexport const v = leaked\n`, /unauthorized absolute/i],
    ]

    await Promise.all(
      vectors.map(async ([name, source, pat]) => {
        const entry = `entry-${name}.tsx`
        writeFileSync(join(clientRoot, entry), source, 'utf8')
        await assertCompileFails(`test:empty-roots-${name}`, clientRoot, entry, join(workDir, 'cache'), pat, [], name)
      }),
    )
  })

  test('symlink boundaries: rejects escapes from clientRoot, into/inside declared npm, and via package.json main; permits valid internal & pnpm symlinks', async (t) => {
    const workDir = realWorkDir(t)
    const outsideDir = join(workDir, 'sym-outside')
    const outsideFile = join(outsideDir, 'secret.ts')
    writeFiles(outsideDir, { 'secret.ts': 'export const secret = "outside"\n' })

    const pluginDir = join(workDir, 'sym-plugin')
    const clientRoot = join(pluginDir, 'client')
    const nmDir = join(pluginDir, 'node_modules')
    const cacheDir = join(workDir, 'cache')
    mkdirSync(nmDir, { recursive: true })
    writeFiles(clientRoot, { 'real-helper.ts': 'export const helperVal = "in-root-ok"\n' })
    symlinkSync(join(clientRoot, 'real-helper.ts'), join(clientRoot, 'alias-helper.ts'))

    const storePkgDir = join(workDir, 'pnpm-store', 'good-pkg@1.0.0', 'node_modules', 'good-pkg')
    writeJson(join(storePkgDir, 'package.json'), { name: 'good-pkg', version: '1.0.0', type: 'module', main: './index.js' })
    writeFiles(storePkgDir, { 'index.js': 'export const pkgVal = "pnpm-pkg-ok"\n' })
    symlinkSync(storePkgDir, join(nmDir, 'good-pkg'), 'dir')

    writeFileSync(join(clientRoot, 'valid.tsx'), "import { helperVal } from './alias-helper'\nimport { pkgVal } from 'good-pkg'\nexport const out = helperVal + ':' + pkgVal\n")
    const validBundle = await compilePluginClientModule('test:sym-valid', clientRoot, 'valid.tsx', cacheDir, { npmRoots: [{ packageRoot: pluginDir, specifiers: ['good-pkg'] }] })
    assert.equal((await evalBundle(validBundle.code)).out, 'in-root-ok:pnpm-pkg-ok')

    symlinkSync(outsideFile, join(clientRoot, 'escape-file.ts'))
    symlinkSync(outsideDir, join(clientRoot, 'escape-dir'), 'dir')
    symlinkSync(join(storePkgDir, 'index.js'), join(clientRoot, 'sym-into-declared.js'))
    const escapingPkgDir = writeFakePkg(nmDir, 'escaping-pkg', { 'index.js': "import { secret } from './escape.ts'\nexport const v = secret\n" })
    symlinkSync(outsideFile, join(escapingPkgDir, 'escape.ts'))
    const badMainDir = writeFakePkg(nmDir, 'bad-main-pkg', {})
    symlinkSync(outsideFile, join(badMainDir, 'index.js'))

    writeFiles(clientRoot, {
      'bad-file-sym.tsx': "import { secret } from './escape-file'\nexport const v = secret\n",
      'bad-dir-sym.tsx': "import { secret } from './escape-dir/secret'\nexport const v = secret\n",
      'bad-into-declared.tsx': "import { pkgVal } from './sym-into-declared'\nexport const v = pkgVal\n",
      'bad-pkg-sym.tsx': "import { v } from 'escaping-pkg'\nexport const out = v\n",
      'bad-main.tsx': "import { secret } from 'bad-main-pkg'\nexport const out = secret\n",
    })
    for (const [id, entry, pat, spec] of [
      ['test:sym-file', 'bad-file-sym.tsx', /out of bounds/, undefined],
      ['test:sym-dir', 'bad-dir-sym.tsx', /out of bounds/, undefined],
      ['test:sym-into-declared', 'bad-into-declared.tsx', /out of bounds/, 'good-pkg'],
      ['test:sym-pkg-escape', 'bad-pkg-sym.tsx', /out of bounds/, 'escaping-pkg'],
      ['test:sym-bad-main', 'bad-main.tsx', /cannot parse declared frontend dependency/, 'bad-main-pkg'],
    ] as const) {
      await assertCompileFails(id, clientRoot, entry, cacheDir, pat, spec ? [{ packageRoot: pluginDir, specifiers: [spec] }] : undefined)
    }

    // Symlink-free fast-path safety: relative symlink inside authorized package still rejects out of bounds.
    const relOut = join(workDir, 'pkg-rel-sym-outside', 'secret.js')
    writeFiles(join(workDir, 'pkg-rel-sym-outside'), { 'secret.js': 'export const secret = "pkg-rel-sym-leaked"\n' })
    const relPlugin = join(workDir, 'pkg-rel-sym-plugin')
    const relPkg = writeFakePkg(join(relPlugin, 'node_modules'), 'sym-rel-pkg', { 'index.js': 'import { secret } from "./escaped.js"\nexport const out = secret\n' })
    symlinkSync(relOut, join(relPkg, 'escaped.js'))
    writeFiles(join(relPlugin, 'client'), { 'index.tsx': "import { out } from 'sym-rel-pkg'\nexport const v = out\n" })
    await assertCompileFails('test:pkg-rel-symlink-escape', join(relPlugin, 'client'), 'index.tsx', cacheDir, /out of bounds/, [{ packageRoot: relPlugin, specifiers: ['sym-rel-pkg'] }])
  })

  test('transitive dependencies: allows declared chains (multi-hop, scoped, pnpm, #imports, workspace link, nested nm) and blocks escapes/orphans/tsconfig paths', async (t) => {
    const workDir = realWorkDir(t)
    const outsideSecret = join(workDir, 'trans-outside', 'secret.js')
    writeFiles(join(workDir, 'trans-outside'), { 'secret.js': 'export const secret = "trans-leaked"\n' })

    const pluginDir = join(workDir, 'trans-plugin')
    const clientRoot = join(pluginDir, 'client')
    const nmDir = join(pluginDir, 'node_modules')
    const cacheDir = join(workDir, 'cache')
    mkdirSync(clientRoot, { recursive: true })
    mkdirSync(join(nmDir, '@scope'), { recursive: true })
    writeJson(join(pluginDir, 'package.json'), { name: 'trans-plugin', version: '1.0.0', type: 'module' })

    const storeScopeC = join(workDir, 'store', '@scope+pkg-c@1.0.0', 'node_modules', '@scope', 'pkg-c')
    writeJson(join(storeScopeC, 'package.json'), { name: '@scope/pkg-c', version: '1.0.0', type: 'module', main: './dist/esm/index.js' })
    writeFiles(storeScopeC, {
      'dist/esm/package.json': '{"type":"module"}\n',
      'dist/shared/leaf.js': 'export const leaf = "leaf-c"\n',
      'dist/esm/index.js': 'import { leaf } from "../shared/leaf.js"\nexport const cVal = leaf\n',
    })
    symlinkSync(storeScopeC, join(nmDir, '@scope', 'pkg-c'), 'dir')

    writeFakePkg(nmDir, 'pkg-b', { 'index.js': 'import { cVal } from "@scope/pkg-c"\nimport { inner } from "#inner"\nexport const bVal = inner + ":" + cVal\n', 'internal.js': 'export const inner = "inner-b"\n' }, { imports: { '#inner': './internal.js' } })
    writeFakePkg(nmDir, 'pkg-a', { 'index.js': 'import { bVal } from "pkg-b"\nimport { local } from "./helper.js"\nexport const aVal = local + ":" + bVal\n', 'helper.js': 'export const local = "a-local"\n' })
    writeFakePkg(nmDir, 'undeclared-sibling', { 'index.js': 'export const sib = "should-not-escape"\n' })

    const npmRoots = [{ packageRoot: pluginDir, specifiers: ['pkg-a'] }]
    writeFileSync(join(clientRoot, 'valid.tsx'), "import { aVal } from 'pkg-a'\nexport const result = aVal\n")
    assert.equal((await evalBundle((await compilePluginClientModule('test:trans-ok', clientRoot, 'valid.tsx', cacheDir, { npmRoots })).code)).result, 'a-local:inner-b:leaf-c')

    writeFileSync(join(clientRoot, 'direct-trans.tsx'), "import { aVal } from 'pkg-a'\nimport { bVal } from 'pkg-b'\nexport const result = aVal + bVal\n")
    await assertCompileFails('test:trans-direct', clientRoot, 'direct-trans.tsx', cacheDir, /reject bare dependency "pkg-b"/, npmRoots)

    symlinkSync(outsideSecret, join(writeFakePkg(nmDir, 'bad-trans-sym', {}), 'index.js'))
    writeFiles(join(nmDir, 'orphan-no-manifest'), { 'index.js': 'export const orphan = "no-pkg-json"\n' })
    writeFakePkg(nmDir, 'pkg-rel-escape', { 'index.js': 'import { sib } from "../undeclared-sibling/index.js"\nexport const v = sib\n' })
    writeFakePkg(nmDir, 'pkg-abs-escape', { 'index.js': `import { secret } from ${JSON.stringify(outsideSecret)}\nexport const v = secret\n` })
    writeFakePkg(nmDir, 'pkg-uses-bad-sym', { 'index.js': 'import { secret } from "bad-trans-sym"\nexport const v = secret\n' })
    writeFakePkg(nmDir, 'pkg-uses-orphan', { 'index.js': 'import { orphan } from "orphan-no-manifest"\nexport const v = orphan\n' })

    const linkedOk = writeFakePkg(join(workDir, 'workspace-pkgs'), 'linked-trans', { 'index.js': 'export const linkedVal = "workspace-link-ok"\n' })
    symlinkSync(linkedOk, join(nmDir, 'linked-trans'), 'dir')
    writeFakePkg(nmDir, 'pkg-uses-linked', { 'index.js': 'import { linkedVal } from "linked-trans"\nexport const v = linkedVal\n' })
    writeFileSync(join(clientRoot, 'linked-trans.tsx'), "import { v } from 'pkg-uses-linked'\nexport const out = v\n")
    assert.equal((await evalBundle((await compilePluginClientModule('test:trans-linked-ok', clientRoot, 'linked-trans.tsx', cacheDir, { npmRoots: [{ packageRoot: pluginDir, specifiers: ['pkg-uses-linked'] }] })).code)).out, 'workspace-link-ok')

    const linkedOrphan = join(workDir, 'workspace-pkgs', 'linked-orphan')
    writeFiles(linkedOrphan, { 'index.js': 'export const bad = "no-manifest"\n' })
    symlinkSync(linkedOrphan, join(nmDir, 'linked-orphan'), 'dir')
    writeFakePkg(nmDir, 'pkg-uses-linked-orphan', { 'index.js': 'import { bad } from "linked-orphan"\nexport const v = bad\n' })

    const nestedHost = writeFakePkg(nmDir, 'nested-host', { 'index.js': 'import { inner } from "nested-child"\nexport const out = inner\n', 'secret.js': 'export const hostSecret = "parent-pkg-secret"\n' })
    writeFakePkg(join(nestedHost, 'node_modules'), 'nested-child', { 'index.js': 'export const inner = "nested-ok"\n' })
    writeFileSync(join(clientRoot, 'nested-ok.tsx'), "import { out } from 'nested-host'\nexport const v = out\n")
    assert.equal((await evalBundle((await compilePluginClientModule('test:trans-nested-ok', clientRoot, 'nested-ok.tsx', cacheDir, { npmRoots: [{ packageRoot: pluginDir, specifiers: ['nested-host'] }] })).code)).v, 'nested-ok')

    const nestedEscapeHost = writeFakePkg(nmDir, 'nested-escape-host', { 'index.js': 'import { leaked } from "escaping-child"\nexport const out = leaked\n', 'secret.js': 'export const hostSecret = "escaped-into-parent"\n' })
    writeFakePkg(join(nestedEscapeHost, 'node_modules'), 'escaping-child', { 'index.js': 'import { hostSecret } from "../../secret.js"\nexport const leaked = hostSecret\n' })
    const nestedOrphanHost = writeFakePkg(nmDir, 'nested-orphan-host', { 'index.js': 'import { x } from "./node_modules/nested-orphan/index.js"\nexport const out = x\n' })
    writeFiles(join(nestedOrphanHost, 'node_modules', 'nested-orphan'), { 'index.js': 'export const x = "bad"\n' })

    for (const [id, entry, pkg, pat, exp] of [
      ['test:trans-rel-escape', 'rel-escape.tsx', 'pkg-rel-escape', /out of bounds/, 'v'],
      ['test:trans-abs-escape', 'abs-escape.tsx', 'pkg-abs-escape', /unauthorized absolute/i, 'v'],
      ['test:trans-bad-sym', 'bad-trans-sym.tsx', 'pkg-uses-bad-sym', /unauthorized transitive dependency/, 'v'],
      ['test:trans-orphan', 'orphan-trans.tsx', 'pkg-uses-orphan', /unauthorized transitive dependency/, 'v'],
      ['test:trans-linked-orphan', 'linked-orphan.tsx', 'pkg-uses-linked-orphan', /unauthorized transitive dependency/, 'v'],
      ['test:trans-nested-escape', 'nested-escape.tsx', 'nested-escape-host', /out of bounds/, 'out'],
      ['test:trans-nested-orphan', 'nested-orphan.tsx', 'nested-orphan-host', /out of bounds/, 'out'],
    ] as const) {
      writeFileSync(join(clientRoot, entry), `import { ${exp} } from '${pkg}'\nexport const res = ${exp}\n`)
      await assertCompileFails(id, clientRoot, entry, cacheDir, pat, [{ packageRoot: pluginDir, specifiers: [pkg] }])
    }

    const tsClient = join(workDir, 'tsconfig-escape-client')
    writeJson(join(tsClient, 'tsconfig.json'), { compilerOptions: { baseUrl: '.', paths: { 'secret-alias': ['../trans-outside/secret.js'] } } })
    writeFileSync(join(tsClient, 'index.tsx'), "import { secret } from 'secret-alias'\nexport const v = secret\n")
    await assertCompileFails('test:tsconfig-paths-escape', tsClient, 'index.tsx', cacheDir, /reject bare dependency "secret-alias"/)
  })

  test('findPackageDirOf and assertEntryInsideRoot edge cases (scoped/pnpm/orphan/loose/hidden/dir-manifest/nested-nm/ELOOP)', async (t) => {
    const workDir = realWorkDir(t)
    const repoDir = join(workDir, 'repo')
    const nmDir = join(repoDir, 'node_modules')
    mkdirSync(nmDir, { recursive: true })
    writeJson(join(repoDir, 'package.json'), { name: 'workspace-root', private: true })

    const normalPkg = writeFakePkg(nmDir, 'normal-pkg', { 'dist/esm/package.json': '{"type":"module"}\n', 'dist/esm/index.js': 'export {}\n' })
    assert.equal(findPackageDirOf(join(normalPkg, 'dist', 'esm', 'index.js')), normalPkg)
    assert.equal(findPackageDirOf(join(normalPkg, 'package.json')), normalPkg)

    const scopedPkg = writeFakePkg(nmDir, '@org/scoped-pkg', { 'lib/entry.js': 'export {}\n' })
    assert.equal(findPackageDirOf(join(scopedPkg, 'lib', 'entry.js')), scopedPkg)

    const pnpmPkg = writeFakePkg(join(nmDir, '.pnpm', 'demo@1.0.0', 'node_modules'), 'demo', { 'dist/index.mjs': 'export {}\n' })
    assert.equal(findPackageDirOf(join(pnpmPkg, 'dist', 'index.mjs')), pnpmPkg)

    writeFiles(nmDir, { 'orphan-pkg/index.js': 'export {}\n', 'loose.js': 'export {}\n', '@org/loose.js': 'export {}\n', '.cache/pkg/index.js': 'export {}\n', 'dir-manifest-pkg/index.js': 'export {}\n' })
    writeJson(join(nmDir, '.cache', 'pkg', 'package.json'), { name: 'hidden' })
    mkdirSync(join(nmDir, 'dir-manifest-pkg', 'package.json'), { recursive: true })
    const noPkgFile = join(workDir, 'isolated-no-pkg', 'deep', 'file.js')
    writeFiles(join(workDir, 'isolated-no-pkg', 'deep'), { 'file.js': 'export {}\n' })
    for (const nullPath of [
      join(nmDir, 'orphan-pkg', 'index.js'),
      join(nmDir, 'loose.js'),
      join(nmDir, '@org', 'loose.js'),
      join(nmDir, '.cache', 'pkg', 'index.js'),
      join(nmDir, 'dir-manifest-pkg', 'index.js'),
      noPkgFile,
    ]) {
      assert.equal(findPackageDirOf(nullPath), null, nullPath)
    }

    const { assertEntryInsideRoot, realpathOrNull } = await import('../src/client-paths.js')
    const pluginDir = join(workDir, 'entry-nm')
    writeFiles(pluginDir, { 'node_modules/pkg/index.tsx': 'export const x = 1;\n', 'index.tsx': 'export const x = 1;\n' })
    const pluginDirReal = realpathSync.native(pluginDir)
    assertThrowsHelmx(() => assertEntryInsideRoot('test:entry-nm', pluginDirReal, 'node_modules/pkg/index.tsx'), 'client_module_out_of_root')
    assert.equal(assertEntryInsideRoot('test:entry-ok', pluginDirReal, 'index.tsx'), realpathSync.native(join(pluginDir, 'index.tsx')))

    if (process.platform !== 'win32') {
      const loopA = join(pluginDir, 'loop-a.tsx')
      const loopB = join(pluginDir, 'loop-b.tsx')
      symlinkSync(loopB, loopA)
      symlinkSync(loopA, loopB)
      assert.throws(() => assertEntryInsideRoot('test:eloop', pluginDir, 'loop-a.tsx'), (e: unknown) => (e as NodeJS.ErrnoException).code === 'ELOOP')
      assert.throws(() => realpathOrNull(loopA), (e: unknown) => (e as NodeJS.ErrnoException).code === 'ELOOP')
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
  const { readCachedResult } = await import('../src/client-cache.js');
  const { safeDirName, safeFileName } = await import('../src/client-paths.js');
  const stagingDir = join(cache, 'plugin-staging', safeDirName('test:contract-transitive'));
  const depsPath = join(stagingDir, `${safeFileName('transitive.ts')}.deps.json`);
  const depsBefore = JSON.parse(readFileSync(depsPath, 'utf8')) as { dependencies: Array<{ path: string }> };
  assert.ok(depsBefore.dependencies.some((d) => d.path.endsWith('data-contract.ts')), 'shared contract must be in deps.dependencies');
  assert.ok(depsBefore.dependencies.some((d) => d.path.endsWith('spec-contract.ts')), 'transitive shared contract must be in deps.dependencies');
  assert.equal(readCachedResult(stagingDir, depsPath, clientRoot, 'transitive.ts', []), undefined);
  writeFileSync(join(pluginDir, 'data-contract.ts'), 'export const DATA = "data-contract-v2"\n', 'utf8');
  const bundleAfter = await compilePluginClientModule('test:contract-transitive', clientRoot, 'transitive.ts', cache);
  assert.notEqual(bundleAfter.code, transitive.code, 'changing a shared contract must invalidate the cached bundle');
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

test('cold compile resolves a changed shared contract symlink while both targets still exist', async (t) => {
  const pluginDir = realWorkDir(t)
  const clientRoot = join(pluginDir, 'client')
  const cache = join(pluginDir, 'cache')
  writeFiles(pluginDir, {
    'v1.ts': 'export const version = "v1"',
    'v2.ts': 'export const version = "v2"',
    'client/index.ts': 'export { version } from "../current-contract.js"',
  })
  const link = join(pluginDir, 'current-contract.ts')
  symlinkSync('v1.ts', link, 'file')
  const compile = () => compilePluginClientModule('test:contract-link', clientRoot, 'index.ts', cache)
  assert.equal((await evalBundle((await compile()).code)).version, 'v1')

  unlinkSync(link)
  symlinkSync('v2.ts', link, 'file')
  clearClientCompilerMemoryCache()
  assert.equal((await evalBundle((await compile()).code)).version, 'v2')
})
